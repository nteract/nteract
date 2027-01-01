// -*- mode: Bluespec; -*-
// Deterministic unit & concurrency tests for quint/registration.qnt.

module registrationTest {
  import registration.* from "./registration"

  pure def unwrapBeginChallenge(resp: Response): Challenge =
    match resp {
      | RespBeginOk(ch) => ch
      | _ => {
          handle: -1,
          ad: { token: "", name: "", email: "", orgName: None },
          expires: -1,
          signed: false,
        }
    }

  pure def unwrapCreated(resp: Response): AccountSummary =
    match resp {
      | RespFinishCreated(acct) => acct
      | _ => { userId: -1, orgId: -1, role: RoleMember, orgRole: OrgMember }
    }

  pure val adAliceTok1: CeremonyAD = {
    token: "tok_1",
    name: "Alice",
    email: "alice@example.com",
    orgName: None,
  }

  pure val adBobTok1Custom: CeremonyAD = {
    token: "tok_1",
    name: "Bob",
    email: "alice@example.com",
    orgName: Some("Acme"),
  }

  pure val adAliceTok2: CeremonyAD = {
    token: "tok_2",
    name: "Alice",
    email: "alice@example.com",
    orgName: None,
  }

  pure val adCarolTok2Custom: CeremonyAD = {
    token: "tok_2",
    name: "Carol",
    email: "carol@example.com",
    orgName: Some("Carol Corp"),
  }

  // ---------------------------------------------------------------------------
  // Happy Paths
  // ---------------------------------------------------------------------------

  // InvFirstRun redeems cleanly as RoleAdmin with personal org, complete rows,
  // no session, and secretId (never plaintext token) in auditEvents.
  run firstRunHappyPathTest =
    init
      .then(createInvitation("tok_1", InvFirstRun, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(all {
        val ch = unwrapBeginChallenge(lastResponse)
        all {
          assert(ch.handle >= 1),
          assert(ch.signed),
          assert(not(lastDbMutated)),
          assert(db.users == Map()),
          assert(allInvariants),
          startFinish("r1", ch, 100, 200),
        }
      })
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        val u = db.users.get(acct.userId)
        val org = db.orgs.get(acct.orgId)
        val audit = db.auditEvents.get(u.auditId)
        all {
          assert(allInvariants),
          assert(lastDbMutated),
          assert(acct.role == RoleAdmin),
          assert(acct.orgRole == OrgAdmin),
          assert(org.name == OrgNameDefault("Alice")),
          assert(audit.secretId == 1),
          assert(audit.credentialKind == "invitation"),
          assert(db.sessions == Set()),
          assert(userCount == 1),
          unchanged_all,
        }
      })

  // InvFirstRun is decoupled from POST /api/first-run: it succeeds even after
  // another user account already exists (no NOT EXISTS (SELECT 1 FROM users)).
  run firstRunAfterExistingUserTest =
    init
      .then(createInvitation("tok_1", InvMember, 1, 2, None))
      .then(startBegin("r1", adBobTok1Custom))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(userCount == 1),
        createInvitation("tok_2", InvFirstRun, 1, 2, None),
      })
      .then(startBegin("r1", adAliceTok2))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 101, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(allInvariants),
          assert(userCount == 2),
          assert(acct.role == RoleAdmin),
          assert(acct.orgRole == OrgAdmin),
          // Both users share email "alice@example.com" (duplicate emails allowed).
          assert(db.users.get(1).email == "alice@example.com"),
          assert(db.users.get(2).email == "alice@example.com"),
          unchanged_all,
        }
      })

  // Multiple POST /api/register/begin calls on a 1-use invite are stateless:
  // they yield distinct handles, leave uses == 0, and mutate no DB rows.
  run multiBeginStatelessTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(all {
        val ch1 = unwrapBeginChallenge(lastResponse)
        all {
          assert(ch1.handle == 1),
          assert(not(lastDbMutated)),
          assert(invUsesAt(db, "tok_1") == 0),
          startBegin("r2", adBobTok1Custom),
        }
      })
      .then(finishBeginRead("r2"))
      .then(all {
        val ch2 = unwrapBeginChallenge(lastResponse)
        all {
          assert(ch2.handle == 2),
          assert(not(lastDbMutated)),
          assert(invUsesAt(db, "tok_1") == 0),
          assert(db.users == Map()),
          assert(allInvariants),
          unchanged_all,
        }
      })

  // InvAdmin personal org supports both default name and custom orgName;
  // InvMember personal org gives RoleMember + OrgAdmin of personal org.
  run personalOrgNamesAdminAndMemberTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 2, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(acct.role == RoleAdmin),
          assert(db.orgs.get(acct.orgId).name == OrgNameDefault("Alice")),
          startBegin("r1", adBobTok1Custom),
        }
      })
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 101, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(acct.role == RoleAdmin),
          assert(db.orgs.get(acct.orgId).name == OrgNameCustom("Acme")),
          createInvitation("tok_2", InvMember, 1, 2, None),
        }
      })
      .then(startBegin("r1", adCarolTok2Custom))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 102, 202))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(allInvariants),
          assert(acct.role == RoleMember),
          assert(acct.orgRole == OrgAdmin),
          assert(db.orgs.get(acct.orgId).name == OrgNameCustom("Carol Corp")),
          assert(userCount == 3),
          unchanged_all,
        }
      })

  // Org-bound invitations join an existing org without creating a new org:
  // OrgMember omits org_admins; OrgAdmin inserts org_admins while keeping RoleMember.
  run orgBoundMemberAndAdminTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val org1 = unwrapCreated(lastResponse).orgId
        all {
          assert(org1 == 1),
          createInvitation("tok_2", InvMember, 1, 2, Some({ orgId: org1, orgRole: OrgMember })),
        }
      })
      .then(startBegin("r1", adCarolTok2Custom))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 101, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(allInvariants),
          assert(acct.orgId == 1),
          assert(acct.role == RoleMember),
          assert(acct.orgRole == OrgMember),
          assert(not({ orgId: 1, userId: acct.userId }.in(db.orgAdmins))),
          // Custom orgName in AD did not create a second org or rename Org 1.
          assert(db.orgs.keys() == Set(1)),
          assert(db.orgs.get(1).name == OrgNameDefault("Alice")),
          sweepInvitation("tok_2"),
        }
      })
      .then(createInvitation("tok_2", InvMember, 1, 2, Some({ orgId: 1, orgRole: OrgAdmin })))
      .then(startBegin("r1", adCarolTok2Custom))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 102, 202))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        val acct = unwrapCreated(lastResponse)
        all {
          assert(allInvariants),
          assert(acct.orgId == 1),
          assert(acct.role == RoleMember),
          assert(acct.orgRole == OrgAdmin),
          assert({ orgId: 1, userId: acct.userId }.in(db.orgAdmins)),
          assert(db.orgs.keys() == Set(1)),
          unchanged_all,
        }
      })

  // Future revocation (revokedAt > clock) remains active and redeemable until clock >= revokedAt.
  run futureRevokeStillActiveTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      .then(revokeInvitation("tok_1", 1))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishWriteCreated({
          invType: InvAdmin,
          isPersonalOrg: true,
          hadFutureRevoke: true,
        })),
        assert(userCount == 1),
        unchanged_all,
      })

  // ---------------------------------------------------------------------------
  // Concurrency, Races, Clock Boundaries, and Faults
  // ---------------------------------------------------------------------------

  // Two concurrent finish requests pass Batch #1 on a 1-use invite with distinct
  // handles & passkeys: r1 commits (201) and r2 rolls back cleanly (409 ConflictExhausted).
  run concurrentSingleUseRaceTest =
    init
      .then(createInvitation("tok_1", InvFirstRun, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(startBegin("r2", adBobTok1Custom))
      .then(finishBeginRead("r2"))
      .then(startFinish("r2", unwrapBeginChallenge(lastResponse), 101, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishRead("r2"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(lastDbMutated),
        assert(userCount == 1),
        finishFinishWrite("r2"),
      })
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishWriteConflict(ConflictExhausted)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(userCount == 1),
        assert(invUsesAt(db, "tok_1") == 1),
        unchanged_all,
      })

  // Immediate revoke between Batch #1 and Batch #2 rolls back with 409 ConflictRevoked;
  // future revoke hitting exact revokedAt == clock boundary also yields 409 ConflictRevoked.
  run revokeBetweenBatchesAndBoundaryTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 2, 3, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      // Future revoke at t = 1 (active at t = 0).
      .then(revokeInvitation("tok_1", 1))
      .then(advanceClock)
      // Now clock == 1 == revokedAt (while clock < expiresAt == 3).
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishWriteConflict(ConflictRevoked)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(db.users == Map()),
        // Also test immediate revoke (delay == 0) on tok_2.
        createInvitation("tok_2", InvMember, 1, 2, None),
      })
      .then(startBegin("r1", adAliceTok2))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(revokeInvitation("tok_2", 0))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishWriteConflict(ConflictRevoked)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        unchanged_all,
      })

  // Sweep between Batch #1 and Batch #2 rolls back cleanly with 409 ConflictSwept;
  // sweeping and recreating with a different InvType yields 409 ConflictTypeChanged.
  run sweepAndTypeChangeBetweenBatchesTest =
    init
      .then(createInvitation("tok_1", InvMember, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(sweepInvitation("tok_1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishWriteConflict(ConflictSwept)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        // Recreate tok_1 as InvMember, pass Batch #1, sweep + recreate as InvAdmin.
        createInvitation("tok_1", InvMember, 1, 2, None),
      })
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(sweepInvitation("tok_1"))
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishWriteConflict(ConflictTypeChanged)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        unchanged_all,
      })

  // Exact expiresAt == clock boundary between Batch #1 and Batch #2 -> 409 ConflictExpired;
  // exact ch.expires == clock boundary -> 400 invalid_challenge while invite is still active.
  run expiryBoundariesTest =
    init
      // Invite created at t = 0 with ttl = 2 -> expiresAt = 2.
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      // Begin at t = 0 -> ch1.expires = 1 (< expiresAt = 2).
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(advanceClock)
      // At clock == 1 == ch1.expires: challenge expired (400) while invite is still active!
      .then(finishExpiredChallenge(issuedChallenges.get(1)))
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishExpiredChallenge),
        assert(lastResponse == RespErr({ status: 400, code: ErrInvalidChallenge })),
        assert(isRedeemable(db, "tok_1", clock)),
        // Begin fresh challenge at t = 1 -> ch2.expires = 2.
        startBegin("r1", adAliceTok1),
      })
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      // Advance clock to 2 == inv.expiresAt between Batch #1 and Batch #2.
      .then(advanceClock)
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastAction == ActFinishWriteConflict(ConflictExpired)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(db.users == Map()),
        unchanged_all,
      })

  // Key collisions on a multi-use invite (still redeemable, uses = 1 < 2):
  // handle replay, credId collision, and pubKey collision each roll back with 409.
  run keyCollisionsOnMultiUseInviteTest =
    init
      .then(createInvitation("tok_1", InvMember, 2, 3, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      // 1. Handle replay (same handle 1, fresh credId 101 & pubKey 201).
      .then(startFinish("r1", issuedChallenges.get(1), 101, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishWriteConflict(ConflictDuplicateKey)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(userCount == 1),
        // Issue fresh handle 2 for credId and pubKey collision checks.
        startBegin("r1", adBobTok1Custom),
      })
      .then(finishBeginRead("r1"))
      // 2. credId collision (fresh handle 2, colliding credId 100, fresh pubKey 201).
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 201))
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishWriteConflict(ConflictDuplicateKey)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(userCount == 1),
        // 3. pubKey collision (fresh handle 2, fresh credId 101, colliding pubKey 200).
        startFinish("r1", issuedChallenges.get(2), 101, 200),
      })
      .then(finishFinishRead("r1"))
      .then(finishFinishWrite("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishWriteConflict(ConflictDuplicateKey)),
        assert(lastResponse == RespErr({ status: 409, code: ErrAcceptFailed })),
        assert(userCount == 1),
        assert(invUsesAt(db, "tok_1") == 1),
        unchanged_all,
      })

  // Indistinguishable 403 registration_denied on begin and finish Batch #1.
  run indistinguishable403OracleTest =
    init
      // Absent token -> begin 403.
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(all {
        assert(lastAction == ActBeginDenied),
        assert(lastResponse == RespErr({ status: 403, code: ErrRegistrationDenied })),
        createInvitation("tok_1", InvAdmin, 1, 2, None),
      })
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      // Revoke before finish Batch #1 -> 403.
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(revokeInvitation("tok_1", 0))
      .then(finishFinishRead("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishReadDenied),
        assert(lastResponse == RespErr({ status: 403, code: ErrRegistrationDenied })),
        // Sweep before finish Batch #1 -> identical 403.
        startFinish("r1", issuedChallenges.get(1), 100, 200),
      })
      .then(sweepInvitation("tok_1"))
      .then(finishFinishRead("r1"))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFinishReadDenied),
        assert(lastResponse == RespErr({ status: 403, code: ErrRegistrationDenied })),
        unchanged_all,
      })

  // FaultUnavailable and FaultDefective across begin read, finish Batch #1, and finish Batch #2.
  run storeFaultsAcrossAllBatchesTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 1, 3, None))
      // Begin read: 503 registration_invitation_check_failed & 500 internal.
      .then(startBegin("r1", adAliceTok1))
      .then(failRegistrationStep("r1", FaultUnavailable))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailRead),
        assert(lastResponse == RespErr({ status: 503, code: ErrInvitationCheckFailed })),
        startBegin("r1", adAliceTok1),
      })
      .then(failRegistrationStep("r1", FaultDefective))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailDefective),
        assert(lastResponse == RespErr({ status: 500, code: ErrInternal })),
        // Finish Batch #1: 503 registration_invitation_check_failed & 500 internal.
        startBegin("r1", adAliceTok1),
      })
      .then(finishBeginRead("r1"))
      .then(startFinish("r1", unwrapBeginChallenge(lastResponse), 100, 200))
      .then(failRegistrationStep("r1", FaultUnavailable))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailRead),
        assert(lastResponse == RespErr({ status: 503, code: ErrInvitationCheckFailed })),
        startFinish("r1", issuedChallenges.get(1), 100, 200),
      })
      .then(failRegistrationStep("r1", FaultDefective))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailDefective),
        assert(lastResponse == RespErr({ status: 500, code: ErrInternal })),
        // Finish Batch #2: 503 registration_accept_failed & 500 internal.
        startFinish("r1", issuedChallenges.get(1), 100, 200),
      })
      .then(finishFinishRead("r1"))
      .then(failRegistrationStep("r1", FaultUnavailable))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailWrite),
        assert(lastResponse == RespErr({ status: 503, code: ErrAcceptFailed })),
        startFinish("r1", issuedChallenges.get(1), 100, 200),
      })
      .then(finishFinishRead("r1"))
      .then(failRegistrationStep("r1", FaultDefective))
      .then(all {
        assert(allInvariants),
        assert(lastAction == ActFailDefective),
        assert(lastResponse == RespErr({ status: 500, code: ErrInternal })),
        assert(db.users == Map()),
        unchanged_all,
      })

  // ---------------------------------------------------------------------------
  // Standalone Stateless Counter-Cases (outside step())
  // ---------------------------------------------------------------------------

  // Missing deployment config -> 503 not_configured on both begin and finish.
  run notConfiguredTest =
    init
      .then(setConfigState(ConfigMissing))
      .then(beginNotConfigured)
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastResponse == RespErr({ status: 503, code: ErrNotConfigured })),
        finishNotConfigured,
      })
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastResponse == RespErr({ status: 503, code: ErrNotConfigured })),
        unchanged_all,
      })

  // Bad input, bad credential, HTTP framing (405 / 415 / 413), and unknown invType 500.
  run statelessHttpAndValidationCounterCasesTest =
    init
      .then(beginBadInput)
      .then(all {
        assert(lastResponse == RespErr({ status: 400, code: ErrBadInput })),
        finishBadInput,
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 400, code: ErrBadInput })),
        finishBadCredential,
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 400, code: ErrInvalidCredential })),
        nonPostMethodRefused,
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 405, code: ErrMethodNotAllowed })),
        wrongMediaTypeRefused,
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 415, code: ErrUnsupportedMediaType })),
        bodyTooLargeRefused,
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 413, code: ErrBodyTooLarge })),
        finishUnknownInvTypeDefect,
      })
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastResponse == RespErr({ status: 500, code: ErrInternal })),
        unchanged_all,
      })

  // Forged (unsigned), AD-tampered, and over-TTL challenges rejected statelessly with 400.
  run statelessBadChallengeTest =
    init
      .then(createInvitation("tok_1", InvAdmin, 1, 2, None))
      .then(startBegin("r1", adAliceTok1))
      .then(finishBeginRead("r1"))
      .then(all {
        val realCh = unwrapBeginChallenge(lastResponse)
        val forgedCh = { ...realCh, signed: false }
        finishBadChallengeStateless(forgedCh, adAliceTok1)
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 400, code: ErrInvalidChallenge })),
        // AD tampered (different name / orgName / token).
        val realCh = issuedChallenges.get(1)
        finishBadChallengeStateless(realCh, adBobTok1Custom)
      })
      .then(all {
        assert(lastResponse == RespErr({ status: 400, code: ErrInvalidChallenge })),
        // Over-TTL challenge (expires > clock + CHALLENGE_TTL).
        val realCh = issuedChallenges.get(1)
        val overTtlCh = { ...realCh, expires: clock + CHALLENGE_TTL + 1 }
        finishBadChallengeStateless(overTtlCh, adAliceTok1)
      })
      .then(all {
        assert(allInvariants),
        assert(not(lastDbMutated)),
        assert(lastResponse == RespErr({ status: 400, code: ErrInvalidChallenge })),
        unchanged_all,
      })

  action unchanged_all: bool = all {
    db' = db,
    clock' = clock,
    configState' = configState,
    requests' = requests,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
    lastAction' = lastAction,
    lastResponse' = lastResponse,
    lastDbMutated' = lastDbMutated,
  }
}
