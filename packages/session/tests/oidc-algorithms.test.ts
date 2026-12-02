// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { verifyOidcIdToken } from "../src/request-auth.ts";

const issuer = "https://issuer.example";
const clientId = "pages";

async function credential(alg: "RS256" | "ML-DSA-65") {
  const algorithm =
    alg === "RS256"
      ? {
          name: "RSASSA-PKCS1-v1_5",
          hash: "SHA-256",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
        }
      : { name: alg };
  const keys = (await crypto.subtle.generateKey(algorithm, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: alg };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = [
    encode({ alg, kid: alg }),
    encode({ iss: issuer, aud: clientId, sub: "user", iat: now, exp: now + 120 }),
  ].join(".");
  const sig = await crypto.subtle.sign(algorithm, keys.privateKey, Buffer.from(input));
  return { jwk, token: input + "." + Buffer.from(sig).toString("base64url") };
}

function verify(token: string, keys: JsonWebKey[], algorithms?: string) {
  return verifyOidcIdToken(
    {
      NOTEBOOK_CLOUD_OIDC_ISSUER: issuer,
      NOTEBOOK_CLOUD_OIDC_CLIENT_ID: clientId,
      NOTEBOOK_CLOUD_OIDC_JWKS_JSON: JSON.stringify({ keys }),
      NOTEBOOK_CLOUD_OIDC_SIGNING_ALGORITHMS: algorithms,
    },
    token,
  );
}

test("OIDC defaults to RS256 and rejects invalid policy configuration", async () => {
  const rsa = await credential("RS256");
  assert.equal((await verify(rsa.token, [rsa.jwk])).sub, "user");
  for (const invalid of ["", "RS256,none", "HS256"]) {
    await assert.rejects(verify(rsa.token, [rsa.jwk], invalid), { status: 503 });
  }
  await assert.rejects(verify(rsa.token, [rsa.jwk], "ML-DSA-65"), { status: 401 });
});

test("issuer can overlap RSA and ML-DSA-65 and then retire RSA", async (t) => {
  let pq;
  try {
    pq = await credential("ML-DSA-65");
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotSupportedError")) throw error;
    t.skip("This runtime lacks native ML-DSA-65");
    return;
  }
  const rsa = await credential("RS256");
  const keys = [rsa.jwk, pq.jwk];
  const overlap = "RS256,ML-DSA-65";
  await assert.rejects(verify(pq.token, keys), { status: 401 });
  for (const token of [rsa.token, pq.token]) {
    assert.equal((await verify(token, keys, overlap)).sub, "user");
  }
  assert.equal((await verify(pq.token, keys, "ML-DSA-65")).sub, "user");
  await assert.rejects(verify(rsa.token, keys, "ML-DSA-65"), { status: 401 });
  await assert.rejects(verify(pq.token, [{ ...pq.jwk, alg: undefined }], overlap), { status: 401 });
  const wrongKey = await credential("ML-DSA-65");
  await assert.rejects(verify(pq.token, [wrongKey.jwk], overlap), /signature is invalid/);
});
