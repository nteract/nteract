import { test } from "node:test";
import assert from "node:assert/strict";
import { Storage } from "./projects-fixture.mjs";
import {
  issueAssetDownload,
  verifyAssetDownload,
  downloadIdentity,
  DOWNLOAD_TTL_MS,
} from "./asset-downloads.ts";
import { openUploadCapability } from "./asset-uploads.ts";
const page = "00000000-0000-4000-8000-000000000001";
const asset = "a".repeat(64);
const now = 1_000_000;
const issuer = {
  principal: "owner",
  canWrite: false,
  credentialKind: "oauth",
  grantId: "grant",
  expiresAt: now + 60_000,
};

test("download capabilities bind purpose, Page, asset, grant and remaining credential lifetime", async () => {
  const storage = new Storage();
  const result = await issueAssetDownload(
    storage,
    page,
    asset,
    issuer,
    "https://pages.invalid",
    now,
  );
  const token = new URL(result.download_url).searchParams.get("download");
  assert.equal(Date.parse(result.expires_at), issuer.expiresAt);
  const claims = await verifyAssetDownload(
    storage,
    token,
    page,
    asset,
    async (g) => g === "grant",
    now,
  );
  assert.equal(downloadIdentity(claims).canWrite, false);
  assert.equal(await openUploadCapability(storage, token), null);
  for (const [p, a, active, at] of [
    [page, asset, false, now],
    [page, "b".repeat(64), true, now],
    ["other", asset, true, now],
    [page, asset, true, issuer.expiresAt],
  ]) {
    await assert.rejects(
      verifyAssetDownload(storage, token, p, a, async () => active, at),
      { code: "download_capability_invalid" },
    );
  }
  const long = await issueAssetDownload(
    storage,
    page,
    asset,
    { ...issuer, expiresAt: now + DOWNLOAD_TTL_MS * 2 },
    "https://pages.invalid",
    now,
  );
  assert.equal(Date.parse(long.expires_at), now + DOWNLOAD_TTL_MS);
});
