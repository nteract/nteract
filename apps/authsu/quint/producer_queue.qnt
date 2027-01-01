// -*- mode: Bluespec; -*-
// =============================================================================
// Authsu Producer Queue / Outbox Specification (profile_pending + syncout)
// =============================================================================
//
// Models the Go oracle design in ~/code/authsu that will be ported to Rust:
//   - migrations/0015_profile_changes.sql, 0016_sandbox_profile_changes.sql,
//     0018_schema_overhaul.sql:
//       profile_pending (marker INTEGER PRIMARY KEY AUTOINCREMENT,
//                        subject_kind, subject_id, UNIQUE(subject_kind, subject_id))
//       Triggers INSERT OR REPLACE on user/agent/org changes so every change
//       replaces the subject's marker with a strictly larger, never-reused seq.
//   - internal/syncout/syncout.go & internal/syncout/notify.go:
//       * Direct path (`Notify` -> `waitUntil` -> `Dispatcher.Send`):
//         Get(kind, id) -> validate marker -> resolve issuer/audience ->
//         load signer (lazy) -> sign Message (no seq, no state) ->
//         Queue.Send(body) -> conditional Clear(kind, id, seq).
//       * Retry / cascade path (`Dispatcher.Drain`, called by scheduled cron
//         `*/10 * * * *`, `NotifyDrain`, or after direct Send in `NotifyAndDrain`):
//         Pending(afterSeq = 0, limit = Batch) ordered by lowest marker ->
//         loop until exhausted or ioFailures >= MaxIOFailures.
//         - ErrMarker (invalid row) stays pending, is never sent, and does NOT
//           increment ioFailures.
//         - Sent or Superseded resets ioFailures = 0 (queue accepted a message).
//         - Queue/DB/signer/clear failures increment ioFailures and leave the
//           marker pending for a later pass.
//
// Primary guarantee (liveness + safety):
//   - Every valid notification written to `profile_pending` eventually reaches
//     the producer queue — either directly via `waitUntil` `Send`, or via retry
//     `Drain` (including when `waitUntil` is dropped, `Get`/`Sign`/`Queue.Send`
//     fails, `Clear` fails, or a concurrent write supersedes the marker).
//   - A stale clear for an older `seq` never deletes a newer change (ABA safe).
//   - A marker is never cleared before the queue accepts a message covering >= seq.
//   - Queue messages carry strictly the invalidation contract (typ, v, iss, aud,
//     kind, id) — never the outbox sequence number or subject state.
//
// Caveat explicitly modeled & pinned in producer_queue_test.qnt:
//   - Because `Drain` always queries `afterSeq = 0 LIMIT Batch`, >= Batch
//     invalid markers (or >= MaxIOFailures persistently failing earliest rows)
//     can head-of-line block newer valid markers (documented in docs/runbook.md).
//     Here numBad = 1 < BATCH = 2 and faults are bounded by MAX_FAULTS = 2,
//     so transient faults and a single bad row never starve valid subjects.
// =============================================================================

module producer_queue {
  type Option[a] = Some(a) | None

  type Subject = SubjUser | SubjOrg | SubjBad
  type SubjectKind = KindUser | KindOrg

  type Marker = {
    subj: Subject,
    seq: int,
  }

  // Mirrors syncout.Message: intentionally omits `seq` and any profile state.
  type QueueMessage = {
    typ: str,
    v: int,
    iss: str,
    aud: str,
    kind: SubjectKind,
    id: int,
  }

  type DirectPhase =
    | DirIdle
    | DirLoaded(Marker)
    | DirSent(Marker)

  type DrainPhase =
    | DrIdle
    | DrNext
    | DrLoaded(Marker)
    | DrSent(Marker)

  type LastAction =
    | ActNone
    | ActMutate(Subject)
    | ActInjectBad
    | ActDropDirect(Subject)
    | ActDirectStart(Subject)
    | ActDirectFailGet(Subject)
    | ActDirectBadMarker
    | ActDirectSent(Marker)
    | ActDirectFailSend(Marker)
    | ActDirectCleared(Marker)
    | ActDirectSuperseded(Marker)
    | ActDirectFailClear(Marker)
    | ActDrainStart
    | ActDrainFailPending
    | ActDrainBadMarker
    | ActDrainEndDone
    | ActDrainEndCircuitBreak
    | ActDrainSent(Marker)
    | ActDrainFailSend(Marker)
    | ActDrainCleared(Marker)
    | ActDrainClearedAfterDirectFail(Marker)
    | ActDrainClearedAfterClearFail(Marker)
    | ActDrainSuperseded(Marker)
    | ActDrainSupersededReset(Marker)
    | ActDrainFailClear(Marker)

  type DrainState = {
    phase: DrainPhase,
    snapshot: Set[Marker],
    ioFailures: int,
    signerLoaded: bool,
    signerLoadCount: int,
    skippedBadInPass: bool,
  }

  type QueueState = {
    // Outbox table (`profile_pending`): at most one marker per subject.
    outbox: Subject -> Option[int],
    // SQLite AUTOINCREMENT counter (starts at 1, strictly monotonic, never reused).
    nextSeq: int,
    // Ghost tracking for liveness & safety proofs.
    latestSeq: Subject -> int,
    deliveredSeq: Subject -> int,
    sendCount: Subject -> int,
    directSentCount: int,
    retrySentCount: int,
    // Messages accepted by the producer queue.
    messages: Set[QueueMessage],
    // Detached waitUntil direct tasks waiting to execute.
    directTasks: Set[Subject],
    // Concurrent workers.
    directPhase: DirectPhase,
    drain: DrainState,
    // Budgets ensuring eventual quiescence & recovery for liveness checking.
    changesLeft: int,
    faultsLeft: int,
    badInjected: bool,
    // Transient per-subject tracking (cleared once subject is cleared).
    directFailedSubjs: Set[Subject],
    clearFailedSubjs: Set[Subject],
    // Most recent transition outcome.
    lastAction: LastAction,
  }

  pure val VALID_SUBJECTS: Set[Subject] = Set(SubjUser, SubjOrg)
  pure val ALL_SUBJECTS: Set[Subject] = Set(SubjUser, SubjOrg, SubjBad)

  pure val MSG_TYPE: str = "authsu.change"
  pure val MSG_VERSION: int = 2
  pure val MSG_ISS: str = "https://auth.susu.dev"
  pure val MSG_AUD: str = "https://app.susu.dev"

  pure val BATCH: int = 2
  pure val MAX_IO_FAILURES: int = 2
  pure val MAX_CHANGES: int = 2
  pure val MAX_FAULTS: int = 2

  var state: QueueState

  // ---------------------------------------------------------------------------
  // Pure Helpers
  // ---------------------------------------------------------------------------

  pure def isValidSubject(subj: Subject): bool =
    subj != SubjBad

  pure def kindForSubject(subj: Subject): SubjectKind =
    match subj {
      | SubjUser => KindUser
      | SubjOrg => KindOrg
      | SubjBad => KindUser
    }

  pure def idForSubject(subj: Subject): int =
    match subj {
      | SubjUser => 1
      | SubjOrg => 2
      | SubjBad => 0
    }

  pure def messageFor(subj: Subject): QueueMessage = {
    typ: MSG_TYPE,
    v: MSG_VERSION,
    iss: MSG_ISS,
    aud: MSG_AUD,
    kind: kindForSubject(subj),
    id: idForSubject(subj),
  }

  pure def markerSeq(m: Option[int]): int =
    match m {
      | None => 0
      | Some(seq) => seq
    }

  pure def hasValidPending(s: QueueState): bool =
    VALID_SUBJECTS.exists(subj => s.outbox.get(subj) != None)

  pure def allValidDelivered(s: QueueState): bool =
    VALID_SUBJECTS.forall(subj => and {
      s.deliveredSeq.get(subj) >= s.latestSeq.get(subj),
      s.outbox.get(subj) == None,
    })

  pure def pendingMarkersOf(outbox: Subject -> Option[int]): Set[Marker] =
    ALL_SUBJECTS.fold(Set(), (acc, subj) =>
      match outbox.get(subj) {
        | None => acc
        | Some(seq) => acc.union(Set({ subj: subj, seq: seq }))
      }
    )

  pure def minSeqMarker(ms: Set[Marker]): Marker =
    ms.fold({ subj: SubjBad, seq: 999999 }, (best, m) =>
      if (m.seq < best.seq) m else best
    )

  // Models: SELECT marker, subject_kind, subject_id FROM profile_pending
  //         WHERE marker > 0 ORDER BY marker LIMIT BATCH
  pure def oldestBatch(outbox: Subject -> Option[int], limit: int): Set[Marker] = {
    val allMs = pendingMarkersOf(outbox)
    if (limit <= 0 or allMs == Set()) {
      Set()
    } else {
      val first = minSeqMarker(allMs)
      val rest = allMs.exclude(Set(first))
      if (limit == 1 or rest == Set())
        Set(first)
      else
        Set(first, minSeqMarker(rest))
    }
  }

  pure def activeDirectMarker(p: DirectPhase): Option[Marker] =
    match p {
      | DirIdle => None
      | DirLoaded(m) => Some(m)
      | DirSent(m) => Some(m)
    }

  pure def activeDrainMarker(p: DrainPhase): Option[Marker] =
    match p {
      | DrIdle => None
      | DrNext => None
      | DrLoaded(m) => Some(m)
      | DrSent(m) => Some(m)
    }

  pure def recordQueueAccept(s: QueueState, m: Marker, isDirect: bool): QueueState = {
    val prevDeliv = s.deliveredSeq.get(m.subj)
    val nextDeliv = if (m.seq > prevDeliv) m.seq else prevDeliv
    {
      ...s,
      deliveredSeq: s.deliveredSeq.set(m.subj, nextDeliv),
      sendCount: s.sendCount.set(m.subj, s.sendCount.get(m.subj) + 1),
      directSentCount: if (isDirect) s.directSentCount + 1 else s.directSentCount,
      retrySentCount: if (isDirect) s.retrySentCount else s.retrySentCount + 1,
      messages: s.messages.union(Set(messageFor(m.subj))),
    }
  }

  // Models: DELETE FROM profile_pending WHERE subject_kind = ? AND subject_id = ? AND marker = ?
  pure def tryClearMarker(outbox: Subject -> Option[int], m: Marker): { outbox: Subject -> Option[int], cleared: bool } =
    if (outbox.get(m.subj) == Some(m.seq))
      { outbox: outbox.set(m.subj, None), cleared: true }
    else
      { outbox: outbox, cleared: false }

  pure def isSameActiveMarker(dir: DirectPhase, dr: DrainPhase): bool =
    match activeDirectMarker(dir) {
      | None => false
      | Some(dm) => activeDrainMarker(dr) == Some(dm)
    }

  pure def initialDrainState: DrainState = {
    phase: DrIdle,
    snapshot: Set(),
    ioFailures: 0,
    signerLoaded: false,
    signerLoadCount: 0,
    skippedBadInPass: false,
  }

  // ---------------------------------------------------------------------------
  // Safety Invariants
  // ---------------------------------------------------------------------------

  // No marker is ever cleared unless the queue has accepted a message read at >= its seq.
  invariant noClearWithoutQueueAccept =
    VALID_SUBJECTS.forall(subj =>
      state.outbox.get(subj) == None implies state.deliveredSeq.get(subj) >= state.latestSeq.get(subj)
    )

  // Every valid marker in the outbox has a strictly positive seq below nextSeq,
  // matching latestSeq; deliveredSeq never exceeds latestSeq.
  invariant monotonicSeqAndBounds = and {
    state.nextSeq >= 1,
    state.changesLeft >= 0,
    state.changesLeft <= MAX_CHANGES,
    state.faultsLeft >= 0,
    state.faultsLeft <= MAX_FAULTS,
    state.drain.ioFailures >= 0,
    state.drain.ioFailures <= MAX_IO_FAILURES,
    state.drain.snapshot.size() <= BATCH,
    state.drain.signerLoadCount >= 0,
    state.drain.signerLoadCount <= 1,
    ALL_SUBJECTS.forall(subj =>
      match state.outbox.get(subj) {
        | None => true
        | Some(seq) => seq >= 1 and seq < state.nextSeq
      }
    ),
    VALID_SUBJECTS.forall(subj => and {
      state.latestSeq.get(subj) >= 0,
      state.latestSeq.get(subj) < state.nextSeq,
      state.deliveredSeq.get(subj) >= 0,
      state.deliveredSeq.get(subj) <= state.latestSeq.get(subj),
      state.sendCount.get(subj) >= 0,
      state.outbox.get(subj) != None implies markerSeq(state.outbox.get(subj)) == state.latestSeq.get(subj),
      state.outbox.get(subj) == None implies state.deliveredSeq.get(subj) == state.latestSeq.get(subj),
    }),
  }

  // Bad markers are never sent to the queue and never cleared from profile_pending.
  invariant badMarkerNeverSentOrCleared = and {
    state.deliveredSeq.get(SubjBad) == 0,
    state.sendCount.get(SubjBad) == 0,
    state.badInjected implies state.outbox.get(SubjBad) != None,
    not(state.badInjected) implies state.outbox.get(SubjBad) == None,
  }

  // A worker in Sent phase has already delivered the marker's seq to the queue.
  invariant sentPhaseRecordedDelivery = and {
    match state.directPhase {
      | DirSent(m) => isValidSubject(m.subj) and state.deliveredSeq.get(m.subj) >= m.seq
      | DirLoaded(m) => m.seq >= 1 and m.seq < state.nextSeq
      | DirIdle => true
    },
    match state.drain.phase {
      | DrSent(m) => isValidSubject(m.subj) and state.deliveredSeq.get(m.subj) >= m.seq
      | DrLoaded(m) => m.seq >= 1 and m.seq < state.nextSeq
      | _ => true
    },
  }

  // Messages accepted by the queue match the exact syncout v2 invalidation contract.
  invariant messageContractValid =
    state.messages.forall(msg => and {
      msg.typ == MSG_TYPE,
      msg.v == MSG_VERSION,
      msg.iss == MSG_ISS,
      msg.aud == MSG_AUD,
      msg.id == 1 or msg.id == 2,
    })

  // Total sends equal direct + retry sends.
  invariant sendCountAccounting =
    state.directSentCount + state.retrySentCount ==
      state.sendCount.get(SubjUser) + state.sendCount.get(SubjOrg)

  // Signer is never loaded unless the pass actually attempted a valid marker.
  invariant signerOnlyLoadedForValidWork =
    state.drain.signerLoadCount == 1 implies state.drain.signerLoaded

  // Circuit breaker: once ioFailures hits MAX_IO_FAILURES, Drain stops before
  // starting another marker.
  invariant drainStopsAtCircuitBreaker =
    match state.drain.phase {
      | DrLoaded(_) => state.drain.ioFailures < MAX_IO_FAILURES
      | DrSent(_) => state.drain.ioFailures < MAX_IO_FAILURES
      | _ => true
    }

  // ---------------------------------------------------------------------------
  // Temporal Liveness Properties
  // ---------------------------------------------------------------------------

  // Primary liveness (non-vacuous leads-to): under fair progress and bounded
  // faults/changes, whenever any valid notification is pending in
  // `profile_pending`, eventually every valid notification is accepted by the
  // producer queue (directly or via retry Drain) and cleared.
  //
  // Because `deliveredSeq` and `latestSeq` are monotonic and any pending
  // marker has `seq == latestSeq[subj]`, this directly implies that every
  // valid pending `(subj, seq)` satisfies `eventually(deliveredSeq[subj] >= seq)`.
  //
  // Verify with:
  //   quint verify quint/producer_queue.qnt --main producer_queue --backend veil \
  //     --temporal pendingEventuallyDelivered --no-invariant --verbosity 2
  temporal pendingEventuallyDelivered =
    step.weakFair(Set(state)) implies always(
      hasValidPending(state) implies eventually(allValidDelivered(state))
    )

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  action init: bool =
    state' = {
      outbox: ALL_SUBJECTS.mapBy(_ => None),
      nextSeq: 1,
      latestSeq: ALL_SUBJECTS.mapBy(_ => 0),
      deliveredSeq: ALL_SUBJECTS.mapBy(_ => 0),
      sendCount: ALL_SUBJECTS.mapBy(_ => 0),
      directSentCount: 0,
      retrySentCount: 0,
      messages: Set(),
      directTasks: Set(),
      directPhase: DirIdle,
      drain: initialDrainState,
      changesLeft: MAX_CHANGES,
      faultsLeft: MAX_FAULTS,
      badInjected: false,
      directFailedSubjs: Set(),
      clearFailedSubjs: Set(),
      lastAction: ActNone,
    }

  // ---------------------------------------------------------------------------
  // Environment / Commit Actions
  // ---------------------------------------------------------------------------

  // Commits a domain mutation whose SQL trigger writes a fresh marker into
  // `profile_pending` (INSERT OR REPLACE with AUTOINCREMENT) and queues a
  // detached `waitUntil` direct send task.
  action mutateSubject(subj: Subject): bool = all {
    subj.in(VALID_SUBJECTS),
    state.changesLeft > 0,
    val seq = state.nextSeq
    val nextDirect = state.directTasks.union(Set(subj))
    state' = {
      ...state,
      outbox: state.outbox.set(subj, Some(seq)),
      nextSeq: seq + 1,
      latestSeq: state.latestSeq.set(subj, seq),
      directTasks: nextDirect,
      changesLeft: state.changesLeft - 1,
      lastAction: ActMutate(subj),
    }
  }

  // Injects one corrupt row (`ErrMarker`) into `profile_pending` (at most once).
  action injectBadMarker: bool = all {
    not(state.badInjected),
    val seq = state.nextSeq
    state' = {
      ...state,
      outbox: state.outbox.set(SubjBad, Some(seq)),
      nextSeq: seq + 1,
      badInjected: true,
      lastAction: ActInjectBad,
    }
  }

  // Simulates the Workers runtime dropping a detached `waitUntil` task before
  // direct Send runs; the marker must survive in `profile_pending` for Drain.
  action dropDirectTask(subj: Subject): bool = all {
    subj.in(VALID_SUBJECTS),
    subj.in(state.directTasks),
    state.faultsLeft > 0,
    state' = {
      ...state,
      directTasks: state.directTasks.exclude(Set(subj)),
      directFailedSubjs: state.directFailedSubjs.union(Set(subj)),
      faultsLeft: state.faultsLeft - 1,
      lastAction: ActDropDirect(subj),
    }
  }

  // ---------------------------------------------------------------------------
  // Direct Path Actions (`Notify` -> `waitUntil` -> `Dispatcher.Send`)
  // ---------------------------------------------------------------------------

  action startDirectSend(subj: Subject): bool = all {
    subj.in(VALID_SUBJECTS),
    state.directPhase == DirIdle,
    subj.in(state.directTasks),
    val nextTasks = state.directTasks.exclude(Set(subj))
    val nextPhase = match state.outbox.get(subj) {
      | None => DirIdle
      | Some(seq) => DirLoaded({ subj: subj, seq: seq })
    }
    state' = {
      ...state,
      directTasks: nextTasks,
      directPhase: nextPhase,
      lastAction: ActDirectStart(subj),
    }
  }

  action failDirectGet(subj: Subject): bool = all {
    subj.in(VALID_SUBJECTS),
    state.directPhase == DirIdle,
    subj.in(state.directTasks),
    state.faultsLeft > 0,
    state' = {
      ...state,
      directTasks: state.directTasks.exclude(Set(subj)),
      directFailedSubjs: state.directFailedSubjs.union(Set(subj)),
      faultsLeft: state.faultsLeft - 1,
      lastAction: ActDirectFailGet(subj),
    }
  }

  action directSendToQueue: bool =
    match state.directPhase {
      | DirLoaded(m) =>
        if (not(isValidSubject(m.subj))) {
          state' = {
            ...state,
            directPhase: DirIdle,
            lastAction: ActDirectBadMarker,
          }
        } else {
          val afterSend = recordQueueAccept(state, m, true)
          state' = {
            ...afterSend,
            directPhase: DirSent(m),
            lastAction: ActDirectSent(m),
          }
        }
      | _ => all { false, state' = state }
    }

  action failDirectSend: bool = all {
    state.faultsLeft > 0,
    match state.directPhase {
      | DirLoaded(m) => all {
          isValidSubject(m.subj),
          state' = {
            ...state,
            directPhase: DirIdle,
            directFailedSubjs: state.directFailedSubjs.union(Set(m.subj)),
            faultsLeft: state.faultsLeft - 1,
            lastAction: ActDirectFailSend(m),
          }
        }
      | _ => all { false, state' = state }
    },
  }

  action directClear: bool =
    match state.directPhase {
      | DirSent(m) => {
          val res = tryClearMarker(state.outbox, m)
          state' = {
            ...state,
            outbox: res.outbox,
            directPhase: DirIdle,
            directFailedSubjs: if (res.cleared) state.directFailedSubjs.exclude(Set(m.subj)) else state.directFailedSubjs,
            clearFailedSubjs: if (res.cleared) state.clearFailedSubjs.exclude(Set(m.subj)) else state.clearFailedSubjs,
            lastAction: if (res.cleared) ActDirectCleared(m) else ActDirectSuperseded(m),
          }
        }
      | _ => all { false, state' = state }
    }

  action failDirectClear: bool = all {
    state.faultsLeft > 0,
    match state.directPhase {
      | DirSent(m) =>
        state' = {
          ...state,
          directPhase: DirIdle,
          directFailedSubjs: state.directFailedSubjs.union(Set(m.subj)),
          clearFailedSubjs: state.clearFailedSubjs.union(Set(m.subj)),
          faultsLeft: state.faultsLeft - 1,
          lastAction: ActDirectFailClear(m),
        }
      | _ => all { false, state' = state }
    },
  }

  // ---------------------------------------------------------------------------
  // Retry / Cascade Path Actions (`Dispatcher.Drain` via cron or cascade)
  // ---------------------------------------------------------------------------

  action startDrain: bool = all {
    state.drain.phase == DrIdle,
    hasValidPending(state),
    state' = {
      ...state,
      drain: {
        ...initialDrainState,
        phase: DrNext,
        snapshot: oldestBatch(state.outbox, BATCH),
      },
      lastAction: ActDrainStart,
    }
  }

  action failDrainPending: bool = all {
    state.drain.phase == DrIdle,
    hasValidPending(state),
    state.faultsLeft > 0,
    state' = {
      ...state,
      faultsLeft: state.faultsLeft - 1,
      lastAction: ActDrainFailPending,
    }
  }

  action drainPickNext: bool = all {
    state.drain.phase == DrNext,
    if (state.drain.ioFailures >= MAX_IO_FAILURES) {
      state' = {
        ...state,
        drain: initialDrainState,
        lastAction: ActDrainEndCircuitBreak,
      }
    } else if (state.drain.snapshot == Set()) {
      state' = {
        ...state,
        drain: initialDrainState,
        lastAction: ActDrainEndDone,
      }
    } else {
      val m = minSeqMarker(state.drain.snapshot)
      val rest = state.drain.snapshot.exclude(Set(m))
      if (not(isValidSubject(m.subj))) {
        state' = {
          ...state,
          drain: {
            ...state.drain,
            snapshot: rest,
            skippedBadInPass: true,
          },
          lastAction: ActDrainBadMarker,
        }
      } else {
        val nextPhase = DrLoaded(m)
        val nextLoads = if (state.drain.signerLoaded) state.drain.signerLoadCount else 1
        state' = {
          ...state,
          drain: {
            ...state.drain,
            phase: nextPhase,
            snapshot: rest,
            signerLoaded: true,
            signerLoadCount: nextLoads,
          },
          lastAction: ActDrainStart,
        }
      }
    },
  }

  action drainSendToQueue: bool =
    match state.drain.phase {
      | DrLoaded(m) => {
          val afterSend = recordQueueAccept(state, m, false)
          state' = {
            ...afterSend,
            drain: { ...afterSend.drain, phase: DrSent(m) },
            lastAction: ActDrainSent(m),
          }
        }
      | _ => all { false, state' = state }
    }

  action failDrainSend: bool = all {
    state.faultsLeft > 0,
    match state.drain.phase {
      | DrLoaded(m) =>
        state' = {
          ...state,
          drain: {
            ...state.drain,
            phase: DrNext,
            ioFailures: state.drain.ioFailures + 1,
          },
          faultsLeft: state.faultsLeft - 1,
          lastAction: ActDrainFailSend(m),
        }
      | _ => all { false, state' = state }
    },
  }

  action drainClear: bool =
    match state.drain.phase {
      | DrSent(m) => {
          val res = tryClearMarker(state.outbox, m)
          val resetAfterFail = not(res.cleared) and state.drain.ioFailures > 0
          val wasDirectFail = m.subj.in(state.directFailedSubjs)
          val wasClearFail = m.subj.in(state.clearFailedSubjs)
          val nextAct =
            if (not(res.cleared))
              if (resetAfterFail) ActDrainSupersededReset(m) else ActDrainSuperseded(m)
            else if (wasClearFail) ActDrainClearedAfterClearFail(m)
            else if (wasDirectFail) ActDrainClearedAfterDirectFail(m)
            else ActDrainCleared(m)
          state' = {
            ...state,
            outbox: res.outbox,
            drain: {
              ...state.drain,
              phase: DrNext,
              ioFailures: 0,
            },
            directFailedSubjs: if (res.cleared) state.directFailedSubjs.exclude(Set(m.subj)) else state.directFailedSubjs,
            clearFailedSubjs: if (res.cleared) state.clearFailedSubjs.exclude(Set(m.subj)) else state.clearFailedSubjs,
            lastAction: nextAct,
          }
        }
      | _ => all { false, state' = state }
    }

  action failDrainClear: bool = all {
    state.faultsLeft > 0,
    match state.drain.phase {
      | DrSent(m) =>
        state' = {
          ...state,
          drain: {
            ...state.drain,
            phase: DrNext,
            ioFailures: state.drain.ioFailures + 1,
          },
          clearFailedSubjs: state.clearFailedSubjs.union(Set(m.subj)),
          faultsLeft: state.faultsLeft - 1,
          lastAction: ActDrainFailClear(m),
        }
      | _ => all { false, state' = state }
    },
  }

  // ---------------------------------------------------------------------------
  // Transition Relation
  // ---------------------------------------------------------------------------

  action step: bool = any {
    {
      nondet subj = VALID_SUBJECTS.oneOf()
      mutateSubject(subj)
    },
    injectBadMarker,
    {
      nondet subj = VALID_SUBJECTS.oneOf()
      dropDirectTask(subj)
    },
    {
      nondet subj = VALID_SUBJECTS.oneOf()
      startDirectSend(subj)
    },
    {
      nondet subj = VALID_SUBJECTS.oneOf()
      failDirectGet(subj)
    },
    directSendToQueue,
    failDirectSend,
    directClear,
    failDirectClear,
    startDrain,
    failDrainPending,
    drainPickNext,
    drainSendToQueue,
    failDrainSend,
    drainClear,
    failDrainClear,
  }

  // ---------------------------------------------------------------------------
  // High-Signal Observations
  // ---------------------------------------------------------------------------

  // Valid marker delivered to queue directly by waitUntil Send and cleared.
  observation obsDeliveredDirectly =
    match state.lastAction {
      | ActDirectCleared(_) => state.directSentCount >= 1 and state.retrySentCount == 0
      | _ => false
    }

  // Direct waitUntil was dropped or failed, and retry Drain delivered & cleared it.
  observation obsDeliveredViaRetry =
    match state.lastAction {
      | ActDrainClearedAfterDirectFail(m) => state.retrySentCount >= 1 and state.outbox.get(m.subj) == None
      | _ => false
    }

  // Queue accepted a message, Clear failed, and retry sent a harmless duplicate & cleared.
  observation obsDuplicateAfterClearFailure =
    match state.lastAction {
      | ActDrainClearedAfterClearFail(m) =>
          state.sendCount.get(m.subj) >= 2 and state.outbox.get(m.subj) == None
      | _ => false
    }

  // Subject changed between read and clear: stale clear returned Superseded and
  // the newer marker stayed pending.
  observation obsSupersededMarkerSurvives =
    match state.lastAction {
      | ActDirectSuperseded(m) => markerSeq(state.outbox.get(m.subj)) > m.seq
      | ActDrainSuperseded(m) => markerSeq(state.outbox.get(m.subj)) > m.seq
      | ActDrainSupersededReset(m) => markerSeq(state.outbox.get(m.subj)) > m.seq
      | _ => false
    }

  // Concurrent direct Send and Drain raced on the exact same marker (neither
  // failed Clear): one cleared first and the other observed Superseded without error.
  observation obsConcurrentSameMarkerSuperseded =
    match state.lastAction {
      | ActDirectSuperseded(m) => and {
          state.outbox.get(m.subj) == None,
          state.latestSeq.get(m.subj) == m.seq,
          state.directSentCount >= 1,
          state.retrySentCount >= 1,
          state.sendCount.get(m.subj) >= 2,
          not(m.subj.in(state.clearFailedSubjs)),
        }
      | ActDrainSuperseded(m) => and {
          state.outbox.get(m.subj) == None,
          state.latestSeq.get(m.subj) == m.seq,
          state.directSentCount >= 1,
          state.retrySentCount >= 1,
          state.sendCount.get(m.subj) >= 2,
          not(m.subj.in(state.clearFailedSubjs)),
        }
      | _ => false
    }

  // Drain stopped early once ioFailures hit MAX_IO_FAILURES with work left.
  observation obsDrainCircuitBreakerTripped =
    state.lastAction == ActDrainEndCircuitBreak

  // A Superseded clear reset ioFailures back to 0 after an earlier failure.
  observation obsSupersededResetsIOFailures =
    match state.lastAction {
      | ActDrainSupersededReset(_) => state.drain.ioFailures == 0
      | _ => false
    }

  // Drain skipped an invalid marker (ErrMarker) without tripping ioFailures and
  // delivered a valid marker in the same pass.
  observation obsBadMarkerSkippedForValid =
    state.drain.skippedBadInPass and match state.lastAction {
      | ActDrainCleared(_) => true
      | ActDrainClearedAfterDirectFail(_) => true
      | ActDrainClearedAfterClearFail(_) => true
      | _ => false
    }

  // Direct Send cleared SubjOrg first, then Drain delivered and cleared SubjUser
  // (mirrors NotifyAndDrain on sandbox deletion).
  observation obsNotifyAndDrainCascade =
    match state.lastAction {
      | ActDrainCleared(m) => and {
          m.subj == SubjUser,
          state.outbox.get(SubjOrg) == None,
          state.deliveredSeq.get(SubjOrg) >= 1,
          state.directSentCount >= 1,
          state.retrySentCount >= 1,
        }
      | ActDrainClearedAfterDirectFail(m) => and {
          m.subj == SubjUser,
          state.outbox.get(SubjOrg) == None,
          state.deliveredSeq.get(SubjOrg) >= 1,
          state.directSentCount >= 1,
          state.retrySentCount >= 1,
        }
      | _ => false
    }
}
