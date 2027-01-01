// -*- mode: Bluespec; -*-
// Focused tests for cross-feature edge cases in quint/pre_register.qnt.

module preRegisterTest {
  import pre_register.* from "./pre_register"

  action unchanged_all: bool = all {
    secret' = secret,
    invitation' = invitation,
    org' = org,
    seeded' = seeded,
    sawOfferOk' = sawOfferOk,
    clock' = clock,
    configMissing' = configMissing,
    lastToken' = lastToken,
    lastAction' = lastAction,
    lastResponse' = lastResponse,
    lastDbMutated' = lastDbMutated,
  }

  // Active, unexpired, unrevoked recovery token sharing `susu_inv_` format -> 403.
  run recoverySecretRejectedAsInvalidInvitationTest =
    init
      .then(seedScenario(SeedRecovery))
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(schemaIntegrity),
        assert(oracleParityWithBegin),
        assert(crossKindAndFirstRunSecretRejected),
        assert(configIndependence),
        assert(offerMatchesFinishTarget),
        assert(lastAction == ActDenied(DeniedRecoveryKind)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        unchanged_all,
      })

  // Org rename updates the offered name immediately while keeping the same orgId/role
  // that register/finish will commit, and repeated pre-register never mutates DB state.
  run orgRenameAndNoMutationTest =
    init
      .then(seedScenario(SeedOrgAdmin))
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(lastResponse == RespOk(Some({ name: ORG_NAME_INITIAL, role: OrgAdmin }))),
        renameOrg,
      })
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(schemaIntegrity),
        assert(offerMatchesFinishTarget),
        assert(lastResponse == RespOk(Some({ name: ORG_NAME_RENAMED, role: OrgAdmin }))),
        assert(not(lastDbMutated)),
        assert(invitation == Some({
          invType: InvMember,
          numInvites: 1,
          uses: 0,
          boundOrg: Some({ orgId: ORG_ID, role: OrgAdmin }),
        })),
        unchanged_all,
      })

  // Exhausted invite returns 403; raising num_invites reopens it (200); once it
  // expires, raising num_invites cannot make it redeemable again (403).
  run raiseCapReopensUntilExpiredTest =
    init
      .then(seedScenario(SeedOrgMember))
      .then(redeemExternally)
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(lastAction == ActDenied(DeniedExhausted)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        raiseNumInvites,
      })
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(schemaIntegrity),
        assert(offerMatchesFinishTarget),
        assert(lastAction == ActOk),
        assert(lastResponse == RespOk(Some({ name: ORG_NAME_INITIAL, role: OrgMember }))),
        advanceClock,
      })
      .then(advanceClock)
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(oracleParityWithBegin),
        assert(lastAction == ActDenied(DeniedExpired)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        unchanged_all,
      })

  // Advisory 200 with future revoke (revokedAt == 1 > clock == 0) does not reserve;
  // at exact boundary clock == 1 == revokedAt, pre-register returns 403.
  run futureRevokeBoundaryAndAdvisoryTest =
    init
      .then(seedScenario(SeedFirstRunPersonal))
      .then(revokeSecret(1))
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(offerMatchesFinishTarget),
        assert(lastResponse == RespOk(None)),
        assert(sawOfferOk),
        advanceClock,
      })
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(oracleParityWithBegin),
        assert(lastAction == ActDenied(DeniedRevoked)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        unchanged_all,
      })

  // Unconfigured server still answers pre-register 200 even though begin returns 503.
  run unconfiguredDivergesFromBeginByDesignTest =
    init
      .then(markConfigMissing)
      .then(seedScenario(SeedOrgMember))
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(configIndependence),
        assert(offerMatchesFinishTarget),
        assert(lastResponse == RespOk(Some({ name: ORG_NAME_INITIAL, role: OrgMember }))),
        assert(beginDecision(secret, invitation, TOK_PRESENT, clock, configMissing)
          == RespErr({ status: 503, code: ErrNotConfigured })),
        unchanged_all,
      })

  // Unpromoted FIRST_RUN_SECRET on empty DB and swept invite both return 403.
  run firstRunSecretAndSweptIndistinguishableTest =
    init
      .then(preRegister(TOK_FIRST_RUN_SECRET))
      .then(all {
        assert(crossKindAndFirstRunSecretRejected),
        assert(lastAction == ActDenied(DeniedFirstRunSecret)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        seedScenario(SeedOrgMember),
      })
      .then(sweepSecret)
      .then(preRegister(TOK_PRESENT))
      .then(all {
        assert(schemaIntegrity),
        assert(oracleParityWithBegin),
        assert(lastAction == ActDenied(DeniedSwept)),
        assert(lastResponse == RespErr({ status: 403, code: ErrInvalidInvitation })),
        unchanged_all,
      })

  // Half-NULL join (missing or mismatched org row for an org-bound invitation)
  // returns a 500 internal defect, never silently collapsing to RespOk(None).
  run halfNullJoinIsDefectNotNullOfferTest = {
    val activeSecret = Some({ kind: KindInvitation, expiresAt: INV_TTL, revokedAt: None })
    val boundInv = Some({
      invType: InvMember,
      numInvites: 1,
      uses: 0,
      boundOrg: Some({ orgId: ORG_ID, role: OrgMember }),
    })
    val mismatchedOrg = Some({ id: ORG_ID + 1, name: ORG_NAME_INITIAL })
    val missingOutcome = decidePreRegister(activeSecret, boundInv, None, TOK_PRESENT, true, 0, false)
    val mismatchOutcome = decidePreRegister(activeSecret, boundInv, mismatchedOrg, TOK_PRESENT, true, 0, false)
    init.then(all {
      assert(missingOutcome == DecisionDefect),
      assert(responseForOutcome(missingOutcome) == RespErr({ status: 500, code: ErrInternal })),
      assert(mismatchOutcome == DecisionDefect),
      assert(responseForOutcome(mismatchOutcome) == RespErr({ status: 500, code: ErrInternal })),
      unchanged_all,
    })
  }
}
