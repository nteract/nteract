// -*- mode: Bluespec; -*-
// =============================================================================
// Authsu First-Run Bootstrap Specification (POST /api/first-run)
// =============================================================================
//
// Models the real multi-step async flow of `crates/app/src/firstrun/mod.rs`:
//
//   1. startFirstRun(rid)
//        Request enters `handle_post`, awaits `store.first_run_state()` (#1).
//   2. finishFirstRunRead(rid)
//        Evaluates `decide_first_run(state, has_valid_secret)`:
//          - empty DB + valid secret -> captures secret, enters PhaseAwaitPromote
//          - otherwise -> responds immediately (200 / 409 / 500), no write
//   3. finishFirstRunPromote(rid)
//        Executes the atomic `promote_first_run_invitation` batch (#2), guarded
//        by `WHERE NOT EXISTS (users) AND NOT EXISTS (invitations)`:
//          - empty DB -> inserts single-use first_run invite, responds 201
//          - non-empty DB -> Skipped (no write), enters PhaseAwaitReRead
//   4. finishFirstRunReRead(rid)
//        Executes follow-up `store.first_run_state()` (#3) and evaluates
//        `response_for_non_promote(decide_first_run(latest, true))`:
//          - users exist -> 409 invitation_accepted
//          - first_run invite exists -> 200 invitation_pending
//          - other invite exists -> 409 first_run_blocked
//          - empty DB again (e.g. wiped after Skipped) -> 503 first_run_check_failed
//   5. failFirstRunStep(rid, fault)
//        Any in-flight batch (#1, #2, or #3) fails transiently (503
//        first_run_check_failed) or with a defect (500 redacted "internal").
//
// Two concurrent request slots (`r1`, `r2`) allow arbitrary interleavings
// between reads, atomic promotes, re-reads, faults, secret rotation, seeding,
// redemption, sweeps, and database wipes.
//
// Reading order (human-first):
//   1. State & Primary Invariants — latch, concurrency safety, HTTP contract
//   2. Externally Visible Contract — request phase transitions & faults
//   3. Pure Helpers — promotion & classification rules
//   4. Reachability Observations
//   5. Completeness — domain types, lifecycle environment, init, step
// =============================================================================

module first_run {

  // ===========================================================================
  // 1. THE STORY — STATE & PRIMARY INVARIANTS
  // ===========================================================================
  //
  // Primary guarantee: between database wipes, at most one promotion executes
  // and at most one caller receives 201 Created — even when two callers both
  // observe an empty DB before either reaches `promote_first_run_invitation`.
  // Once any user or invitation exists, FIRST_RUN_SECRET is inert for new
  // reads and in-flight promotes are blocked by the atomic SQL guard.
  //
  // Never returns FIRST_RUN_SECRET in any response (enforced structurally by
  // FirstRunResponse and dynamically by the harness leak check).

  pure val REQ_IDS: Set[ReqId] = Set("r1", "r2")

  pure val ALL_SECRETS: Set[SecretConfig] = Set(
    SecretUnset,
    SecretMalformed,
    SecretValidToken("tok_a"),
    SecretValidToken("tok_b")
  )

  // --- State variables ---
  var db: FirstRunDB
  var secretConfig: SecretConfig
  // Per-request async lifecycle matching the three D1 batch boundaries.
  var requests: ReqId -> RequestPhase
  // Externally visible outcome of the most recent step.
  var lastAction: LastAction
  var lastResponse: FirstRunResponse
  var lastDbMutated: bool
  // Counters since init / last database wipe (prove at-most-once under races).
  var promotionCount: int
  var createdCount: int

  // ---------------------------------------------------------------------------
  // Primary Invariant 1: At-most-once promotion & 201 Created under concurrency
  // ---------------------------------------------------------------------------
  invariant promotesAtMostOnce = and {
    promotionCount >= 0,
    promotionCount <= 1,
    createdCount == promotionCount,
    promotionCount == 1 implies (db.hasUsers or db.hasFirstRunInvitation),
    match lastResponse {
      | RespCreated => lastDbMutated and db.hasFirstRunInvitation
      | RespNone    => true
      | _           => not(lastDbMutated)
    },
  }

  // ---------------------------------------------------------------------------
  // Primary Invariant 2: FIRST_RUN_SECRET is inert once any invite or user exists
  //   Observational non-interference for any new read once closed.
  // ---------------------------------------------------------------------------
  invariant envSecretInertOnceClosed =
    (db.hasUsers or db.hasInvitations) implies and {
      ALL_SECRETS.forall(s => not(shouldPromote(db, s))),
      ALL_SECRETS.forall(s1 =>
        ALL_SECRETS.forall(s2 =>
          classifyNonPromote(db, s1) == classifyNonPromote(db, s2)
        )
      ),
    }

  // ---------------------------------------------------------------------------
  // Primary Invariant 3: Promoted invitation is strictly a single-use admin invite
  // ---------------------------------------------------------------------------
  invariant promotedInvitationIsSingleUseAdmin =
    match db.firstRunInvitation {
      | None      => not(db.hasFirstRunInvitation)
      | Some(inv) => and {
          db.hasFirstRunInvitation,
          db.hasInvitations,
          inv.numInvites == 1,
          inv.uses >= 0,
          inv.uses <= 1,
          inv.role == RoleAdmin,
        }
    }

  // ---------------------------------------------------------------------------
  // Primary Invariant 4: Completed read / re-read on consumed DB returns 409
  // ---------------------------------------------------------------------------
  invariant consumedReturnsConflict =
    (isCompletedReadAction(lastAction) and db.hasUsers) implies and {
      lastResponse == RespConflict(ConflictAccepted),
      not(lastDbMutated),
    }

  // ---------------------------------------------------------------------------
  // Primary Invariant 5: Completed read / re-read on blocked DB returns 409
  // ---------------------------------------------------------------------------
  invariant blockedReturnsConflict =
    (isCompletedReadAction(lastAction)
      and not(db.hasUsers)
      and not(db.hasFirstRunInvitation)
      and db.hasInvitations)
      implies (lastResponse == RespConflict(ConflictBlocked) and not(lastDbMutated))

  // ---------------------------------------------------------------------------
  // Primary Invariant 6: Empty DB outcomes match read vs. re-read semantics
  //   - On initial read: invalid/unset secret -> 500 missing_secret (no write);
  //     valid secret -> parks in PhaseAwaitPromote (no write, RespNone).
  //   - On follow-up re-read after Skipped: empty DB -> 503 first_run_check_failed.
  // ---------------------------------------------------------------------------
  invariant emptyDbReadAndReReadSafe =
    if (not(db.hasUsers) and not(db.hasInvitations))
      match lastAction {
        | ActFinishRead(rid) =>
            match requests.get(rid) {
              | PhaseAwaitPromote(captured) =>
                  lastResponse == RespNone
                    and not(lastDbMutated)
                    and isValidSecret(captured)
              | PhaseIdle =>
                  lastResponse == RespMisconfigured
                    and not(lastDbMutated)
                    and not(isValidSecret(secretConfig))
              | _ => false
            }
        | ActFinishReRead(rid) =>
            requests.get(rid) == PhaseIdle
              and lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed })
              and not(lastDbMutated)
        | _ => true
      }
    else
      true

  // ---------------------------------------------------------------------------
  // Primary Invariant 7: Promote never mutates a non-empty DB
  //   If promote ran against a closed DB, it must park in PhaseAwaitReRead
  //   without writing or returning 201.
  // ---------------------------------------------------------------------------
  invariant promoteGuardRespectsNonEmptyDb =
    match lastAction {
      | ActFinishPromote(rid) =>
          if (lastResponse == RespCreated)
            lastDbMutated and db.hasFirstRunInvitation and requests.get(rid) == PhaseIdle
          else
            not(lastDbMutated)
              and lastResponse == RespNone
              and requests.get(rid) == PhaseAwaitReRead
              and (db.hasUsers or db.hasInvitations)
      | _ => true
    }

  // ---------------------------------------------------------------------------
  // Primary Invariant 8: Store errors and wrong methods never write or fake 2xx
  //   Wire contract for internal defects is redacted to code "internal".
  // ---------------------------------------------------------------------------
  invariant faultsAndMethodsSafe =
    match lastResponse {
      | RespStoreError(err) => and {
          not(lastDbMutated),
          (err.status == Http503 and err.code == ErrCheckFailed)
            or (err.status == Http500 and err.code == ErrInternalRedacted),
        }
      | RespMethodNotAllowed(allow) =>
          allow == "POST" and not(lastDbMutated)
      | _ => true
    }

  // ---------------------------------------------------------------------------
  // Primary Invariant 9: Database snapshot consistency
  // ---------------------------------------------------------------------------
  invariant snapshotConsistency =
    db.hasInvitations == (db.hasOtherInvitation or db.hasFirstRunInvitation)


  // ===========================================================================
  // 2. EXTERNALLY VISIBLE CONTRACT — MULTI-STEP POST /api/first-run
  // ===========================================================================

  // Start a POST /api/first-run request; pauses at first_run_state() batch #1.
  action startFirstRun(rid: ReqId): bool = all {
    requests.get(rid) == PhaseIdle,
    db' = db,
    secretConfig' = secretConfig,
    requests' = requests.put(rid, PhaseAwaitRead),
    lastAction' = ActStart(rid),
    lastResponse' = RespNone,
    lastDbMutated' = false,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }

  // Complete first_run_state() batch #1 (and lazy secret read when DB is empty).
  action finishFirstRunRead(rid: ReqId): bool = all {
    requests.get(rid) == PhaseAwaitRead,
    val promote = shouldPromote(db, secretConfig)
    val nextPhase = if (promote) PhaseAwaitPromote(secretConfig) else PhaseIdle
    val resp = if (promote) RespNone else classifyNonPromote(db, secretConfig)
    all {
      db' = db,
      secretConfig' = secretConfig,
      requests' = requests.put(rid, nextPhase),
      lastAction' = ActFinishRead(rid),
      lastResponse' = resp,
      lastDbMutated' = false,
      promotionCount' = promotionCount,
      createdCount' = createdCount,
    },
  }

  // Complete atomic promote_first_run_invitation batch #2.
  // If DB is still empty, promotes the captured secret and returns 201.
  // Otherwise SQL WHERE NOT EXISTS skips the insert and enters PhaseAwaitReRead.
  action finishFirstRunPromote(rid: ReqId): bool = {
    val phase = requests.get(rid)
    val captured = capturedPromoteSecret(phase)
    val canInsert = not(db.hasUsers) and not(db.hasInvitations)
    val nextDb = if (canInsert) applyPromote(db, captured) else db
    val nextPhase = if (canInsert) PhaseIdle else PhaseAwaitReRead
    val resp = if (canInsert) RespCreated else RespNone
    all {
      isAwaitPromote(phase),
      db' = nextDb,
      secretConfig' = secretConfig,
      requests' = requests.put(rid, nextPhase),
      lastAction' = ActFinishPromote(rid),
      lastResponse' = resp,
      lastDbMutated' = canInsert,
      promotionCount' = if (canInsert) promotionCount + 1 else promotionCount,
      createdCount' = if (canInsert) createdCount + 1 else createdCount,
    }
  }

  // Complete follow-up first_run_state() batch #3 after PromoteFirstRunOutcome::Skipped.
  action finishFirstRunReRead(rid: ReqId): bool = all {
    requests.get(rid) == PhaseAwaitReRead,
    val resp = classifyAfterSkipped(db)
    all {
      db' = db,
      secretConfig' = secretConfig,
      requests' = requests.put(rid, PhaseIdle),
      lastAction' = ActFinishReRead(rid),
      lastResponse' = resp,
      lastDbMutated' = false,
      promotionCount' = promotionCount,
      createdCount' = createdCount,
    },
  }

  // Fail any in-flight batch (#1 read, #2 promote, or #3 re-read).
  action failFirstRunStep(rid: ReqId, fault: StoreFault): bool = all {
    requests.get(rid) != PhaseIdle,
    val err: StoreErrorPayload = match fault {
      | FaultUnavailable => { status: Http503, code: ErrCheckFailed }
      | FaultDefective   => { status: Http500, code: ErrInternalRedacted }
    }
    all {
      db' = db,
      secretConfig' = secretConfig,
      requests' = requests.put(rid, PhaseIdle),
      lastAction' = ActFailStep(rid),
      lastResponse' = RespStoreError(err),
      lastDbMutated' = false,
      promotionCount' = promotionCount,
      createdCount' = createdCount,
    },
  }

  // Non-POST /api/first-run -> 405 Method Not Allowed (Allow: POST)
  action nonPostMethodRefused(method: HttpMethod): bool = all {
    method != MethodPost,
    db' = db,
    secretConfig' = secretConfig,
    requests' = requests,
    lastAction' = ActNonPost,
    lastResponse' = RespMethodNotAllowed("POST"),
    lastDbMutated' = false,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }


  // ===========================================================================
  // 3. PURE HELPERS — PROMOTION & CLASSIFICATION RULES
  // ===========================================================================

  pure def isValidSecret(s: SecretConfig): bool =
    match s {
      | SecretValidToken(_) => true
      | _                   => false
    }

  pure def shouldPromote(state: FirstRunDB, secret: SecretConfig): bool = and {
    not(state.hasUsers),
    not(state.hasInvitations),
    isValidSecret(secret),
  }

  pure def applyPromote(state: FirstRunDB, secret: SecretConfig): FirstRunDB =
    match secret {
      | SecretValidToken(tok) => {
          hasUsers: false,
          hasInvitations: true,
          hasOtherInvitation: state.hasOtherInvitation,
          hasFirstRunInvitation: true,
          firstRunInvitation: Some({
            token: tok,
            role: RoleAdmin,
            numInvites: 1,
            uses: 0,
          }),
        }
      | _ => state
    }

  pure def classifyNonPromote(
    state: FirstRunDB,
    secret: SecretConfig
  ): FirstRunResponse =
    if (state.hasUsers)
      RespConflict(ConflictAccepted)
    else if (state.hasFirstRunInvitation)
      RespOk
    else if (state.hasInvitations)
      RespConflict(ConflictBlocked)
    else if (isValidSecret(secret))
      RespNone
    else
      RespMisconfigured

  // Mirrors `response_for_non_promote(decide_first_run(latest, true))`.
  pure def classifyAfterSkipped(state: FirstRunDB): FirstRunResponse =
    if (state.hasUsers)
      RespConflict(ConflictAccepted)
    else if (state.hasFirstRunInvitation)
      RespOk
    else if (state.hasInvitations)
      RespConflict(ConflictBlocked)
    else
      RespStoreError({ status: Http503, code: ErrCheckFailed })

  pure def isAwaitPromote(phase: RequestPhase): bool =
    match phase {
      | PhaseAwaitPromote(_) => true
      | _                    => false
    }

  pure def capturedPromoteSecret(phase: RequestPhase): SecretConfig =
    match phase {
      | PhaseAwaitPromote(s) => s
      | _                    => SecretUnset
    }

  pure def isCompletedReadAction(act: LastAction): bool =
    match act {
      | ActFinishRead(_)   => true
      | ActFinishReRead(_) => true
      | _                  => false
    }


  // ===========================================================================
  // 4. REACHABILITY OBSERVATIONS
  // ===========================================================================

  observation obsMisconfigured500 =
    lastResponse == RespMisconfigured
  observation obsPromoted201 =
    lastResponse == RespCreated and lastDbMutated
  observation obsAlreadyPending200 =
    lastResponse == RespOk and not(lastDbMutated)
  observation obsConsumed409 =
    lastResponse == RespConflict(ConflictAccepted)
  observation obsBlocked409 =
    lastResponse == RespConflict(ConflictBlocked)
  observation obsSkippedToReRead =
    match lastAction {
      | ActFinishPromote(_) => lastResponse == RespNone and not(lastDbMutated)
      | _                   => false
    }
  observation obsSkippedEmpty503 =
    match lastAction {
      | ActFinishReRead(_) =>
          lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed })
      | _ => false
    }
  observation obsSkippedOk200 =
    match lastAction {
      | ActFinishReRead(_) => lastResponse == RespOk
      | _                  => false
    }
  observation obsSkippedAccepted409 =
    match lastAction {
      | ActFinishReRead(_) => lastResponse == RespConflict(ConflictAccepted)
      | _                  => false
    }
  observation obsSkippedBlocked409 =
    match lastAction {
      | ActFinishReRead(_) => lastResponse == RespConflict(ConflictBlocked)
      | _                  => false
    }
  observation obsReadBothInvites =
    match lastAction {
      | ActFinishRead(_) =>
          not(db.hasUsers) and db.hasFirstRunInvitation and db.hasOtherInvitation
      | _ => false
    }
  observation obsBothInvitationsExist =
    not(db.hasUsers) and db.hasFirstRunInvitation and db.hasOtherInvitation
  observation obsConcurrentPromoteWaiters =
    and {
      match requests.get("r1") { | PhaseAwaitPromote(_) => true | _ => false },
      match requests.get("r2") { | PhaseAwaitPromote(_) => true | _ => false },
    }
  observation obsStoreUnavailable503 =
    lastResponse == RespStoreError({ status: Http503, code: ErrCheckFailed })
  observation obsStoreDefective500 =
    lastResponse == RespStoreError({ status: Http500, code: ErrInternalRedacted })


  // ===========================================================================
  // 5. COMPLETENESS — TYPES, LIFECYCLE ENVIRONMENT, INIT & STEP
  // ===========================================================================

  type Option[a] = Some(a) | None
  type ReqId = str
  type Token = str
  type Role = RoleAdmin | RoleMember

  type RequestPhase =
    | PhaseIdle
    | PhaseAwaitRead
    | PhaseAwaitPromote(SecretConfig)
    | PhaseAwaitReRead

  type LastAction =
    | ActNone
    | ActStart(ReqId)
    | ActFinishRead(ReqId)
    | ActFinishPromote(ReqId)
    | ActFinishReRead(ReqId)
    | ActFailStep(ReqId)
    | ActNonPost
    | ActEnv

  type ConflictReason =
    | ConflictAccepted
    | ConflictBlocked

  type SecretConfig =
    | SecretUnset
    | SecretMalformed
    | SecretValidToken(Token)

  type HttpMethod =
    | MethodGet
    | MethodPost
    | MethodPut
    | MethodDelete
    | MethodHead
    | MethodPatch
    | MethodOptions

  type StoreFault =
    | FaultUnavailable
    | FaultDefective

  type StoreErrorStatus = Http500 | Http503

  type StoreErrorCode =
    | ErrCheckFailed
    | ErrInternalRedacted

  type StoreErrorPayload = {
    status: StoreErrorStatus,
    code: StoreErrorCode,
  }

  // Note: none of these variants can carry the secret string itself.
  type FirstRunResponse =
    | RespNone
    | RespCreated                     // 201 Created: promoted secret into invitation
    | RespOk                          // 200 OK: pending first-run invitation already exists
    | RespMisconfigured               // 500 Internal: FIRST_RUN_SECRET missing or malformed
    | RespConflict(ConflictReason)    // 409 Conflict: already consumed or blocked
    | RespMethodNotAllowed(str)       // 405 Method Not Allowed (Allow: POST)
    | RespStoreError(StoreErrorPayload)

  type PromotedInvitation = {
    token: Token,
    role: Role,
    numInvites: int,
    uses: int,
  }

  type FirstRunDB = {
    hasUsers: bool,
    hasInvitations: bool,
    hasOtherInvitation: bool,
    hasFirstRunInvitation: bool,
    firstRunInvitation: Option[PromotedInvitation],
  }

  // --- Environment transitions (rollout, registration, DB states, wipe) ---

  // Operator sets, rotates, corrupts, or clears FIRST_RUN_SECRET.
  action setSecretConfig(nextSecret: SecretConfig): bool = all {
    nextSecret != secretConfig,
    db' = db,
    secretConfig' = nextSecret,
    requests' = requests,
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }

  // The promoted first-run invitation is redeemed via ordinary registration/finish.
  action redeemPromotedFirstRunInvitation: bool = all {
    not(db.hasUsers),
    match db.firstRunInvitation {
      | Some(inv) => inv.uses == 0
      | None      => false
    },
    val redeemed = match db.firstRunInvitation {
      | Some(inv) => Some({ ...inv, uses: 1 })
      | None      => None
    }
    all {
      db' = {
        ...db,
        hasUsers: true,
        firstRunInvitation: redeemed,
      },
      secretConfig' = secretConfig,
      requests' = requests,
      lastAction' = ActEnv,
      lastResponse' = RespNone,
      lastDbMutated' = true,
      promotionCount' = promotionCount,
      createdCount' = createdCount,
    },
  }

  // A non-first-run invitation exists in the DB (alone -> 409 blocked; with a
  // promoted first_run invite -> 200 already pending).
  action seedOtherInvitation: bool = all {
    not(db.hasOtherInvitation),
    db' = {
      ...db,
      hasInvitations: true,
      hasOtherInvitation: true,
    },
    secretConfig' = secretConfig,
    requests' = requests,
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }

  // A user registers via an existing non-first-run invitation.
  action registerUserFromOtherInvitation: bool = all {
    not(db.hasUsers),
    db.hasOtherInvitation,
    db' = {
      ...db,
      hasUsers: true,
    },
    secretConfig' = secretConfig,
    requests' = requests,
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }

  // Expired invitations swept after users exist (users only, no invitations).
  action sweepInvitationsAfterSetup: bool = all {
    db.hasUsers,
    db.hasInvitations,
    db' = {
      hasUsers: true,
      hasInvitations: false,
      hasOtherInvitation: false,
      hasFirstRunInvitation: false,
      firstRunInvitation: None,
    },
    secretConfig' = secretConfig,
    requests' = requests,
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
    promotionCount' = promotionCount,
    createdCount' = createdCount,
  }

  // Operator wipes the database to recover from a blocked or lost-secret state.
  action wipeDatabase: bool = all {
    db.hasUsers or db.hasInvitations,
    db' = {
      hasUsers: false,
      hasInvitations: false,
      hasOtherInvitation: false,
      hasFirstRunInvitation: false,
      firstRunInvitation: None,
    },
    secretConfig' = secretConfig,
    requests' = requests,
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
    promotionCount' = 0,
    createdCount' = 0,
  }

  // --- Initialization (freshly deployed empty DB, no secret yet) ---
  action init: bool = all {
    db' = {
      hasUsers: false,
      hasInvitations: false,
      hasOtherInvitation: false,
      hasFirstRunInvitation: false,
      firstRunInvitation: None,
    },
    secretConfig' = SecretUnset,
    requests' = REQ_IDS.mapBy(_ => PhaseIdle),
    lastAction' = ActNone,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    promotionCount' = 0,
    createdCount' = 0,
  }

  // --- Nondeterministic step ---
  action step: bool = any {
    {
      nondet rid = REQ_IDS.oneOf()
      startFirstRun(rid)
    },
    {
      nondet rid = REQ_IDS.oneOf()
      finishFirstRunRead(rid)
    },
    {
      nondet rid = REQ_IDS.oneOf()
      finishFirstRunPromote(rid)
    },
    {
      nondet rid = REQ_IDS.oneOf()
      finishFirstRunReRead(rid)
    },
    {
      nondet rid = REQ_IDS.oneOf()
      nondet fault = Set(FaultUnavailable, FaultDefective).oneOf()
      failFirstRunStep(rid, fault)
    },
    {
      nondet nextSec = ALL_SECRETS.oneOf()
      setSecretConfig(nextSec)
    },
    redeemPromotedFirstRunInvitation,
    seedOtherInvitation,
    registerUserFromOtherInvitation,
    sweepInvitationsAfterSetup,
    wipeDatabase,
  }
}
