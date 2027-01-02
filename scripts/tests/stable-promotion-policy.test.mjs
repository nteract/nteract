import assert from "node:assert/strict";
import {createHmac, createHash} from "node:crypto";
import {test} from "node:test";
import {checkDelivery, evaluatePromotion, intentDigest, protectedJobs} from "../ci/stable-promotion-policy.mjs";

const now = 1_800_000_000_000;
const sourceSha = "a".repeat(40);
const workflowGraphDigest = "b".repeat(64);
function fixture() {
  const run = {
    repositoryId: 123, workflowId: 456, workflowPath: ".github/workflows/release-stable.yml",
    ref: "refs/tags/v2.11.1-nightly.example", sourceSha, releaseTag: "v2.11.1-stable.202701020000",
    workflowGraphDigest, runId: 789,
    attempt: 1, actorId: 1, triggeringActorId: 1, status: "waiting",
  };
  const intent = intentDigest(run);
  return {
    config: {repositoryId: 123, workflowId: 456, reviewerIds: [1, 2, 3],
      reviewedGraphs: {[sourceSha]: workflowGraphDigest}, maxApprovalAgeMs: 86_400_000},
    run, now,
    event: {intent, environment: "release-signing-stable"},
    approval: {intent, decision: "approve", reviewerId: 2, approvedAt: now - 1_000, expiresAt: now + 1_000},
    evidence: {intent, resolvedRefSha: sourceSha, reservedReleaseTag: run.releaseTag, reservedReleaseTagSha: sourceSha, observedAt: now, completePendingSet: true, currentReviewerIds: [1, 2, 3],
      results: {"compute-version": "success", "build-wasm": "success"},
      pendingJobs: [{id: 101, key: "build-notebook-macos-arm64", environment: "release-signing-stable", status: "waiting"}]},
  };
}
const eligible = data => evaluatePromotion(data).eligible;
test("one exact approval covers separate observed signing legs", () => {
  const input = fixture();
  for (const [key, environment] of Object.entries(protectedJobs).filter(([key]) => key.startsWith("build"))) {
    input.evidence.pendingJobs = [{id: 100, key, environment, status: "waiting"}];
    assert.equal(eligible(input), true, key);
  }
});
test("all pending signing jobs are covered, and prerelease checks every leg", () => {
  const f = fixture();
  f.evidence.pendingJobs.push({id: 102, key: "build-notebook-macos-x64",
    environment: "release-signing-stable", status: "waiting"});
  assert.equal(eligible(f), true);
  f.evidence.pendingJobs[1].key = "unknown";
  assert.equal(eligible(f), false);
  f.event.environment = "release-stable";
  f.evidence.pendingJobs = [{id: 103, key: "prerelease", environment: "release-stable", status: "waiting"}];
  const required = [
    ...Object.keys(protectedJobs).filter(key => key.startsWith("build")),
    "build-linux/x64", "build-linux/arm64", "build-macos", "smoke-fedora-appimage/arm64",
    "smoke-fedora-appimage/x64", "build-python-wheels/x86_64-pc-windows-msvc",
    "build-python-wheels/aarch64-pc-windows-msvc", "build-python-wheels/x86_64-unknown-linux-gnu",
    "build-python-wheels/aarch64-unknown-linux-gnu", "build-python-wheels/aarch64-apple-darwin",
    "build-python-wheels/x86_64-apple-darwin",
  ];
  for (const key of required) f.evidence.results[key] = "success";
  assert.equal(eligible(f), true);
  delete f.evidence.results["build-notebook-linux/arm64"];
  assert.equal(eligible(f), false);
  f.evidence.pendingJobs[0].key = "publish-release-checksums-signature";
  f.evidence.releasePublished = true;
  f.evidence.checksumSigned = true;
  assert.equal(eligible(f), false);
  f.evidence.results["sign-release-checksums"] = "success";
  assert.equal(eligible(f), true);
  f.evidence.checksumSigned = false;
  assert.equal(eligible(f), false);
});
test("same approval covers later publishing and recovery stages, not an incomplete stage", () => {
  const f = fixture();
  f.event.environment = "release-stable";
  f.evidence.pendingJobs = [{id: 102, key: "publish-plugin", environment: "release-stable", status: "waiting"}];
  assert.equal(eligible(f), false);
  f.evidence.results.prerelease = "success";
  assert.equal(eligible(f), true);
  f.evidence.pendingJobs[0].key = "publish-pypi";
  assert.equal(eligible(f), false);
  f.evidence.reusableReleaseResult = "success";
  f.evidence.releasePublished = true;
  f.evidence.checksumSigned = true;
  f.evidence.results["publish-release-checksums-signature"] = "success";
  f.evidence.results["attest-release-assets"] = "success";
  assert.equal(eligible(f), true);
  f.evidence.results["attest-release-assets"] = "failure";
  assert.equal(eligible(f), false);
  f.event.environment = "release-signing-stable";
  f.evidence.pendingJobs = [{id: 103, key: "sign-release-checksums", environment: "release-signing-stable", status: "waiting"}];
  f.evidence.results.prerelease = "failure";
  assert.equal(eligible(f), true);
  f.evidence.releasePublished = false;
  assert.equal(eligible(f), false);
});
test("every binding change requires independent new approval", () => {
  for (const [field, value] of Object.entries({
    repositoryId: 124, workflowId: 457, workflowPath: ".github/workflows/other.yml",
    ref: "refs/heads/main", sourceSha: "c".repeat(40), workflowGraphDigest: "d".repeat(64),
    releaseTag: "v2.11.1-stable.202701020001", runId: 790, attempt: 2, actorId: 4, triggeringActorId: 4, status: "completed",
  })) {
    const f = fixture();
    f.run[field] = value;
    assert.equal(eligible(f), false, field);
  }
  const f = fixture();
  f.evidence.resolvedRefSha = "e".repeat(40);
  assert.equal(eligible(f), false);
  f.evidence.resolvedRefSha = sourceSha;
  f.evidence.reservedReleaseTagSha = "e".repeat(40);
  assert.equal(eligible(f), false);
  f.evidence.reservedReleaseTagSha = sourceSha;
  f.config.reviewedGraphs = {};
  assert.equal(eligible(f), false);
});
test("rerun requires fresh attempt approval and excludes both initial and rerun actors", () => {
  const f = fixture();
  f.run.attempt = 2;
  f.run.triggeringActorId = 2;
  const intent = intentDigest(f.run);
  f.event.intent = f.evidence.intent = f.approval.intent = intent;
  assert.equal(eligible(f), false);
  f.approval.reviewerId = 1;
  assert.equal(eligible(f), false);
  f.approval.reviewerId = 3;
  assert.equal(eligible(f), true);
});
test("fail closed on stale, unauthorized, absent, changed or ambiguous evidence", () => {
  assert.equal(eligible(null), false);
  assert.equal(eligible([]), false);
  const mutations = [
    f => { f.config.reviewerIds = "12"; }, f => { f.evidence.currentReviewerIds = [1, 3]; },
    f => { delete f.evidence.currentReviewerIds; }, f => { f.evidence.currentReviewerIds = "12"; }, f => { f.config.reviewerIds = [1, 2, 2]; },
    f => { f.approval.reviewerId = 8; }, f => { f.approval.reviewerId = 1; },
    f => { f.approval.decision = "deny"; }, f => { f.approval.expiresAt = now; },
    f => { f.approval.approvedAt = now + 1; }, f => { f.approval.expiresAt = now + 90_000_000; },
    f => { f.approval.intent = "other"; }, f => { f.approval = null; },
    f => { f.evidence.observedAt = now - 30_001; },
    f => { f.evidence.reservedReleaseTag = "v2.11.1-stable.202701020001"; }, f => { f.evidence.completePendingSet = false; },
    f => { f.evidence.pendingJobs = []; }, f => { f.evidence.pendingJobs.push({...f.evidence.pendingJobs[0]}); },
    f => { f.evidence.pendingJobs.push({...f.evidence.pendingJobs[0], id: 999}); },
    f => { f.evidence.pendingJobs.push({id: 999, key: "unauthorized-job", environment: f.event.environment, status: "waiting"}); },
    f => { f.evidence.pendingJobs[0].environment = "release-stable"; },
    f => { f.evidence.pendingJobs[0].status = "completed"; },
    f => { f.evidence.results["build-wasm"] = "failure"; },
    f => { f.event.environment = "release-nightly"; },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    assert.equal(eligible(f), false, String(mutate));
  }
});
test("raw delivery authenticity and replay checks", () => {
  const body = Buffer.from(JSON.stringify({example: "synthetic"}));
  const secret = Buffer.from("fake-test-secret");
  const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  const f = {body, secret, signature, deliveryId: "test-delivery", seenIds: new Set(), seenBodies: new Set()};
  assert.equal(checkDelivery(f), true);
  assert.equal(checkDelivery(null), false);
  assert.equal(checkDelivery({...f, signature: "sha256=" + "0".repeat(64)}), false);
  assert.equal(checkDelivery({...f, body: Buffer.from("modified")}), false);
  assert.equal(checkDelivery({...f, seenIds: new Set([f.deliveryId])}), false);
  assert.equal(checkDelivery({...f, deliveryId: "different-delivery", seenBodies: new Set([createHash("sha256").update(body).digest("hex")])}), false);
});
