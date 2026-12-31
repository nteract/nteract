// -*- mode: Bluespec; -*-
// =============================================================================
// Authsu First-Run Bootstrap Tests & Counter-Cases (POST /api/first-run)
// =============================================================================
//
// Run all tests:
//   quint test apps/authsu/quint/first_run_test.qnt --main firstRunTest
//
// Covers:
//   1. Multi-step promotion lifecycle (read -> promote -> repeat -> redeem -> 409)
//   2. Latching closed across secret rotation, invitation sweeps, and extra invites
//   3. Concurrent POST /api/first-run races (201 vs Skipped -> re-read -> 200)
//   4. Interleaved writes between read/promote and between Skipped/re-read
//      (blocked 409, accepted 409, wiped-empty 503)
//   5. Store faults on read (#1), promote (#2), and re-read (#3), with redacted
//      500 internal error code
//   6. Non-POST method refusal (GET, PUT, DELETE, HEAD, PATCH, OPTIONS -> 405 Allow: POST)
// =============================================================================

module firstRunTest {
  import first_run.* from "./first_run"

  // ===========================================================================
  // 1. HAPPY PATHS & ONE-SHOT PROMOTION LATCH
  // ===========================================================================

  run promoteOnceAndCompleteLifecycleTest =
    init
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespMisconfigured,
        not(lastDbMutated),
        promotionCount == 0,
        requests.get("r1") == PhaseIdle,
      })
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespNone,
        not(lastDbMutated),
        requests.get("r1") == PhaseAwaitPromote(SecretValidToken("tok_a")),
      })
      .then(finishFirstRunPromote("r1"))
      .expect(and {
        lastResponse == RespCreated,
        lastDbMutated,
        promotionCount == 1,
        createdCount == 1,
        db.firstRunInvitation == Some({ token: "tok_a", role: RoleAdmin, numInvites: 1, uses: 0 }),
        requests.get("r1") == PhaseIdle,
        promotesAtMostOnce,
        promotedInvitationIsSingleUseAdmin,
      })
      // Repeated POST is idempotent: 200 OK, no promote phase, no write
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespOk,
        not(lastDbMutated),
        promotionCount == 1,
      })
      // Ordinary registration redeems the promoted invitation
      .then(redeemPromotedFirstRunInvitation)
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespConflict(ConflictAccepted),
        not(lastDbMutated),
        promotionCount == 1,
        consumedReturnsConflict,
        envSecretInertOnceClosed,
      })

  run secretRotationAfterPromotionIsInertTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(finishFirstRunPromote("r1"))
      .expect(lastResponse == RespCreated)
      // Rotate secret to tok_b -> 200 OK, keeps tok_a, no write
      .then(setSecretConfig(SecretValidToken("tok_b")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespOk,
        not(lastDbMutated),
        promotionCount == 1,
        db.firstRunInvitation == Some({ token: "tok_a", role: RoleAdmin, numInvites: 1, uses: 0 }),
      })
      // Corrupt or clear secret -> still 200 OK, still tok_a
      .then(setSecretConfig(SecretMalformed))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(lastResponse == RespOk and not(lastDbMutated))
      .then(setSecretConfig(SecretUnset))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespOk,
        not(lastDbMutated),
        promotionCount == 1,
        envSecretInertOnceClosed,
      })

  run firstRunInvitationWinsOverOtherInvitationTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(finishFirstRunPromote("r1"))
      .then(seedOtherInvitation)
      .expect(db.hasFirstRunInvitation and db.hasOtherInvitation and db.hasInvitations)
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespOk,
        not(lastDbMutated),
        promotionCount == 1,
      })

  run consumedStaysClosedAcrossSweepsAndSecretRotationTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(finishFirstRunPromote("r1"))
      .then(redeemPromotedFirstRunInvitation)
      .then(sweepInvitationsAfterSetup)
      .then(setSecretConfig(SecretValidToken("tok_b")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespConflict(ConflictAccepted),
        not(lastDbMutated),
        not(db.hasInvitations),
        promotionCount == 1,
        consumedReturnsConflict,
        envSecretInertOnceClosed,
      })

  run wipeRecoversFromBlockedStateTest =
    init
      .then(seedOtherInvitation)
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(lastResponse == RespConflict(ConflictBlocked) and not(lastDbMutated))
      .then(wipeDatabase)
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(finishFirstRunPromote("r1"))
      .expect(and {
        lastResponse == RespCreated,
        lastDbMutated,
        promotionCount == 1,
      })


  // ===========================================================================
  // 2. CONCURRENCY & INTERLEAVING TESTS
  // ===========================================================================

  // Two callers both observe an empty DB before either promotes.
  // r1 promotes tok_a (201); r2 gets Skipped -> re-reads -> 200 OK, leaving tok_a intact.
  run concurrentPromotionRaceTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(startFirstRun("r2"))
      .then(finishFirstRunRead("r1"))
      .then(setSecretConfig(SecretValidToken("tok_b")))
      .then(finishFirstRunRead("r2"))
      .expect(and {
        requests.get("r1") == PhaseAwaitPromote(SecretValidToken("tok_a")),
        requests.get("r2") == PhaseAwaitPromote(SecretValidToken("tok_b")),
      })
      .then(finishFirstRunPromote("r1"))
      .expect(and {
        lastResponse == RespCreated,
        lastDbMutated,
        promotionCount == 1,
        createdCount == 1,
      })
      .then(finishFirstRunPromote("r2"))
      .expect(and {
        lastResponse == RespNone,
        not(lastDbMutated),
        requests.get("r2") == PhaseAwaitReRead,
        db.firstRunInvitation == Some({ token: "tok_a", role: RoleAdmin, numInvites: 1, uses: 0 }),
        promoteGuardRespectsNonEmptyDb,
      })
      .then(finishFirstRunReRead("r2"))
      .expect(and {
        lastResponse == RespOk,
        not(lastDbMutated),
        promotionCount == 1,
        createdCount == 1,
        requests.get("r2") == PhaseIdle,
      })

  // r1 reads empty, another invitation lands before promote -> Skipped -> re-read -> 409 blocked.
  run interleavedSeedBeforePromoteReturnsBlockedTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(seedOtherInvitation)
      .then(finishFirstRunPromote("r1"))
      .expect(requests.get("r1") == PhaseAwaitReRead and not(lastDbMutated))
      .then(finishFirstRunReRead("r1"))
      .expect(and {
        lastResponse == RespConflict(ConflictBlocked),
        not(lastDbMutated),
        promotionCount == 0,
        blockedReturnsConflict,
      })

  // r1 gets Skipped because another invitation existed, then DB is wiped before
  // r1's follow-up re-read -> empty DB on re-read returns 503 first_run_check_failed.
  run skippedThenWipedBeforeReReadReturns503Test =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(seedOtherInvitation)
      .then(finishFirstRunPromote("r1"))
      .expect(requests.get("r1") == PhaseAwaitReRead)
      .then(wipeDatabase)
      .then(finishFirstRunReRead("r1"))
      .expect(and {
        lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed }),
        not(lastDbMutated),
        promotionCount == 0,
        emptyDbReadAndReReadSafe,
      })

  // r1 reads empty, r2 promotes and redeems before r1's re-read -> 409 invitation_accepted.
  run skippedThenRedeemedBeforeReReadReturnsAcceptedTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(startFirstRun("r2"))
      .then(finishFirstRunRead("r2"))
      .then(finishFirstRunPromote("r2"))
      .then(finishFirstRunPromote("r1"))
      .expect(requests.get("r1") == PhaseAwaitReRead)
      .then(redeemPromotedFirstRunInvitation)
      .then(finishFirstRunReRead("r1"))
      .expect(and {
        lastResponse == RespConflict(ConflictAccepted),
        not(lastDbMutated),
        promotionCount == 1,
        consumedReturnsConflict,
      })


  // ===========================================================================
  // 3. COUNTER-CASES — MALFORMED SECRET, FAULTS ON EVERY BATCH, METHODS
  // ===========================================================================

  run malformedSecretCounterCaseTest =
    init
      .then(setSecretConfig(SecretMalformed))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespMisconfigured,
        not(lastDbMutated),
        not(db.hasInvitations),
        promotionCount == 0,
        emptyDbReadAndReReadSafe,
      })

  run blockedDbNeverPromotesCounterCaseTest =
    init
      .then(seedOtherInvitation)
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .expect(and {
        lastResponse == RespConflict(ConflictBlocked),
        not(lastDbMutated),
        not(db.hasFirstRunInvitation),
        promotionCount == 0,
        blockedReturnsConflict,
        envSecretInertOnceClosed,
      })

  // Store faults on batch #1 (read), batch #2 (promote), and batch #3 (re-read)
  // never mutate D1 and map defective errors to redacted 500 "internal".
  run storeFaultsAcrossAllBatchesCounterCaseTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      // Batch #1 (read) unavailable -> 503
      .then(startFirstRun("r1"))
      .then(failFirstRunStep("r1", FaultUnavailable))
      .expect(and {
        lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed }),
        not(lastDbMutated),
        requests.get("r1") == PhaseIdle,
        faultsAndMethodsSafe,
      })
      // Batch #2 (promote) defective -> 500 redacted "internal"
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(failFirstRunStep("r1", FaultDefective))
      .expect(and {
        lastResponse == RespStoreError({ status: Http500, code: ErrInternalRedacted }),
        not(lastDbMutated),
        promotionCount == 0,
        requests.get("r1") == PhaseIdle,
        faultsAndMethodsSafe,
      })
      // Batch #3 (re-read) unavailable -> 503
      .then(startFirstRun("r1"))
      .then(finishFirstRunRead("r1"))
      .then(seedOtherInvitation)
      .then(finishFirstRunPromote("r1"))
      .expect(requests.get("r1") == PhaseAwaitReRead)
      .then(failFirstRunStep("r1", FaultUnavailable))
      .expect(and {
        lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed }),
        not(lastDbMutated),
        requests.get("r1") == PhaseIdle,
        faultsAndMethodsSafe,
      })

  run nonPostMethodsRefusedCounterCaseTest =
    init
      .then(setSecretConfig(SecretValidToken("tok_a")))
      .then(nonPostMethodRefused(MethodGet))
      .expect(lastResponse == RespMethodNotAllowed("POST") and not(lastDbMutated))
      .then(nonPostMethodRefused(MethodPut))
      .expect(lastResponse == RespMethodNotAllowed("POST") and not(lastDbMutated))
      .then(nonPostMethodRefused(MethodDelete))
      .expect(lastResponse == RespMethodNotAllowed("POST") and not(lastDbMutated))
      .then(nonPostMethodRefused(MethodHead))
      .expect(lastResponse == RespMethodNotAllowed("POST") and not(lastDbMutated))
      .then(nonPostMethodRefused(MethodPatch))
      .expect(lastResponse == RespMethodNotAllowed("POST") and not(lastDbMutated))
      // Non-preflight OPTIONS (no Access-Control-Request-Method) routes to 405;
      // CORS preflight OPTIONS is handled outermost before routing.
      .then(nonPostMethodRefused(MethodOptions))
      .expect(and {
        lastResponse == RespMethodNotAllowed("POST"),
        not(lastDbMutated),
        promotionCount == 0,
      })
      .then(nonPostMethodRefused(MethodPost).fail())
}
