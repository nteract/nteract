// Inert policy prototype. No network, credentials, GitHub callbacks or workflow
// integration. Caller MUST independently authenticate and resolve GitHub state;
// see docs/runbooks/stable-promotion-approval.md before adopting this contract.
import {createHash, createHmac, timingSafeEqual} from "node:crypto";

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const id = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const idList = value => Array.isArray(value) && value.every(id) && new Set(value).size === value.length;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const signing = "release-signing-stable";
const publishing = "release-stable";
const builds = [
  "build-notebook-macos-arm64", "build-notebook-macos-x64",
  "build-notebook-windows-arm64", "build-notebook-windows-x64",
  "build-notebook-linux/x64", "build-notebook-linux/arm64",
];
const buildPrerequisites = ["compute-version", "build-wasm"];
const releasePrerequisites = [
  ...buildPrerequisites, ...builds, "build-linux/x64", "build-linux/arm64",
  "build-macos", "smoke-fedora-appimage/arm64", "smoke-fedora-appimage/x64",
  ...["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc", "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-apple-darwin"]
    .map(target => `build-python-wheels/${target}`),
];
export const protectedJobs = Object.freeze(Object.fromEntries([
  ...builds.map(job => [job, signing]),
  ["sign-release-checksums", signing],
  ["prerelease", publishing],
  ["publish-plugin", publishing],
  ["publish-release-checksums-signature", publishing],
  ["publish-pypi", publishing],
]));

const identity = run => [
  run.repositoryId, run.workflowId, run.workflowPath, run.ref,
  run.sourceSha, run.releaseTag, run.workflowGraphDigest, run.runId, run.attempt,
  run.actorId, run.triggeringActorId,
];
export const intentDigest = run => hash(JSON.stringify(identity(run)));

// Only a pure signature/replay check; the adapter must atomically reserve
// authenticated deliveries and persist callback decisions across invocations.
export function checkDelivery(input) {
  if (!record(input)) return false;
  const {body, signature, deliveryId, secret, seenIds, seenBodies} = input;
  if (!Buffer.isBuffer(body) || !Buffer.isBuffer(secret) || !secret.length ||
      typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      typeof deliveryId !== "string" || !deliveryId ||
      !(seenIds instanceof Set) || !(seenBodies instanceof Set)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const supplied = Buffer.from(signature.slice(7), "hex");
  return timingSafeEqual(expected, supplied) && !seenIds.has(deliveryId) && !seenBodies.has(hash(body));
}

const deny = reason => ({eligible: false, reason});
const allSucceeded = (results, keys) => keys.every(key => results?.[key] === "success");

function prerequisitesSatisfied(job, evidence) {
  const results = evidence.results;
  if (builds.includes(job)) return allSucceeded(results, buildPrerequisites);
  if (job === "prerelease") return allSucceeded(results, releasePrerequisites);
  if (job === "publish-plugin") return allSucceeded(results, ["compute-version", "prerelease"]);
  // Recovery deliberately mirrors the workflow: a published GitHub release
  // still needs its checksum signature even after a subsequent step fails.
  if (job === "sign-release-checksums") {
    return allSucceeded(results, ["compute-version"]) && evidence.releasePublished === true;
  }
  if (job === "publish-release-checksums-signature") {
    return allSucceeded(results, ["compute-version"]) &&
      evidence.releasePublished === true && evidence.checksumSigned === true &&
      allSucceeded(results, ["sign-release-checksums"]);
  }
  if (job === "publish-pypi") return evidence.reusableReleaseResult === "success" &&
    evidence.releasePublished === true && evidence.checksumSigned === true &&
    allSucceeded(results, ["publish-release-checksums-signature", "attest-release-assets"]);
  return false;
}

// 'run', 'event', 'approval', and 'evidence' are separately authenticated
// normalized service records, never job-provided outputs or request bodies.
// An approval covers exactly one attempt, with a bounded lifetime. The service
// must derive the complete pending job set from authoritative GitHub data and
// a reviewed, pinned graph; the callback API itself has no per-job parameter.
export function evaluatePromotion(input) {
  if (!record(input)) return deny("missing context");
  const {config, run, event, approval, evidence, now} = input;
  if (![config, run, event, approval, evidence].every(record) || !Number.isSafeInteger(now)) {
    return deny("missing context");
  }
  if (!id(config.repositoryId) || !id(config.workflowId) ||
      run.repositoryId !== config.repositoryId || run.workflowId !== config.workflowId ||
      run.workflowPath !== ".github/workflows/release-stable.yml" ||
      !matches(sha, run.sourceSha) || !matches(digest, run.workflowGraphDigest) ||
      !matches(/^v\d+\.\d+\.\d+-stable\.\d{12}$/, run.releaseTag) ||
      !id(run.runId) || !id(run.attempt) || !id(run.actorId) || !id(run.triggeringActorId) ||
      !(run.ref === "refs/heads/main" || matches(/^refs\/tags\/v[^\s/]+$/, run.ref))) {
    return deny("wrong run identity");
  }
  if (run.status !== "in_progress" && run.status !== "waiting") return deny("inactive run");
  if (!record(config.reviewedGraphs) || !Object.hasOwn(config.reviewedGraphs, run.sourceSha) ||
      config.reviewedGraphs[run.sourceSha] !== run.workflowGraphDigest ||
      evidence.resolvedRefSha !== run.sourceSha || evidence.reservedReleaseTag !== run.releaseTag ||
      evidence.reservedReleaseTagSha !== run.sourceSha) return deny("unreviewed or changed source/graph");
  if (event.intent !== intentDigest(run) ||
      evidence.intent !== event.intent || approval.intent !== event.intent) return deny("identity mismatch");
  if (![signing, publishing].includes(event.environment)) return deny("wrong environment");
  if (approval.decision !== "approve" || !id(approval.reviewerId) ||
      !idList(config.reviewerIds) || !config.reviewerIds.includes(approval.reviewerId) ||
      !idList(evidence.currentReviewerIds) || !evidence.currentReviewerIds.includes(approval.reviewerId) ||
      [run.actorId, run.triggeringActorId].includes(approval.reviewerId)) return deny("not independent");
  if (!Number.isSafeInteger(approval.approvedAt) || !Number.isSafeInteger(approval.expiresAt) ||
      approval.approvedAt > now || approval.expiresAt <= now ||
      approval.expiresAt - approval.approvedAt > config.maxApprovalAgeMs ||
      !Number.isSafeInteger(config.maxApprovalAgeMs) || config.maxApprovalAgeMs <= 0) return deny("stale approval");
  if (!Number.isSafeInteger(evidence.observedAt) || evidence.observedAt > now ||
      now - evidence.observedAt > 30_000 || evidence.completePendingSet !== true) return deny("incomplete or stale observation");
  if (!Array.isArray(evidence.pendingJobs) || !evidence.pendingJobs.length ||
      new Set(evidence.pendingJobs.map(job => job?.id)).size !== evidence.pendingJobs.length ||
      new Set(evidence.pendingJobs.map(job => job?.key)).size !== evidence.pendingJobs.length) return deny("missing or ambiguous jobs");
  for (const job of evidence.pendingJobs) {
    if (!record(job) || !id(job.id) || typeof job.key !== "string" ||
        !Object.hasOwn(protectedJobs, job.key) || job.environment !== event.environment ||
        protectedJobs[job.key] !== event.environment || job.status !== "waiting" ||
        !prerequisitesSatisfied(job.key, evidence)) return deny("unexpected or unready job");
  }
  return {eligible: true, reason: "independent approval covers all observed pending jobs"};
}
