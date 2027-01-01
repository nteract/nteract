// -*- mode: Bluespec; -*-
// Focused tests for producer queue safety, retry delivery, concurrency, and
// documented head-of-line caveats in quint/producer_queue.qnt.

module producerQueueTest {
  import producer_queue.* from "./producer_queue"

  action unchanged_all: bool =
    state' = state

  // Helper asserting every safety invariant holds in the current state.
  pure def allSafetyOk: bool = and {
    noClearWithoutQueueAccept,
    monotonicSeqAndBounds,
    badMarkerNeverSentOrCleared,
    sentPhaseRecordedDelivery,
    messageContractValid,
    sendCountAccounting,
    signerOnlyLoadedForValidWork,
    drainStopsAtCircuitBreaker,
  }

  // Happy path: mutation writes marker, waitUntil direct Send delivers exact
  // v2 contract (no seq, no state) and clears it without touching Drain.
  run directDeliveryHappyPathTest =
    init
      .then(mutateSubject(SubjUser))
      .then(startDirectSend(SubjUser))
      .then(directSendToQueue)
      .then(directClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsDeliveredDirectly),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.deliveredSeq.get(SubjUser) == 1),
        assert(state.directSentCount == 1),
        assert(state.retrySentCount == 0),
        assert(state.messages == Set({
          typ: "authsu.change",
          v: 2,
          iss: "https://auth.susu.dev",
          aud: "https://app.susu.dev",
          kind: KindUser,
          id: 1,
        })),
        unchanged_all,
      })

  // waitUntil task dropped by Workers runtime: marker stays in profile_pending,
  // and scheduled Drain delivers it to the queue and clears it.
  run droppedDirectTaskRecoveredByDrainTest =
    init
      .then(mutateSubject(SubjUser))
      .then(dropDirectTask(SubjUser))
      .then(all {
        assert(allSafetyOk),
        assert(state.outbox.get(SubjUser) == Some(1)),
        assert(state.deliveredSeq.get(SubjUser) == 0),
        startDrain,
      })
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(drainPickNext)
      .then(all {
        assert(allSafetyOk),
        assert(state.lastAction == ActDrainEndDone),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.deliveredSeq.get(SubjUser) == 1),
        assert(state.directSentCount == 0),
        assert(state.retrySentCount == 1),
        unchanged_all,
      })

  // Direct Send fails (Get, Sign/IssuerAudience, or Queue.Send): marker stays
  // pending and Drain retries and delivers it.
  run directSendFailureRecoveredByDrainTest =
    init
      .then(mutateSubject(SubjOrg))
      .then(startDirectSend(SubjOrg))
      .then(failDirectSend)
      .then(all {
        assert(allSafetyOk),
        assert(state.outbox.get(SubjOrg) == Some(1)),
        assert(state.deliveredSeq.get(SubjOrg) == 0),
        startDrain,
      })
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsDeliveredViaRetry),
        assert(state.outbox.get(SubjOrg) == None),
        assert(state.deliveredSeq.get(SubjOrg) == 1),
        assert(state.retrySentCount == 1),
        unchanged_all,
      })

  // Queue accepts message but Clear fails: message is already delivered
  // (at-least-once), marker stays pending, and retry Drain sends a harmless
  // duplicate and clears it.
  run clearFailureProducesHarmlessDuplicateTest =
    init
      .then(mutateSubject(SubjUser))
      .then(startDirectSend(SubjUser))
      .then(directSendToQueue)
      .then(failDirectClear)
      .then(all {
        assert(allSafetyOk),
        assert(state.outbox.get(SubjUser) == Some(1)),
        assert(state.deliveredSeq.get(SubjUser) == 1),
        assert(state.sendCount.get(SubjUser) == 1),
        startDrain,
      })
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsDuplicateAfterClearFailure),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.sendCount.get(SubjUser) == 2),
        unchanged_all,
      })

  // Change happens between Queue.Send and Clear: conditional delete by old seq
  // returns Superseded and leaves the newer marker pending for retry Drain.
  run supersedeDuringSendPreservesNewerMarkerTest =
    init
      .then(mutateSubject(SubjUser))
      .then(startDirectSend(SubjUser))
      .then(directSendToQueue)
      .then(mutateSubject(SubjUser))
      .then(directClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsSupersededMarkerSurvives),
        assert(state.outbox.get(SubjUser) == Some(2)),
        assert(state.latestSeq.get(SubjUser) == 2),
        assert(state.deliveredSeq.get(SubjUser) == 1),
        startDrain,
      })
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.deliveredSeq.get(SubjUser) == 2),
        assert(state.sendCount.get(SubjUser) == 2),
        unchanged_all,
      })

  // Concurrent direct Send and Drain race on the exact same marker: direct
  // clears first, Drain observes Superseded without error.
  run concurrentSameMarkerSupersededTest =
    init
      .then(mutateSubject(SubjUser))
      .then(startDirectSend(SubjUser))
      .then(startDrain)
      .then(drainPickNext)
      .then(directSendToQueue)
      .then(drainSendToQueue)
      .then(directClear)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsConcurrentSameMarkerSuperseded),
        assert(state.lastAction == ActDrainSuperseded({ subj: SubjUser, seq: 1 })),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.deliveredSeq.get(SubjUser) == 1),
        assert(state.sendCount.get(SubjUser) == 2),
        unchanged_all,
      })

  // Drain hits MAX_IO_FAILURES (2) and stops early, leaving work pending;
  // once recovered, the next Drain delivers both markers.
  run circuitBreakerStopsAndNextPassRecoversTest =
    init
      .then(mutateSubject(SubjUser))
      .then(mutateSubject(SubjOrg))
      .then(startDrain)
      .then(drainPickNext)
      .then(failDrainSend)
      .then(all {
        assert(state.drain.ioFailures == 1),
        drainPickNext,
      })
      .then(failDrainSend)
      .then(all {
        assert(state.drain.ioFailures == 2),
        drainPickNext,
      })
      .then(all {
        assert(allSafetyOk),
        assert(obsDrainCircuitBreakerTripped),
        assert(state.outbox.get(SubjUser) == Some(1)),
        assert(state.outbox.get(SubjOrg) == Some(2)),
        startDrain,
      })
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(state.drain.signerLoadCount == 1),
        drainPickNext,
      })
      .then(all {
        assert(allSafetyOk),
        assert(state.lastAction == ActDrainEndDone),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.outbox.get(SubjOrg) == None),
        unchanged_all,
      })

  // A Superseded clear resets ioFailures back to 0 (queue accepted a message,
  // proving the queue is up).
  run supersededClearResetsIOFailuresTest =
    init
      .then(mutateSubject(SubjUser))
      .then(mutateSubject(SubjOrg))
      .then(startDirectSend(SubjOrg))
      .then(startDrain)
      .then(drainPickNext)
      .then(failDrainSend)
      .then(directSendToQueue)
      .then(directClear)
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsSupersededResetsIOFailures),
        assert(state.drain.ioFailures == 0),
        unchanged_all,
      })

  // Invalid marker (ErrMarker) stays pending, is never sent, does NOT trip
  // ioFailures, and does not block a valid marker in the same batch page.
  run badMarkerDoesNotBlockValidInSameBatchTest =
    init
      .then(injectBadMarker)
      .then(mutateSubject(SubjUser))
      .then(startDrain)
      .then(drainPickNext)
      .then(all {
        assert(allSafetyOk),
        assert(state.lastAction == ActDrainBadMarker),
        assert(state.drain.ioFailures == 0),
        assert(state.drain.signerLoadCount == 0),
        assert(state.outbox.get(SubjBad) == Some(1)),
        drainPickNext,
      })
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsBadMarkerSkippedForValid),
        assert(state.outbox.get(SubjBad) == Some(1)),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.sendCount.get(SubjBad) == 0),
        assert(state.sendCount.get(SubjUser) == 1),
        assert(state.drain.signerLoadCount == 1),
        unchanged_all,
      })

  // Documented runbook caveat: with BATCH == 1, a single earliest bad marker
  // fills the entire oldestBatch(outbox, 1) page, hiding valid markers behind it.
  // Also verifies a bad-only outbox never loads the signer in a single pass.
  run headOfLineCaveatAndBadOnlyBatchTest =
    init
      .then(injectBadMarker)
      .then(mutateSubject(SubjUser))
      .then(all {
        assert(allSafetyOk),
        assert(oldestBatch(state.outbox, 1) == Set({ subj: SubjBad, seq: 1 })),
        assert(oldestBatch(state.outbox, 2) == Set({ subj: SubjBad, seq: 1 }, { subj: SubjUser, seq: 2 })),
        unchanged_all,
      })

  // NotifyAndDrain cascade (sandbox delete): direct Send clears SubjOrg first,
  // then Drain delivers and clears cascaded SubjUser.
  run notifyAndDrainCascadeTest =
    init
      .then(mutateSubject(SubjOrg))
      .then(mutateSubject(SubjUser))
      .then(startDirectSend(SubjOrg))
      .then(directSendToQueue)
      .then(directClear)
      .then(startDrain)
      .then(drainPickNext)
      .then(drainSendToQueue)
      .then(drainClear)
      .then(all {
        assert(allSafetyOk),
        assert(obsNotifyAndDrainCascade),
        assert(state.outbox.get(SubjOrg) == None),
        assert(state.outbox.get(SubjUser) == None),
        assert(state.directSentCount == 1),
        assert(state.retrySentCount == 1),
        unchanged_all,
      })
}
