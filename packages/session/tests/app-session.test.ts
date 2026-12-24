// @vitest-environment node
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "vite-plus/test";
import {
  NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME,
  NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH,
  NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS,
  appSessionRenewalCookie,
  appSessionConnectionIdentity,
  createServerAppSession,
  readServerAccountEmail,
  NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS,
  appSessionHasFreshVerifiedEmail,
  appSessionHasFreshVerifiedEmailDomain,
  clearCloudAppSessionCookie,
  createCloudAppSessionCookie,
  readCloudAppSession,
  appSessionAccountKey,
  appSessionConfigured,
  type CloudAppSession,
} from "../src/app-session.ts";
import type { AuthenticatedConnection } from "@nteract/identity";

const SESSION_SECRET = "0123456789abcdef0123456789abcdef";

describe("cloud app session cookies", () => {
  it("signs OIDC principals into secure HttpOnly host cookies", async () => {
    const cookie = await createCloudAppSessionCookie(
      { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
      oidcIdentity(),
      1_000,
    );

    assert.match(cookie, new RegExp(`^${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=`));
    assert.match(cookie, new RegExp("Path=/"));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, new RegExp(`Max-Age=${NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS}`));
    assert.doesNotMatch(cookie, /access-token|refresh-token|user@example\\.test/);
  });

  it("round-trips signed sessions without raw identity claims", async () => {
    const cookie = await createCloudAppSessionCookie(
      { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
      oidcIdentity(),
      2_000,
    );
    const request = new Request("https://cloud.test/n", {
      headers: { Cookie: cookie },
    });

    const session = await readCloudAppSession(
      { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
      request,
      2_100,
    );

    assert.equal(session?.provider, "oidc");
    assert.equal(session?.principal, "user:anaconda:subject-a");
    assert.equal(session?.principalNamespace, "user:anaconda");
    assert.equal(session?.issuedAt, 2_000);
    assert.equal(session?.expiresAt, 2_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS);
    assert.equal(session?.displayName, "OIDC User");
    assert.match(session?.cacheKey ?? "", /^[A-Za-z0-9_-]+$/);
  });

  it("caps the display name signed into the cookie", async () => {
    const displayName = "A".repeat(NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH + 50);
    const cookie = await createCloudAppSessionCookie(
      { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
      oidcIdentity({ displayName }),
      2_500,
    );
    const request = new Request("https://cloud.test/n", {
      headers: { Cookie: cookie },
    });

    const session = await readCloudAppSession(
      { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
      request,
      2_600,
    );

    assert.equal(
      session?.displayName,
      displayName.slice(0, NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH),
    );
    assert.notEqual(session?.displayName, displayName);
    assert.equal(session?.displayName.length, NOTEBOOK_CLOUD_APP_SESSION_DISPLAY_NAME_MAX_LENGTH);
  });

  it("rejects expired and tampered sessions", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const cookie = await createCloudAppSessionCookie(env, oidcIdentity(), 3_000);
    const expiredRequest = new Request("https://cloud.test/n", {
      headers: { Cookie: cookie },
    });
    assert.equal(
      await readCloudAppSession(
        env,
        expiredRequest,
        3_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS + 1,
      ),
      null,
    );

    const tampered = cookie.replace(
      `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=`,
      `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=x`,
    );
    const tamperedRequest = new Request("https://cloud.test/n", {
      headers: { Cookie: tampered },
    });
    assert.equal(await readCloudAppSession(env, tamperedRequest, 3_100), null);
  });

  it("renews a valid session past half its max age", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const issuedAt = 4_000;
    const renewalAt = issuedAt + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
    const cookie = await createCloudAppSessionCookie(env, oidcIdentity(), issuedAt);
    const request = new Request("https://cloud.test/n", {
      headers: { Cookie: cookie },
    });
    const session = await readCloudAppSession(env, request, renewalAt);

    const renewedCookie = await appSessionRenewalCookie(env, session, renewalAt);

    assert.match(renewedCookie ?? "", new RegExp(`^${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=`));
    assert.match(
      renewedCookie ?? "",
      new RegExp(`Max-Age=${NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS}`),
    );
    const renewed = await readCloudAppSession(
      env,
      new Request("https://cloud.test/n", {
        headers: { Cookie: renewedCookie ?? "" },
      }),
      renewalAt,
    );
    assert.equal(renewed?.principal, session?.principal);
    assert.equal(renewed?.principalNamespace, session?.principalNamespace);
    assert.equal(renewed?.displayName, session?.displayName);
    assert.equal(renewed?.issuedAt, renewalAt);
    assert.equal(renewed?.expiresAt, renewalAt + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS);
    assert.notEqual(renewed?.cacheKey, session?.cacheKey);
    assert.equal(
      await appSessionAccountKey(env, renewed!),
      await appSessionAccountKey(env, session!),
    );
    assert.notEqual(
      await appSessionAccountKey(env, session!, "account:other"),
      await appSessionAccountKey(env, session!),
    );
    assert.notEqual(
      await appSessionAccountKey(env, { ...session!, principal: "user:other" }),
      await appSessionAccountKey(env, session!),
    );
    assert.doesNotMatch(await appSessionAccountKey(env, session!), /anaconda|subject-a/);
  });

  it("does not renew before half its max age", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const issuedAt = 5_000;
    const beforeHalfLife = issuedAt + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2;
    const cookie = await createCloudAppSessionCookie(env, oidcIdentity(), issuedAt);
    const request = new Request("https://cloud.test/n", {
      headers: { Cookie: cookie },
    });
    const session = await readCloudAppSession(env, request, beforeHalfLife);

    assert.equal(await appSessionRenewalCookie(env, session, beforeHalfLife), null);
  });

  it("preserves verified-email proof through repeated renewal without refreshing its age", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const issuedAt = 10_000;
    let now = issuedAt;
    let cookie = await createCloudAppSessionCookie(env, oidcIdentity(), now);
    const first = await readCloudAppSession(
      env,
      new Request("https://cloud.test/n", { headers: { Cookie: cookie } }),
      now,
    );
    assert.ok(first);
    assert.equal(first.identityVerifiedAt, issuedAt);
    assert.match(first.verifiedEmailBinding ?? "", /^[A-Za-z0-9_-]{43}$/);
    const payload = JSON.parse(
      Buffer.from(cookie.split("=")[1]!.split(".")[0]!, "base64url").toString(),
    );
    assert.doesNotMatch(JSON.stringify(payload), /user@example\.test/);
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(first),
        " USER@example.test ",
        now,
      ),
      true,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(first),
        "changed@example.test",
        now,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        { ...sessionIdentity(first), principal: "other:person" },
        "user@example.test",
        now,
      ),
      false,
    );
    for (let renewal = 0; renewal < 3; renewal++) {
      now += NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
      const session = await readCloudAppSession(
        env,
        new Request("https://cloud.test/n", { headers: { Cookie: cookie } }),
        now,
      );
      assert.ok(session);
      cookie = (await appSessionRenewalCookie(env, session, now))!;
      const renewed = await readCloudAppSession(
        env,
        new Request("https://cloud.test/n", { headers: { Cookie: cookie } }),
        now,
      );
      assert.ok(renewed, "notebook session still renews");
      assert.equal(renewed.issuedAt, now);
      assert.equal(renewed.identityVerifiedAt, issuedAt);
      assert.equal(renewed.verifiedEmailBinding, first.verifiedEmailBinding);
      assert.equal(renewed.verifiedEmailDomainBinding, first.verifiedEmailDomainBinding);
    }
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(first),
        "user@example.test",
        issuedAt + 21_599,
      ),
      true,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(first),
        "user@example.test",
        issuedAt + 21_600,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(first),
        "user@example.test",
        issuedAt - 1,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        {
          ...sessionIdentity(first),
          metadata: {
            ...sessionIdentity(first).metadata,
            verifiedEmailBinding: "tampered",
          },
        },
        "user@example.test",
        issuedAt,
      ),
      false,
    );
  });

  it("keeps legacy or unverified sessions usable without creating verified-email proof on renewal", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    for (const email of [undefined, "user@example.test"]) {
      const identity = oidcIdentity();
      identity.metadata.email = email;
      identity.metadata.emailVerified = false;
      const cookie = await createCloudAppSessionCookie(env, identity, 20_000);
      const now = 20_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
      const session = await readCloudAppSession(
        env,
        new Request("https://cloud.test/n", { headers: { Cookie: cookie } }),
        now,
      );
      assert.ok(session);
      assert.equal(session.identityVerifiedAt, undefined);
      assert.equal(session.verifiedEmailBinding, undefined);
      const renewedCookie = await appSessionRenewalCookie(env, session, now);
      const renewed = await readCloudAppSession(
        env,
        new Request("https://cloud.test/n", { headers: { Cookie: renewedCookie! } }),
        now,
      );
      assert.ok(renewed);
      assert.equal(renewed.identityVerifiedAt, undefined);
      assert.equal(
        await appSessionHasFreshVerifiedEmail(
          env,
          sessionIdentity(renewed),
          "user@example.test",
          now,
        ),
        false,
      );
    }
  });

  it("does not renew expired or invalid sessions", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const issuedAt = 6_000;
    const cookie = await createCloudAppSessionCookie(env, oidcIdentity(), issuedAt);
    const expiredAt = issuedAt + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS + 1;
    const expiredSession = await readCloudAppSession(
      env,
      new Request("https://cloud.test/n", {
        headers: { Cookie: cookie },
      }),
      expiredAt,
    );

    const tampered = cookie.replace(
      `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=`,
      `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=x`,
    );
    const invalidSession = await readCloudAppSession(
      env,
      new Request("https://cloud.test/n", {
        headers: { Cookie: tampered },
      }),
      issuedAt + 1,
    );

    assert.equal(expiredSession, null);
    assert.equal(invalidSession, null);
    assert.equal(await appSessionRenewalCookie(env, expiredSession, expiredAt), null);
    assert.equal(await appSessionRenewalCookie(env, invalidSession, issuedAt + 1), null);
  });

  it("requires a configured signing secret and OIDC identity", async () => {
    await assert.rejects(
      () => createCloudAppSessionCookie({}, oidcIdentity(), 1_000),
      /app session signing is not configured/,
    );
    await assert.rejects(
      () =>
        createCloudAppSessionCookie(
          { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET },
          devIdentity(),
          1_000,
        ),
      /app sessions require OIDC identity/,
    );
  });

  it("clears the session with the same secure cookie attributes", () => {
    const cookie = clearCloudAppSessionCookie();

    assert.match(cookie, new RegExp(`^${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=`));
    assert.match(cookie, /Max-Age=0/);
    assert.match(cookie, new RegExp("Path=/"));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
  });
});

function sessionIdentity(session: CloudAppSession): AuthenticatedConnection {
  return appSessionConnectionIdentity(session, "browser:test", "viewer");
}

function oidcIdentity(overrides: { displayName?: string } = {}): AuthenticatedConnection {
  return {
    principal: "user:anaconda:subject-a",
    operator: "browser:tab",
    actorLabel: "user:anaconda:subject-a/browser:tab",
    scope: "viewer",
    metadata: {
      provider: "oidc",
      transport: "oidc-bearer",
      principalNamespace: "user:anaconda",
      displayName: overrides.displayName ?? "OIDC User",
      email: "user@example.test",
      emailVerified: true,
    },
  };
}

function devIdentity(): AuthenticatedConnection {
  return {
    principal: "user:dev:alice",
    operator: "browser:tab",
    actorLabel: "user:dev:alice/browser:tab",
    scope: "viewer",
    metadata: {
      provider: "dev",
      transport: "loopback-dev",
      principalNamespace: "user:dev",
      displayName: "Alice",
    },
  };
}

describe("server account picture", () => {
  it("keeps a bounded public picture only from the configured origin", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const identity = oidcIdentity();
    const origin = "https://auth.example";
    const create = (pictureOrigin?: string) =>
      createServerAppSession(env, identity, "session-a", 2000, 1000, { pictureOrigin });
    identity.metadata.avatarUrl = origin + "/p.jpg";
    assert.equal((await create()).avatarUrl, undefined);
    assert.equal((await create(origin)).avatarUrl, origin + "/p.jpg");
    for (const invalid of [
      undefined,
      "",
      "bad",
      "https://elsewhere.example/p",
      origin + "/p".repeat(1025),
      "https://user@auth.example/p",
      "blob:https://auth.example/one",
      "http://auth.example/p",
    ]) {
      identity.metadata.avatarUrl = invalid;
      assert.equal((await create(origin)).avatarUrl, undefined);
    }
    const local = "http://127.0.0.1:8788";
    identity.metadata.avatarUrl = local + "/p";
    assert.equal((await create(local)).avatarUrl, local + "/p");
    identity.metadata.avatarUrl = "http://auth.example/p";
    assert.equal((await create("http://auth.example")).avatarUrl, undefined);
  });

  it("accepts credential-free HTTPS pictures from any origin when allowHttpsPicture is enabled", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const identity = oidcIdentity();
    const create = (options?: { pictureOrigin?: string | null; allowHttpsPicture?: boolean }) =>
      createServerAppSession(env, identity, "session-a", 2000, 1000, options);
    identity.metadata.avatarUrl = "https://lh3.googleusercontent.com/a/avatar";
    assert.equal((await create({ allowHttpsPicture: false })).avatarUrl, undefined);
    assert.equal(
      (await create({ allowHttpsPicture: true })).avatarUrl,
      "https://lh3.googleusercontent.com/a/avatar",
    );
    // pictureOrigin takes precedence over allowHttpsPicture when configured.
    assert.equal(
      (await create({ pictureOrigin: "https://auth.example", allowHttpsPicture: true })).avatarUrl,
      undefined,
    );
    for (const invalid of [
      "http://lh3.googleusercontent.com/a/avatar",
      "https://user:pass@lh3.googleusercontent.com/a/avatar",
      "javascript:alert(1)",
      "https://avatars.example/" + "a".repeat(2040),
      "https://localhost/a.png",
      "https://sub.localhost/a.png",
      "https://printer.local/a.png",
      "https://foo.internal/a.png",
      "https://0.0.0.0/a.png",
      "https://10.0.0.1/a.png",
      "https://127.0.0.1/a.png",
      "https://169.254.169.254/a.png",
      "https://172.16.0.1/a.png",
      "https://172.31.255.255/a.png",
      "https://192.168.1.1/a.png",
      "https://100.64.0.1/a.png",
      "https://100.127.255.255/a.png",
      "https://[::1]/a.png",
      "https://[::]/a.png",
      "https://[fe80::1]/a.png",
      "https://[fc00::1]/a.png",
      "https://[fd12::1]/a.png",
      "https://[::ffff:127.0.0.1]/a.png",
    ]) {
      identity.metadata.avatarUrl = invalid;
      assert.equal((await create({ allowHttpsPicture: true })).avatarUrl, undefined, invalid);
    }
  });
});

describe("server account email", () => {
  it("seals only an opted-in, verified address and binds it to that person's session", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const identity = oidcIdentity();
    const create = (retainAccountEmail?: boolean) =>
      createServerAppSession(env, identity, "session-a", 2_000, 1_000, { retainAccountEmail });
    assert.equal((await create()).sealedAccountEmail, undefined);
    const session = await create(true);
    assert.ok(!JSON.stringify(session).includes("user@example.test"));
    assert.equal(await readServerAccountEmail(env, session), "user@example.test");
    assert.equal(await readServerAccountEmail(env, { ...session, cacheKey: "session-b" }), null);
    assert.equal(await readServerAccountEmail(env, { ...session, principal: "other" }), null);
    identity.metadata.emailVerified = false;
    assert.equal((await create(true)).sealedAccountEmail, undefined);
  });
});

describe("verified email domain proof", () => {
  it("binds normalized domain, account, namespace and verification time independently from exact-email proof", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const identity = oidcIdentity();
    identity.metadata.email = " Employee@Anaconda.com ";
    const cookie = await createCloudAppSessionCookie(env, identity, 1_000);
    const session = await readCloudAppSession(
      env,
      new Request("https://cloud.test", { headers: { Cookie: cookie } }),
      1_001,
    );
    assert.ok(session);
    const proof = sessionIdentity(session);
    assert.ok(await appSessionHasFreshVerifiedEmailDomain(env, proof, "anaconda.com", 1_001));
    assert.notEqual(session.verifiedEmailDomainBinding, session.verifiedEmailBinding);
    for (const domain of [
      "gmail.com",
      "sub.anaconda.com",
      "anaconda.com.attacker.test",
      "ANACONDA.COM",
      "anaconda.com\n",
    ]) {
      assert.equal(await appSessionHasFreshVerifiedEmailDomain(env, proof, domain, 1_001), false);
    }
    for (const changed of [
      { ...proof, principal: "user:anaconda:someone-else" },
      { ...proof, metadata: { ...proof.metadata, principalNamespace: "user:other" } },
      { ...proof, metadata: { ...proof.metadata, identityVerifiedAt: 1_001 } },
      {
        ...proof,
        metadata: { ...proof.metadata, verifiedEmailDomainBinding: session.verifiedEmailBinding },
      },
    ])
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(env, changed, "anaconda.com", 1_001),
        false,
      );
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        { NOTEBOOK_CLOUD_APP_SESSION_SECRET: "different-key".repeat(4) },
        proof,
        "anaconda.com",
        1_001,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(env, proof, "anaconda.com", 999),
      false,
    );
    const renewalAt = 1_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
    const renewedCookie = await appSessionRenewalCookie(env, session, renewalAt);
    const renewed = await readCloudAppSession(
      env,
      new Request("https://cloud.test", { headers: { Cookie: renewedCookie! } }),
      renewalAt,
    );
    assert.ok(renewed);
    assert.equal(renewed.verifiedEmailDomainBinding, session.verifiedEmailDomainBinding);
    assert.equal(renewed.identityVerifiedAt, 1_000);
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        env,
        sessionIdentity(renewed),
        "anaconda.com",
        1_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS,
      ),
      false,
    );
  });

  it("rejects forged, malformed, stale, future and non-session evidence", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const session = await createServerAppSession(env, oidcIdentity(), "test", 30_000, 1_000);
    const proof = sessionIdentity(session);
    for (const binding of [undefined, "", "tampered", "A".repeat(43), "!".repeat(43)]) {
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(
          env,
          {
            ...proof,
            metadata: { ...proof.metadata, verifiedEmailDomainBinding: binding },
          },
          "example.test",
          1_000,
        ),
        false,
      );
    }
    for (const verifiedAt of [undefined, 0, -1, 1_000.5, NaN, Infinity, 1_001]) {
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(
          env,
          {
            ...proof,
            metadata: { ...proof.metadata, identityVerifiedAt: verifiedAt },
          },
          "example.test",
          1_000,
        ),
        false,
      );
    }
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        env,
        {
          ...proof,
          metadata: { ...proof.metadata, provider: "oidc" },
        },
        "example.test",
        1_000,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        env,
        proof,
        "example.test",
        1_000 + NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS - 1,
      ),
      true,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        env,
        proof,
        "example.test",
        1_000 + NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS,
      ),
      false,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        {
          ...proof,
          metadata: { ...proof.metadata, verifiedEmailBinding: session.verifiedEmailDomainBinding },
        },
        "user@example.test",
        1_000,
      ),
      false,
    );
  });

  it("accepts exact ASCII domains including punycode and never their parent domain", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    for (const domain of ["sub.example.test", "xn--bcher-kva.test", "my--team.example.test"]) {
      const identity = oidcIdentity();
      identity.metadata.email = `user@${domain}`;
      const session = await createServerAppSession(env, identity, "test", 30_000, 1_000);
      const proof = sessionIdentity(session);
      assert.equal(await appSessionHasFreshVerifiedEmailDomain(env, proof, domain, 1_000), true);
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(env, proof, "example.test", 1_000),
        false,
      );
    }
    // Even authenticated malformed email domains cannot become usable domain proof.
    for (const domain of [
      "-bad.test",
      "bad-.test",
      "bad..test",
      "bad_test",
      "a".repeat(64) + ".test",
      "example.test.",
      "\u212Aexample.test",
      "bücher.test",
      Array(5).fill("a".repeat(63)).join("."),
    ]) {
      const identity = oidcIdentity();
      identity.metadata.email = `user@${domain}`;
      const session = await createServerAppSession(env, identity, "test", 30_000, 1_000);
      assert.equal(session.verifiedEmailDomainBinding, undefined);
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(
          env,
          sessionIdentity(session),
          domain.toLowerCase(),
          1_000,
        ),
        false,
      );
    }
  });

  it("keeps an older exact-email-only cookie usable through renewal without upgrading its proof", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    const cookie = await createCloudAppSessionCookie(env, oidcIdentity(), 1_000);
    const payload = JSON.parse(
      Buffer.from(cookie.split("=")[1]!.split(".")[0]!, "base64url").toString(),
    );
    delete payload.verified_email_domain_binding;
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signature = createHmac("sha256", SESSION_SECRET).update(encoded).digest("base64url");
    const legacyCookie = `${NOTEBOOK_CLOUD_APP_SESSION_COOKIE_NAME}=${encoded}.${signature}`;
    const now = 1_000 + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
    const legacy = await readCloudAppSession(
      env,
      new Request("https://cloud.test", { headers: { Cookie: legacyCookie } }),
      now,
    );
    assert.ok(legacy);
    const renewedCookie = await appSessionRenewalCookie(env, legacy, now);
    assert.ok(renewedCookie);
    const renewed = await readCloudAppSession(
      env,
      new Request("https://cloud.test", { headers: { Cookie: renewedCookie } }),
      now,
    );
    assert.ok(renewed);
    assert.equal(renewed.verifiedEmailDomainBinding, undefined);
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        env,
        sessionIdentity(renewed),
        "user@example.test",
        now,
      ),
      true,
    );
    assert.equal(
      await appSessionHasFreshVerifiedEmailDomain(
        env,
        sessionIdentity(renewed),
        "example.test",
        now,
      ),
      false,
    );
  });

  it("does not manufacture domain evidence from missing, unverified or invalid emails", async () => {
    const env = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
    for (const [email, emailVerified] of [
      [undefined, true],
      ["employee@anaconda.com", false],
      ["not-an-email", true],
    ] as const) {
      const identity = oidcIdentity();
      identity.metadata.email = email;
      identity.metadata.emailVerified = emailVerified;
      const cookie = await createCloudAppSessionCookie(env, identity, 1_000);
      const session = await readCloudAppSession(
        env,
        new Request("https://cloud.test", { headers: { Cookie: cookie } }),
        1_001,
      );
      assert.ok(session);
      assert.equal(session.verifiedEmailDomainBinding, undefined);
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(
          env,
          sessionIdentity(session),
          "anaconda.com",
          1_001,
        ),
        false,
      );
    }
  });
});

describe("session keyring", () => {
  const NEXT_SECRET = "fedcba9876543210fedcba9876543210-next";
  const legacy = { NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET };
  const keyring = (active: string, keys: Record<string, string>) => ({
    NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active, keys }),
  });
  const rotated = keyring("k2", { k1: SESSION_SECRET, k2: NEXT_SECRET });
  const retired = keyring("k2", { k2: NEXT_SECRET });
  const read = (env: object, cookie: string, now: number) =>
    readCloudAppSession(
      env,
      new Request("https://cloud.test/n", { headers: { Cookie: cookie } }),
      now,
    );

  it("signs the same bytes as the single secret when the keyring names only k1", async () => {
    const single = keyring("k1", { k1: SESSION_SECRET });
    const fromSecret = await createServerAppSession(legacy, oidcIdentity(), "c", 9_000, 1_000);
    const fromKeyring = await createServerAppSession(single, oidcIdentity(), "c", 9_000, 1_000);
    assert.deepEqual(fromKeyring, fromSecret);
  });

  it("verifies cookies and email proofs from old and new keys, and signs with the active one", async () => {
    const now = 30_000;
    const oldCookie = await createCloudAppSessionCookie(legacy, oidcIdentity(), now);
    const newCookie = await createCloudAppSessionCookie(rotated, oidcIdentity(), now);
    for (const [cookie, label] of [
      [oldCookie, "k1"],
      [newCookie, "k2"],
    ] as const) {
      const session = await read(rotated, cookie, now);
      assert.ok(session, `${label} cookie reads under the rotated keyring`);
      const identity = sessionIdentity(session);
      assert.equal(
        await appSessionHasFreshVerifiedEmail(rotated, identity, "user@example.test", now),
        true,
      );
      assert.equal(
        await appSessionHasFreshVerifiedEmailDomain(rotated, identity, "example.test", now),
        true,
      );
    }
    // The k2 cookie is signed with k2: the single k1 secret refuses it, and a
    // keyring without k1 refuses the old cookie.
    assert.equal(await read(legacy, newCookie, now), null);
    assert.ok(await read(retired, newCookie, now));
    assert.equal(await read(retired, oldCookie, now), null);
    const oldSession = (await read(rotated, oldCookie, now))!;
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        retired,
        sessionIdentity(oldSession),
        "user@example.test",
        now,
      ),
      false,
    );
  });

  it("renews an old-key cookie under the active key", async () => {
    const issuedAt = 40_000;
    const oldCookie = await createCloudAppSessionCookie(legacy, oidcIdentity(), issuedAt);
    const now = issuedAt + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
    const session = await read(rotated, oldCookie, now);
    const renewed = await appSessionRenewalCookie(rotated, session, now);
    assert.ok(renewed);
    const value = renewed.split(";", 1)[0]!;
    const renewedSession = await read(retired, value, now);
    assert.ok(renewedSession, "the renewed cookie verifies without k1");
    assert.equal(
      await appSessionHasFreshVerifiedEmail(
        retired,
        sessionIdentity(renewedSession),
        "user@example.test",
        now,
      ),
      false,
      "renewal keeps the original k1 proof rather than minting a new one",
    );
  });

  it("fails closed on a malformed keyring instead of using the single secret", async () => {
    const cookie = await createCloudAppSessionCookie(legacy, oidcIdentity(), 50_000);
    const malformed = {
      ...legacy,
      NOTEBOOK_CLOUD_APP_SESSION_KEYS: JSON.stringify({ active: "k1", keys: { k1: "short" } }),
    };
    assert.throws(() => appSessionConfigured(malformed), /key k1 is shorter than 32 bytes/);
    assert.equal(await read(malformed, cookie, 50_000), null);
    await assert.rejects(
      createCloudAppSessionCookie(malformed, oidcIdentity(), 50_000),
      /NOTEBOOK_CLOUD_APP_SESSION_KEYS is invalid/,
    );
  });

  it("preserves optional entitledPageLimit (including 0) across server and cookie sessions", async () => {
    const now = 60_000;
    for (const limit of [0, 500]) {
      const identity = oidcIdentity();
      identity.metadata.entitledPageLimit = limit;
      const serverSession = await createServerAppSession(
        legacy,
        identity,
        "entitled-session",
        now + 300,
        now,
      );
      assert.equal(serverSession.entitledPageLimit, limit);
      assert.equal(
        appSessionConnectionIdentity(serverSession, "browser", "owner").metadata.entitledPageLimit,
        limit,
      );

      const cookie = await createCloudAppSessionCookie(legacy, identity, now);
      const parsed = await read(legacy, cookie, now);
      assert.equal(parsed?.entitledPageLimit, limit);
      const renewedAt = now + NOTEBOOK_CLOUD_APP_SESSION_MAX_AGE_SECONDS / 2 + 1;
      const renewedCookie = await appSessionRenewalCookie(legacy, parsed, renewedAt);
      assert.ok(renewedCookie);
      const renewed = await read(legacy, renewedCookie.split(";", 1)[0]!, renewedAt);
      assert.equal(renewed?.entitledPageLimit, limit);
    }

    const absent = await createServerAppSession(
      legacy,
      oidcIdentity(),
      "plain-session",
      now + 300,
      now,
    );
    assert.equal("entitledPageLimit" in absent, false);
  });
});
