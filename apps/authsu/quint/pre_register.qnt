// -*- mode: Bluespec; -*-
// Formal specification for Authsu advisory pre-registration:
//   POST /api/pre-register
//
// Models only the high-level invariants and cross-feature intersections where
// implementation or SQL/D1 port bugs actually hide (stateless JSON/UTF-8/size
// framing belongs in HTTP unit tests, not here):
//   - Cross-kind token reuse: recovery tokens share the `susu_inv_` format
//     (internal/registration/recover.go:56); only `s.kind = 'invitation'`
//     rejects an active recovery secret with 403.
//   - Live org join vs. org rename: `preRegisterQuery` joins live `orgs.name`,
//     never a snapshot. A half-NULL join (an org-bound invitation whose live
//     `orgs` row is missing or mismatched) and any unknown `invType` or
//     `orgRole` are internal defects (500), never silently collapsed to null.
//   - Exhausted invite reopened via `UpdateNumInvites` (which checks
//     `revoked_at`, not `expires_at`): raising `num_invites` reopens an
//     unrevoked, unexpired invite — never an expired or revoked one.
//   - Exact clock boundaries (`revoked_at == now`, `expires_at == now` -> 403;
//     `revoked_at > now` -> 200).
//   - Oracle parity with `POST /api/register/begin` (configured), offer
//     fidelity with `POST /api/register/finish` (`orgId` + `role`), strict
//     projection (no `orgId`, `invType`, or secret), config independence
//     (missing HMAC key still returns 200/403), and zero mutation/reservation.
//
// `InvType` and `OrgRole` are closed types matching Rust's enums; unknown DB
// values are modeled as defects (500), not accepted as open strings.

module pre_register {
  type Option[a] = Some(a) | None

  type Token = str
  type Time = int
  type OrgId = int
  type OrgName = str

  type SecretKind = KindInvitation | KindRecovery
  type InvType = InvFirstRun | InvMember
  type OrgRole = OrgAdmin | OrgMember

  type SecretRow = {
    kind: SecretKind,
    expiresAt: Time,
    revokedAt: Option[Time],
  }

  type BoundOrgRef = {
    orgId: OrgId,
    role: OrgRole,
  }

  type Invitation = {
    invType: InvType,
    numInvites: int,
    uses: int,
    boundOrg: Option[BoundOrgRef],
  }

  type Org = {
    id: OrgId,
    name: OrgName,
  }

  // Response payload for InvitedOrg: structurally omits orgId, invType, and secret metadata.
  type OfferedOrg = {
    name: OrgName,
    role: OrgRole,
  }

  // What POST /api/register/finish commits when redeeming the same invitation.
  type FinishTarget =
    | TargetPersonalOrg(OrgRole)
    | TargetExistingOrg({ orgId: OrgId, role: OrgRole })

  type FaultKind = FaultUnavailable | FaultDefective

  type ErrCode =
    | ErrInvalidInvitation
    | ErrNotConfigured
    | ErrInvitationCheckFailed
    | ErrInternal

  // Ghost classification for denied lookups; never exposed in Response.
  type DeniedReason =
    | DeniedUnknown
    | DeniedFirstRunSecret
    | DeniedRecoveryKind
    | DeniedExpired
    | DeniedRevoked
    | DeniedExhausted
    | DeniedSwept

  type OfferOutcome =
    | DecisionOk(Option[OfferedOrg])
    | DecisionDenied(DeniedReason)
    | DecisionDefect

  type Response =
    | RespNone
    | RespOk(Option[OfferedOrg])
    | RespErr({ status: int, code: ErrCode })

  type LastAction =
    | ActNone
    | ActEnv
    | ActOk
    | ActDenied(DeniedReason)
    | ActFailUnavailable
    | ActFailDefective

  type SeedScenario =
    | SeedRecovery
    | SeedFirstRunPersonal
    | SeedOrgMember
    | SeedOrgAdmin

  pure val TOK_PRESENT: Token = "tok_present"
  pure val TOK_UNKNOWN: Token = "tok_unknown"
  pure val TOK_FIRST_RUN_SECRET: Token = "tok_first_run"
  pure val ALL_TOKENS: Set[Token] = Set(TOK_PRESENT, TOK_UNKNOWN, TOK_FIRST_RUN_SECRET)

  pure val INV_TTL: Time = 2
  pure val MAX_TIME: Time = 2
  pure val MAX_CAP: int = 2
  pure val ORG_ID: OrgId = 1
  pure val ORG_NAME_INITIAL: OrgName = "Acme"
  pure val ORG_NAME_RENAMED: OrgName = "Acme Renamed"

  pure val REVOKE_DELAYS: Set[Time] = Set(0, 1)
  pure val ALL_FAULTS: Set[FaultKind] = Set(FaultUnavailable, FaultDefective)
  pure val ALL_SEEDS: Set[SeedScenario] = Set(
    SeedRecovery,
    SeedFirstRunPersonal,
    SeedOrgMember,
    SeedOrgAdmin
  )

  var secret: Option[SecretRow]
  var invitation: Option[Invitation]
  var org: Option[Org]
  var seeded: bool
  var sawOfferOk: bool
  var clock: Time
  var configMissing: bool
  var lastToken: Token
  var lastAction: LastAction
  var lastResponse: Response
  var lastDbMutated: bool

  // ---------------------------------------------------------------------------
  // Pure Predicates & Oracles
  // ---------------------------------------------------------------------------

  pure def isExpiredAt(s: SecretRow, now: Time): bool =
    s.expiresAt <= now

  pure def isRevokedAt(s: SecretRow, now: Time): bool =
    match s.revokedAt {
      | None => false
      | Some(t) => t <= now
    }

  pure def isSecretActive(s: SecretRow, now: Time): bool =
    not(isExpiredAt(s, now)) and not(isRevokedAt(s, now))

  // Mirrors WHERE clause shared by preRegisterQuery and invitationQuery.
  pure def isRedeemable(
    secOpt: Option[SecretRow],
    invOpt: Option[Invitation],
    tok: Token,
    now: Time
  ): bool =
    if (tok != TOK_PRESENT) false
    else match secOpt {
      | None => false
      | Some(s) =>
          s.kind == KindInvitation
            and isSecretActive(s, now)
            and match invOpt {
              | None => false
              | Some(inv) => inv.uses < inv.numInvites
            }
    }

  // Models POST /api/register/begin (checks config before reading invitation).
  pure def beginDecision(
    secOpt: Option[SecretRow],
    invOpt: Option[Invitation],
    tok: Token,
    now: Time,
    cfgMissing: bool
  ): Response =
    if (cfgMissing) RespErr({ status: 503, code: ErrNotConfigured })
    else if (isRedeemable(secOpt, invOpt, tok, now)) RespOk(None)
    else RespErr({ status: 403, code: ErrInvalidInvitation })

  // Models what POST /api/register/finish commits for the invitation (ignoring custom orgName on org-bound).
  pure def finishTargetFor(inv: Invitation): FinishTarget =
    match inv.boundOrg {
      | None => TargetPersonalOrg(OrgAdmin)
      | Some(b) => TargetExistingOrg({ orgId: b.orgId, role: b.role })
    }

  // Joins live orgs; requires matching org row whenever boundOrg is Some
  // (a half-NULL row is a defect, never silently collapsed to None).
  pure def projectOffer(inv: Invitation, orgOpt: Option[Org]): OfferOutcome =
    match inv.boundOrg {
      | None => DecisionOk(None)
      | Some(b) => match orgOpt {
          | Some(g) => if (g.id == b.orgId) DecisionOk(Some({ name: g.name, role: b.role })) else DecisionDefect
          | None => DecisionDefect
        }
    }

  pure def classifyDenied(
    secOpt: Option[SecretRow],
    invOpt: Option[Invitation],
    tok: Token,
    wasSeeded: bool,
    now: Time
  ): DeniedReason =
    if (tok == TOK_FIRST_RUN_SECRET) DeniedFirstRunSecret
    else if (tok == TOK_UNKNOWN) DeniedUnknown
    else match secOpt {
      | None => if (wasSeeded) DeniedSwept else DeniedUnknown
      | Some(s) =>
          if (s.kind == KindRecovery) DeniedRecoveryKind
          else if (isExpiredAt(s, now)) DeniedExpired
          else if (isRevokedAt(s, now)) DeniedRevoked
          else match invOpt {
            | Some(inv) => if (inv.uses >= inv.numInvites) DeniedExhausted else DeniedUnknown
            | None => DeniedUnknown
          }
    }

  // Config is intentionally ignored: pre-register creates no WebAuthn challenge.
  pure def decidePreRegister(
    secOpt: Option[SecretRow],
    invOpt: Option[Invitation],
    orgOpt: Option[Org],
    tok: Token,
    wasSeeded: bool,
    now: Time,
    _cfgMissing: bool
  ): OfferOutcome =
    if (isRedeemable(secOpt, invOpt, tok, now))
      match invOpt {
        | Some(inv) => projectOffer(inv, orgOpt)
        | None => DecisionDefect
      }
    else
      DecisionDenied(classifyDenied(secOpt, invOpt, tok, wasSeeded, now))

  pure def responseForOutcome(outcome: OfferOutcome): Response =
    match outcome {
      | DecisionOk(offer) => RespOk(offer)
      | DecisionDenied(_) => RespErr({ status: 403, code: ErrInvalidInvitation })
      | DecisionDefect => RespErr({ status: 500, code: ErrInternal })
    }

  pure def offerMatchesTarget(offer: Option[OfferedOrg], target: FinishTarget, orgOpt: Option[Org]): bool =
    match target {
      | TargetPersonalOrg(_) => offer == None
      | TargetExistingOrg(t) => match offer {
          | None => false
          | Some(o) => match orgOpt {
              | Some(g) => g.id == t.orgId and g.name == o.name and o.role == t.role
              | None => false
            }
        }
    }

  // ---------------------------------------------------------------------------
  // High-Level Invariants
  // ---------------------------------------------------------------------------

  // Schema integrity ensures an org-bound invitation always references a live
  // org row with matching id; the decoder also rejects any half-NULL row as 500.
  invariant schemaIntegrity = and {
    clock >= 0,
    clock <= MAX_TIME,
    match secret {
      | None => invitation == None
      | Some(s) => match s.kind {
          | KindRecovery => invitation == None
          | KindInvitation => match invitation {
              | None => false
              | Some(inv) => and {
                  inv.numInvites >= 1,
                  inv.numInvites <= MAX_CAP,
                  inv.uses >= 0,
                  inv.uses <= inv.numInvites,
                  match inv.boundOrg {
                    | None => true
                    | Some(b) => and {
                        inv.invType != InvFirstRun,
                        match org {
                          | Some(g) => g.id == b.orgId and g.name != ""
                          | None => false
                        },
                      }
                  },
                }
            }
        }
    },
  }

  // Configured oracle parity: pre-register says 200 iff register/begin says 200,
  // and returns the exact same 403 invalid_invitation for every unusable reason.
  invariant oracleParityWithBegin =
    ALL_TOKENS.forall(tok => {
      val preResp = responseForOutcome(
        decidePreRegister(secret, invitation, org, tok, seeded, clock, false)
      )
      val begResp = beginDecision(secret, invitation, tok, clock, false)
      match begResp {
        | RespOk(_) => match preResp {
            | RespOk(_) => true
            | _ => false
          }
        | RespErr(_) => preResp == begResp
        | RespNone => false
      }
    })

  // Unpromoted FIRST_RUN_SECRET and live KindRecovery secrets are always 403.
  invariant crossKindAndFirstRunSecretRejected = and {
    decidePreRegister(secret, invitation, org, TOK_FIRST_RUN_SECRET, seeded, clock, configMissing)
      == DecisionDenied(DeniedFirstRunSecret),
    match secret {
      | Some(s) =>
          s.kind == KindRecovery implies
            decidePreRegister(secret, invitation, org, TOK_PRESENT, seeded, clock, configMissing)
              == DecisionDenied(DeniedRecoveryKind)
      | None => true
    },
  }

  // Missing HMAC/challenge configuration never changes pre-register's answer.
  invariant configIndependence =
    ALL_TOKENS.forall(tok =>
      decidePreRegister(secret, invitation, org, tok, seeded, clock, false)
        == decidePreRegister(secret, invitation, org, tok, seeded, clock, true)
    )

  // Offer fidelity: a 200 response matches the exact orgId and orgRole that
  // POST /api/register/finish will commit, using the live org name.
  invariant offerMatchesFinishTarget =
    match lastResponse {
      | RespOk(offer) => and {
          lastAction == ActOk,
          not(lastDbMutated),
          isRedeemable(secret, invitation, lastToken, clock),
          match invitation {
            | Some(inv) => offerMatchesTarget(offer, finishTargetFor(inv), org)
            | None => false
          },
        }
      | RespErr(e) => and {
          not(lastDbMutated),
          match lastAction {
            | ActDenied(_) => and {
                e.status == 403,
                e.code == ErrInvalidInvitation,
                not(isRedeemable(secret, invitation, lastToken, clock)),
              }
            | ActFailUnavailable => e.status == 503 and e.code == ErrInvitationCheckFailed
            | ActFailDefective => e.status == 500 and e.code == ErrInternal
            | _ => false
          },
        }
      | RespNone => lastAction == ActNone or lastAction == ActEnv
    }

  // ---------------------------------------------------------------------------
  // Initial State & Helpers
  // ---------------------------------------------------------------------------

  action init = all {
    secret' = None,
    invitation' = None,
    org' = None,
    seeded' = false,
    sawOfferOk' = false,
    clock' = 0,
    configMissing' = false,
    lastToken' = "",
    lastAction' = ActNone,
    lastResponse' = RespNone,
    lastDbMutated' = false,
  }

  action noop: bool = all {
    false,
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

  // ---------------------------------------------------------------------------
  // Environment Actions (external lifecycle changes across authsu APIs)
  // ---------------------------------------------------------------------------

  action seedScenario(kind: SeedScenario): bool = all {
    not(seeded),
    clock == 0,
    match kind {
      | SeedRecovery => all {
          secret' = Some({ kind: KindRecovery, expiresAt: INV_TTL, revokedAt: None }),
          invitation' = None,
          org' = None,
        }
      | SeedFirstRunPersonal => all {
          secret' = Some({ kind: KindInvitation, expiresAt: INV_TTL, revokedAt: None }),
          invitation' = Some({ invType: InvFirstRun, numInvites: 1, uses: 0, boundOrg: None }),
          org' = None,
        }
      | SeedOrgMember => all {
          secret' = Some({ kind: KindInvitation, expiresAt: INV_TTL, revokedAt: None }),
          invitation' = Some({
            invType: InvMember,
            numInvites: 1,
            uses: 0,
            boundOrg: Some({ orgId: ORG_ID, role: OrgMember }),
          }),
          org' = Some({ id: ORG_ID, name: ORG_NAME_INITIAL }),
        }
      | SeedOrgAdmin => all {
          secret' = Some({ kind: KindInvitation, expiresAt: INV_TTL, revokedAt: None }),
          invitation' = Some({
            invType: InvMember,
            numInvites: 1,
            uses: 0,
            boundOrg: Some({ orgId: ORG_ID, role: OrgAdmin }),
          }),
          org' = Some({ id: ORG_ID, name: ORG_NAME_INITIAL }),
        }
    },
    seeded' = true,
    sawOfferOk' = sawOfferOk,
    clock' = clock,
    configMissing' = configMissing,
    lastToken' = "",
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
  }

  action revokeSecret(delay: Time): bool = all {
    delay >= 0,
    match secret {
      | None => noop
      | Some(s) => all {
          s.revokedAt == None,
          delay == 0 or clock + delay < s.expiresAt,
          secret' = Some({ ...s, revokedAt: Some(clock + delay) }),
          invitation' = invitation,
          org' = org,
          seeded' = seeded,
          sawOfferOk' = sawOfferOk,
          clock' = clock,
          configMissing' = configMissing,
          lastToken' = "",
          lastAction' = ActEnv,
          lastResponse' = RespNone,
          lastDbMutated' = true,
        }
    },
  }

  action redeemExternally: bool = all {
    isRedeemable(secret, invitation, TOK_PRESENT, clock),
    match invitation {
      | None => noop
      | Some(inv) => all {
          invitation' = Some({ ...inv, uses: inv.uses + 1 }),
          secret' = secret,
          org' = org,
          seeded' = seeded,
          sawOfferOk' = sawOfferOk,
          clock' = clock,
          configMissing' = configMissing,
          lastToken' = "",
          lastAction' = ActEnv,
          lastResponse' = RespNone,
          lastDbMutated' = true,
        }
    },
  }

  // Mirrors UpdateNumInvites (internal/store/invitations.go:279):
  // permits raising cap when unrevoked, even if expired.
  action raiseNumInvites: bool =
    match secret {
      | None => noop
      | Some(s) =>
          match invitation {
            | None => noop
            | Some(inv) => all {
                not(isRevokedAt(s, clock)),
                inv.numInvites < MAX_CAP,
                inv.uses >= inv.numInvites,
                invitation' = Some({ ...inv, numInvites: inv.numInvites + 1 }),
                secret' = secret,
                org' = org,
                seeded' = seeded,
                sawOfferOk' = sawOfferOk,
                clock' = clock,
                configMissing' = configMissing,
                lastToken' = "",
                lastAction' = ActEnv,
                lastResponse' = RespNone,
                lastDbMutated' = true,
              }
          }
    }

  action renameOrg: bool =
    match org {
      | None => noop
      | Some(g) => all {
          g.name == ORG_NAME_INITIAL,
          org' = Some({ ...g, name: ORG_NAME_RENAMED }),
          secret' = secret,
          invitation' = invitation,
          seeded' = seeded,
          sawOfferOk' = sawOfferOk,
          clock' = clock,
          configMissing' = configMissing,
          lastToken' = "",
          lastAction' = ActEnv,
          lastResponse' = RespNone,
          lastDbMutated' = true,
        }
    }

  // Standard orgs cannot be deleted, so sweeping removes only secret + invitation.
  action sweepSecret: bool = all {
    secret != None,
    secret' = None,
    invitation' = None,
    org' = org,
    seeded' = seeded,
    sawOfferOk' = sawOfferOk,
    clock' = clock,
    configMissing' = configMissing,
    lastToken' = "",
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = true,
  }

  action advanceClock: bool = all {
    seeded,
    clock < MAX_TIME,
    clock' = clock + 1,
    secret' = secret,
    invitation' = invitation,
    org' = org,
    seeded' = seeded,
    sawOfferOk' = sawOfferOk,
    configMissing' = configMissing,
    lastToken' = "",
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = false,
  }

  action markConfigMissing: bool = all {
    not(configMissing),
    configMissing' = true,
    secret' = secret,
    invitation' = invitation,
    org' = org,
    seeded' = seeded,
    sawOfferOk' = sawOfferOk,
    clock' = clock,
    lastToken' = "",
    lastAction' = ActEnv,
    lastResponse' = RespNone,
    lastDbMutated' = false,
  }

  // ---------------------------------------------------------------------------
  // POST /api/pre-register Actions (read-only, zero DB mutation)
  // ---------------------------------------------------------------------------

  action preRegister(tok: Token): bool = {
    val outcome = decidePreRegister(secret, invitation, org, tok, seeded, clock, configMissing)
    val isOk = match outcome {
      | DecisionOk(_) => true
      | DecisionDenied(_) => false
      | DecisionDefect => false
    }
    all {
      tok.in(ALL_TOKENS),
      lastToken' = tok,
      lastAction' = match outcome {
        | DecisionOk(_) => ActOk
        | DecisionDenied(reason) => ActDenied(reason)
        | DecisionDefect => ActFailDefective
      },
      lastResponse' = responseForOutcome(outcome),
      sawOfferOk' = (sawOfferOk or isOk),
      lastDbMutated' = false,
      secret' = secret,
      invitation' = invitation,
      org' = org,
      seeded' = seeded,
      clock' = clock,
      configMissing' = configMissing,
    }
  }

  action failPreRegister(fault: FaultKind): bool = all {
    lastToken' = TOK_PRESENT,
    lastAction' = match fault {
      | FaultUnavailable => ActFailUnavailable
      | FaultDefective => ActFailDefective
    },
    lastResponse' = RespErr(match fault {
      | FaultUnavailable => { status: 503, code: ErrInvitationCheckFailed }
      | FaultDefective => { status: 500, code: ErrInternal }
    }),
    lastDbMutated' = false,
    secret' = secret,
    invitation' = invitation,
    org' = org,
    seeded' = seeded,
    sawOfferOk' = sawOfferOk,
    clock' = clock,
    configMissing' = configMissing,
  }

  // ---------------------------------------------------------------------------
  // Transition Relation
  // ---------------------------------------------------------------------------

  action step = any {
    {
      nondet sc = ALL_SEEDS.oneOf()
      seedScenario(sc)
    },
    {
      nondet tok = ALL_TOKENS.oneOf()
      preRegister(tok)
    },
    {
      nondet fault = ALL_FAULTS.oneOf()
      failPreRegister(fault)
    },
    any {
      {
        nondet delay = REVOKE_DELAYS.oneOf()
        revokeSecret(delay)
      },
      redeemExternally,
      raiseNumInvites,
      renameOrg,
      sweepSecret,
      advanceClock,
      markConfigMissing,
    },
  }

  // ---------------------------------------------------------------------------
  // High-Signal Observations (intersections & edge cases only)
  // ---------------------------------------------------------------------------

  // Active, unrevoked, unexpired KindRecovery secret sharing `susu_inv_` format -> 403.
  observation obsRecoveryTokenDenied403 =
    lastAction == ActDenied(DeniedRecoveryKind)

  // Unpromoted FIRST_RUN_SECRET on an empty DB -> 403.
  observation obsFirstRunSecretDenied403 =
    secret == None and lastAction == ActDenied(DeniedFirstRunSecret)

  // Live org rename is reflected immediately in the offer (not a stale snapshot).
  observation obsOfferAfterOrgRename200 =
    lastResponse == RespOk(Some({ name: ORG_NAME_RENAMED, role: OrgMember }))
      or lastResponse == RespOk(Some({ name: ORG_NAME_RENAMED, role: OrgAdmin }))

  // Exhausted invite reopened by raising num_invites returns 200 again.
  observation obsReopenedExhausted200 =
    lastAction == ActOk and match invitation {
      | Some(inv) => inv.numInvites == MAX_CAP and inv.uses == 1
      | None => false
    }

  // Raising num_invites on an unrevoked expired invite still yields 403.
  observation obsRaisedCapStillExpired403 =
    lastAction == ActDenied(DeniedExpired) and match invitation {
      | Some(inv) => inv.numInvites == MAX_CAP
      | None => false
    }

  // Advisory 200 did not reserve the invite: later revoked -> 403.
  observation obsAdvisoryRevokedAfterOk403 =
    sawOfferOk and lastAction == ActDenied(DeniedRevoked)

  // Missing HMAC config still returns 200 (while register/begin returns 503).
  observation obsUnconfiguredOk200 =
    configMissing and lastAction == ActOk

  // Swept invite after prior existence -> 403 (indistinguishable from unknown).
  observation obsSweptDenied403 =
    lastAction == ActDenied(DeniedSwept)
}
