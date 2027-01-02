# Draft: one independent approval for an exact stable promotion

**Design proposal only.** This PR does not change workflows, environments,
permissions, credentials, trusted publishers, or release triggers. The pure
Node policy and synthetic tests cannot approve a real run. Keep native
reviewers until an independently reviewed integration demonstrates equivalent
protection; this design is not ready for production.

## Why a custom protection rule

The current stable workflow calls `release-common.yml` from
`release-stable.yml`. Signing builds and the checksum signer use
`release-signing-stable`; GitHub release, plugin, checksum signature, and
caller-level PyPI publishing use `release-stable`. Both have a `main` branch and
`v*` tag deployment policy. The release runbook documents the separate signing
and publishing trust boundaries. The current PyPI publisher needs its caller
workflow identity; Azure OIDC needs the signing environment identity.

Native required reviewers gate each job, not an entire future workflow run;
selecting both environments in the review dialog only handles pending jobs.
`environment.deployment: false` retains native reviewers and loses deployment
audit history. A single gate followed by unprotected jobs is not equivalent;
passing secrets through outputs or moving them to a shared environment also
breaks the boundaries. Neither is proposed.

A protected promotion-intent PR or signed tag is useful as human evidence, but
does not itself authorize later environment jobs. Restricting tags alone would
not constrain arbitrary workflow dispatches or bind an authorization to a run
attempt. Using an approval PR as the only protection would require new rulesets
and a separate trusted enforcement mechanism. An additional GitHub App
protection rule directly gates each existing environment and has the least
workflow churn: no signing/publishing credential relocation or OIDC changes.
It does require a separately operated service, App installation and durable
state; native GitHub environments alone cannot provide this capability.

Official documentation: [deployment environments](https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments),
[deployment reviews](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments),
[custom deployment protection rules](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/create-custom-protection-rules),
[configuration](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/configure-custom-protection-rules),
[workflow run REST API](https://docs.github.com/en/rest/actions/workflow-runs).

## Independent promotion intent

The external gate (not workflow code) resolves the exact repository numeric ID,
stable workflow ID/path, dispatch ref, source SHA, independently verified
reserved stable release tag and its resolution to the source SHA, SHA-256 of an independently
reviewed pinned workflow graph, run ID, run attempt and initial/triggering actor
IDs from authoritative GitHub state. The graph includes both YAML files,
reusable job identities and matrix legs, and immutable resolved action/script
and downloaded tool dependencies. The current release graph still references
mutable action tags (for example, checkout v6) and downloaded tools such as
git-cliff. A digest of the YAML alone does not pin those bytes. Before activation
independently review an immutable resolved dependency closure and establish
that the actual release executes that closure; if this requires a separate
workflow pinning/provenance change, review that separately, not in this draft.
Do not activate if the service cannot establish the closure.
An independent reviewer authenticates to the gate and explicitly approves the
exact intent digest with a bounded validity window (suggest 24 hours). Reject
both original actor and rerun actor, revoked reviewers, stale or changed
intents, source/tag movement, ambiguous API data, and unexpected jobs. The
reviewer must have current repository authorization and be on the separately
managed reviewer list. Do not treat an ordinary workflow success, branch
author, GitHub sender or workflow artifact as proof of approval.

The current unprotected `compute-version` job reserves a timestamped stable
release tag before the first reviewed environment job, so obtain the approval
after resolving that reserved target and bind it to the intent. The nightly
dispatch tag often differs from this new stable tag. Verify both ref and
reserved release tag resolutions on subsequent callbacks. The existing
unprotected runtime-peer image publish job runs after prerelease; this design
does not expand native environment coverage to that job or tag reservation.
Those behaviors and their existing dependency checks are intentionally
unchanged, not new approval boundaries.

A single attempt's approval applies to later eligible jobs in either stable
environment, never to other runs, refs, SHAs, graph versions or attempts.
A rerun of a failed job requires one fresh independent approval for its new
attempt; existing source/tag and artifact checks must remain. No rerun expands
the approved release scope. Native workflow dependencies and failure/recovery
rules stay authoritative.

## API limitation and prototype boundary

GitHub's custom rule webhook identifies a run and environment. The documented
callback approves/rejects **run + environment**, not an individual job ID.
The adapter must independently derive a complete protected job inventory from
the exact pinned reviewed graph, resolve the full pending set for that
environment and attempt using authenticated GitHub APIs, validate all eligible
jobs and their dependencies, and recheck immediately before any callback.
The webhook is not proof of that inventory. Exact reuse/matrix identity and
per-attempt pending-set binding, including concurrency between callbacks,
**must be demonstrated in a disposable non-production repository**. If the API
does not expose sufficient reliable evidence, do not activate the design. An
environment-wide callback is safe only if every job it can admit is already
within the independent approval's immutable graph and current attempt.
Do not infer a job name from an untrusted job output or assume a webhook is
per-job. If an unknown job could slip between the observation and callback,
block activation until the guarantee is established.

`scripts/ci/stable-promotion-policy.mjs` is a fail-closed, side-effect-free
reference policy, not a deployable gate. Normalized records must come from a
trusted adapter, not raw HTTP request JSON or the candidate workflow. It
checks a separately reviewed graph, source/ref, exact intent, known job
identities, independent reviewer eligibility checked against both configured
allowlist and freshly observed current repository authorization, freshness, complete pending-set
contract and prerequisite evidence. Workflow graph derivation, GitHub result
and output provenance, actor/reviewer authentication, lease/transaction
handling and API callbacks are deliberately not implemented. The policy's
webhook check validates HMAC over raw body; its caller must authenticate the
event type, installation, expected app, repo, action and run details, use a
fixed allowlisted GitHub endpoint (never blindly follow callback URLs), and
atomically record delivery ID and body digest with durable replay handling.
An exact duplicate/redelivery may return the prior result only after
revalidating current intent; it must not generate a second authorization.
The service must reject unknown/ambiguous contexts and never approve on
timeouts, errors or outages. A callback error or uncertain network result
requires readback/reconciliation, not a permissive retry.

Run the prototype tests with:

```sh
node --test scripts/tests/stable-promotion-policy.test.mjs
```

## Migration plan (requires separate maintainer authorization)

1. Restore and verify the existing native independent reviewer settings
   (`prevent_self_review: true`, `can_admins_bypass: false`), exact deployment
   branch/tag policies and independent reviewer availability. No active
   stable release during changes. Record current configuration and rollback
   plan; do not move/reissue signing or publishing credentials.
2. Separately review and provision a minimally privileged GitHub App and
   authenticated gate service with a durable transactional store. GitHub's
   custom-rule documentation calls for Actions read and Deployments
   read/write; only request further read access shown necessary for resolving
   exact source and reviewers. Install only on the intended repository after
   approval. Keep app credentials outside release workflows and repository
   secrets. Protect the reviewed graph/config against modification by release
   initiators.
3. Prove the integration in a disposable test repository with harmless
   environments and synthetic releases. Verify wrong workflow/repo/run/ref,
   moved tag, changed graph, unauthorized/self/removed reviewer, replay,
   concurrent delivery, malformed payload, unknown/new/missing matrix job,
   stale snapshot, timeout/outage, cancellation and rerun all fail closed.
   Exercise all normal signing/publishing waves in their existing order,
   incomplete prerequisites, checksum recovery after a partial publication,
   exact artifact/source proofs and one new review on a failed-job rerun.
   Specifically validate run/environment callback binding described above.
4. Independently review the deployed adapter and observed test evidence.
   In the production repository, enable the vetted App rule on **both**
   `release-signing-stable` and `release-stable` while native reviewers
   remain enabled. Observe equivalent decisions with no permission changes
   to either release workflow or its OIDC providers. A separate maintainer
   must verify that all requested protected jobs are gated and App failures
   block rather than proceed. Do not remove native rules yet.
5. Only with separate explicit approval and no active release, replace the
   two native required-reviewer rules together with the verified App rule.
   Keep no-admin-bypass and existing branch/tag rules, independent review
   enforcement, signing secret isolation, trusted publisher names and all
   artifact/tag checks. If any requirement remains unproven, do not proceed.
   Run one independently reviewed promotion and compare audit records to
   expected job inventory, provenance, checksums and publisher identity.
6. Roll back on ambiguity, incorrect admission, state outage or inability to
   enforce freshness: stop new promotions; preserve evidence; restore native
   reviewer lists, prevent-self-review, no-admin-bypass and branch/tag policy
   on **both** environments before disabling the App rule. Wait for trusted
   operator verification before resuming. No temporary ungated period.
