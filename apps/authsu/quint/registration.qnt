// -*- mode: Bluespec; -*-
// Formal specification for Authsu passkey registration:
//   POST /api/register/begin
//   POST /api/register/finish
//
// Models the multi-batch SQL/D1 concurrency and failure surface decoupled from
// POST /api/first-run:
//   - InvFirstRun is treated purely as a normal admin invitation (active secret
//     + uses < numInvites; no NOT EXISTS (SELECT 1 FROM users), no FIRST_RUN_SECRET).
//   - Concurrent requests in REQ_IDS = {"r1", "r2"} advance through unified
//     request phases (PhaseIdle -> PhaseBeginAwaitRead / PhaseFinishAwaitRead ->
//     PhaseFinishAwaitWrite) with live clock evaluation at every batch boundary
//     and unified fault injection via failRegistrationStep.
//   - step() contains strictly stateful, concurrent, and clock-driven actions.
//     Stateless rejections (not_configured, bad input, bad credential, forged/
//     tampered/over-TTL challenge, 405, 415, 413, unknown invitation type 500)
//     live as standalone actions outside step() for unit/property tests.

module registration {
  type Option[a] = Some(a) | None

  type ReqId = str
  type Token = str
  type Time = int
  type InvId = int
  type Handle = int
  type UserId = int
  type OrgId = int
  type CredRowId = int
  type AuditId = int
  type CredId = int
  type PubKey = int

  type InvType = InvFirstRun | InvAdmin | InvMember
  type PlatformRole = RoleAdmin | RoleMember
  type OrgRole = OrgAdmin | OrgMember
  type OrgKind = | OrgStandard

  type OrgName =
    | OrgNameDefault(str)
    | OrgNameCustom(str)

  type BoundOrg = { orgId: OrgId, orgRole: OrgRole }

  type Invitation = {
    id: InvId,
    invType: InvType,
    numInvites: int,
    uses: int,
    expiresAt: Time,
    revokedAt: Option[Time],
    boundOrg: Option[BoundOrg],
  }

  type CeremonyAD = {
    token: Token,
    name: str,
    email: str,
    orgName: Option[str],
  }

  type Challenge = {
    handle: Handle,
    ad: CeremonyAD,
    expires: Time,
    signed: bool,
  }

  type Org = { id: OrgId, kind: OrgKind, name: OrgName }

  type User = {
    id: UserId,
    role: PlatformRole,
    name: str,
    email: str,
    handle: Handle,
    orgId: OrgId,
    orgRole: OrgRole,
    firstCredId: CredRowId,
    auditId: AuditId,
    isPersonalOrg: bool,
    originOrgName: Option[str],
  }

  type Credential = { id: CredRowId, userId: UserId, credId: CredId, pubKey: PubKey }
  type AuditEvent = { id: AuditId, secretId: InvId, userId: UserId, credentialKind: str }
  type OrgAdminRow = { orgId: OrgId, userId: UserId }
  type PendingKind = PendingUserKind | PendingOrgKind
  type PendingEntry = { kind: PendingKind, subjectId: int }

  type Db = {
    invitations: Token -> Option[Invitation],
    orgs: OrgId -> Org,
    users: UserId -> User,
    orgAdmins: Set[OrgAdminRow],
    credentials: CredRowId -> Credential,
    auditEvents: AuditId -> AuditEvent,
    profilePending: Set[PendingEntry],
    sessions: Set[UserId],
  }

  type ConfigState = ConfigOk | ConfigMissing

  type FaultKind =
    | FaultUnavailable
    | FaultDefective

  type BeginCtx = { ad: CeremonyAD }
  type FinishCtx = { ad: CeremonyAD, handle: Handle, credId: CredId, pubKey: PubKey }
  type FinishWriteCtx = {
    ad: CeremonyAD,
    handle: Handle,
    credId: CredId,
    pubKey: PubKey,
    invType: InvType,
    role: PlatformRole,
  }

  type RequestPhase =
    | PhaseIdle
    | PhaseBeginAwaitRead(BeginCtx)
    | PhaseFinishAwaitRead(FinishCtx)
    | PhaseFinishAwaitWrite(FinishWriteCtx)

  type ErrCode =
    | ErrNotConfigured
    | ErrBadInput
    | ErrInvalidChallenge
    | ErrInvalidCredential
    | ErrRegistrationDenied
    | ErrInvitationCheckFailed
    | ErrAcceptFailed
    | ErrMethodNotAllowed
    | ErrUnsupportedMediaType
    | ErrBodyTooLarge
    | ErrInternal

  type ConflictReason =
    | ConflictSwept
    | ConflictExpired
    | ConflictRevoked
    | ConflictExhausted
    | ConflictTypeChanged
    | ConflictDuplicateKey

  type CreatedInfo = {
    invType: InvType,
    isPersonalOrg: bool,
    hadFutureRevoke: bool,
  }

  type AccountSummary = { userId: UserId, orgId: OrgId, role: PlatformRole, orgRole: OrgRole }

  type Response =
    | RespNone
    | RespBeginOk(Challenge)
    | RespFinishCreated(AccountSummary)
    | RespErr({ status: int, code: ErrCode })

  type LastAction =
    | ActNone
    | ActStep
    | ActBeginOk
    | ActBeginDenied
    | ActFinishReadDenied
    | ActFinishWriteCreated(CreatedInfo)
    | ActFinishWriteConflict(ConflictReason)
    | ActFinishExpiredChallenge
    | ActFailRead
    | ActFailWrite
    | ActFailDefective
    | ActStatelessReject

  type CallerProfile = { name: str, email: str, orgName: Option[str] }
  type KeyPair = { credId: CredId, pubKey: PubKey }

  pure val REQ_IDS: Set[ReqId] = Set("r1", "r2")
  pure val TOKENS: Set[Token] = Set("tok_1", "tok_2")
  pure val STEP_TOKEN: Token = "tok_1"

  pure val INV_TTL: Time = 2
  pure val CHALLENGE_TTL: Time = 1
  pure val MAX_TIME: Time = 2
  pure val MAX_INV_CREATES: int = 2
  pure val MAX_HANDLES: int = 2

  pure val REVOKE_DELAYS: Set[Time] = Set(0, 1)
  pure val ALL_FAULTS: Set[FaultKind] = Set(FaultUnavailable, FaultDefective)
  pure val ALL_ORG_ROLES: Set[OrgRole] = Set(OrgMember, OrgAdmin)

  pure val ALICE: CallerProfile = { name: "Alice", email: "alice@example.com", orgName: None }
  pure val BOB: CallerProfile = { name: "Bob", email: "alice@example.com", orgName: Some("Acme") }

  pure val PAIR_A: KeyPair = { credId: 100, pubKey: 200 }
  pure val PAIR_B: KeyPair = { credId: 101, pubKey: 201 }
  pure val PAIR_DUP_CRED: KeyPair = { credId: 100, pubKey: 201 }
  pure val PAIR_DUP_KEY: KeyPair = { credId: 101, pubKey: 200 }

  var db: Db
  var clock: Time
  var configState: ConfigState
  var requests: ReqId -> RequestPhase
  var issuedChallenges: Handle -> Challenge
  var nextInvId: InvId
  var nextHandle: Handle
  var nextUserId: UserId
  var activeInvUses: int
  var sweptUses: int
  var userCount: int
  var lastAction: LastAction
  var lastResponse: Response
  var lastDbMutated: bool

  pure def roleForInvitation(t: InvType): PlatformRole =
    match t {
      | InvFirstRun => RoleAdmin
      | InvAdmin => RoleAdmin
      | InvMember => RoleMember
    }

  pure def isExpiredAt(inv: Invitation, now: Time): bool =
    inv.expiresAt <= now

  pure def isRevokedAt(inv: Invitation, now: Time): bool =
    match inv.revokedAt {
      | None => false
      | Some(t) => t <= now
    }

  pure def hasFutureRevoke(inv: Invitation, now: Time): bool =
    match inv.revokedAt {
      | None => false
      | Some(t) => t > now
    }

  pure def isSecretActive(inv: Invitation, now: Time): bool =
    not(isExpiredAt(inv, now)) and not(isRevokedAt(inv, now))

  pure def isRedeemableInv(inv: Invitation, now: Time): bool =
    isSecretActive(inv, now) and inv.uses < inv.numInvites

  pure def isRedeemable(d: Db, tok: Token, now: Time): bool =
    if (not(tok.in(TOKENS))) false
    else match d.invitations.get(tok) {
      | None => false
      | Some(inv) => isRedeemableInv(inv, now)
    }

  pure def canOpenChallenge(ch: Challenge, ad: CeremonyAD, now: Time): bool = and {
    ch.signed,
    ch.ad == ad,
    now < ch.expires,
    ch.expires <= now + CHALLENGE_TTL,
  }

  pure def expectedPersonalOrgName(userName: str, customOrg: Option[str]): OrgName =
    match customOrg {
      | None => OrgNameDefault(userName)
      | Some(c) => OrgNameCustom(c)
    }

  pure def areKeysUnique(d: Db, h: Handle, cid: CredId, pk: PubKey): bool = and {
    d.users.keys().forall(uid => d.users.get(uid).handle != h),
    d.credentials.keys().forall(k => d.credentials.get(k).credId != cid),
    d.credentials.keys().forall(k => d.credentials.get(k).pubKey != pk),
  }

  pure def credIdInUse(d: Db, cid: CredId): bool =
    d.credentials.keys().exists(k => d.credentials.get(k).credId == cid)

  pure def invUsesAt(d: Db, tok: Token): int =
    match d.invitations.get(tok) {
      | None => 0
      | Some(inv) => inv.uses
    }

  pure def isBeginPhase(p: RequestPhase): bool =
    match p {
      | PhaseBeginAwaitRead(_) => true
      | _ => false
    }

  pure def isWritePhase(p: RequestPhase): bool =
    match p {
      | PhaseFinishAwaitWrite(_) => true
      | _ => false
    }

  pure def inFlightBeginCount(reqs: ReqId -> RequestPhase): int =
    (if (isBeginPhase(reqs.get("r1"))) 1 else 0) +
    (if (isBeginPhase(reqs.get("r2"))) 1 else 0)

  pure def makeAD(tok: Token, caller: CallerProfile): CeremonyAD = {
    token: tok,
    name: caller.name,
    email: caller.email,
    orgName: caller.orgName,
  }

  // Deterministic caller per handle & invitation type:
  // - Handle 1 on InvFirstRun/InvAdmin uses ALICE (default personal org name)
  // - Handle 1 on InvMember uses BOB (custom personal org name)
  // - Handle 2 alternates to the other profile (sharing email "alice@example.com"
  //   to verify duplicate emails are allowed and custom orgName is ignored on org-bound).
  pure def callerForBegin(d: Db, tok: Token, handleSlot: Handle): CallerProfile =
    match d.invitations.get(tok) {
      | Some(inv) =>
        if (inv.boundOrg != None) BOB
        else if (inv.invType == InvMember)
          if (handleSlot == 1) BOB else ALICE
        else
          if (handleSlot == 1) ALICE else BOB
      | None => ALICE
    }

  pure def faultResponse(p: RequestPhase, fault: FaultKind): { status: int, code: ErrCode } =
    match fault {
      | FaultDefective => { status: 500, code: ErrInternal }
      | FaultUnavailable =>
        match p {
          | PhaseFinishAwaitWrite(_) => { status: 503, code: ErrAcceptFailed }
          | _ => { status: 503, code: ErrInvitationCheckFailed }
        }
    }

  pure def classifyConflict(d: Db, ctx: FinishWriteCtx, now: Time): ConflictReason =
    match d.invitations.get(ctx.ad.token) {
      | None => ConflictSwept
      | Some(inv) =>
        if (isExpiredAt(inv, now))
          ConflictExpired
        else if (isRevokedAt(inv, now))
          ConflictRevoked
        else if (inv.invType != ctx.invType)
          ConflictTypeChanged
        else if (inv.uses >= inv.numInvites and areKeysUnique(d, ctx.handle, ctx.credId, ctx.pubKey))
          ConflictExhausted
        else
          ConflictDuplicateKey
    }

  pure def keyPairsFor(d: Db, rid: ReqId): Set[KeyPair] =
    if (rid == "r1" and d.users == Map())
      Set(PAIR_A)
    else if (d.users == Map() or credIdInUse(d, PAIR_A.credId))
      Set(PAIR_B, PAIR_DUP_CRED, PAIR_DUP_KEY)
    else
      Set(PAIR_A, PAIR_DUP_CRED, PAIR_DUP_KEY)

  // ---------------------------------------------------------------------------
  // Safety & Inductive Frame Invariants
  // ---------------------------------------------------------------------------

  invariant invitationUsesWithinBounds = and {
    TOKENS.forall(tok =>
      match db.invitations.get(tok) {
        | None => true
        | Some(inv) => and {
            inv.uses >= 0,
            inv.uses <= inv.numInvites,
            inv.numInvites >= 1,
            match inv.boundOrg {
              | None => true
              | Some(b) => b.orgId.in(db.orgs.keys()) and inv.invType != InvFirstRun
            },
          }
      }
    ),
    activeInvUses == invUsesAt(db, "tok_1") + invUsesAt(db, "tok_2"),
    sweptUses >= 0,
    userCount >= 0,
    userCount == activeInvUses + sweptUses,
  }

  invariant uniqueWebAuthnKeys = and {
    db.users.keys().forall(u1 =>
      db.users.keys().forall(u2 =>
        u1 != u2 implies db.users.get(u1).handle != db.users.get(u2).handle
      )
    ),
    db.credentials.keys().forall(c1 =>
      db.credentials.keys().forall(c2 =>
        c1 != c2 implies and {
          db.credentials.get(c1).credId != db.credentials.get(c2).credId,
          db.credentials.get(c1).pubKey != db.credentials.get(c2).pubKey,
        }
      )
    ),
  }

  invariant everyAccountIsComplete =
    db.users.keys().forall(uid => {
      val u = db.users.get(uid)
      and {
        u.id == uid,
        u.orgId.in(db.orgs.keys()),
        u.firstCredId.in(db.credentials.keys()),
        db.credentials.get(u.firstCredId).userId == uid,
        u.auditId.in(db.auditEvents.keys()),
        db.auditEvents.get(u.auditId).userId == uid,
        db.auditEvents.get(u.auditId).credentialKind == "invitation",
        { kind: PendingUserKind, subjectId: uid }.in(db.profilePending),
        if (u.isPersonalOrg) and {
          u.orgRole == OrgAdmin,
          { kind: PendingOrgKind, subjectId: u.orgId }.in(db.profilePending),
        } else true,
        { orgId: u.orgId, userId: uid }.in(db.orgAdmins) == (u.orgRole == OrgAdmin),
      }
    })

  invariant personalOrgNameMatchesChoice =
    db.users.keys().forall(uid => {
      val u = db.users.get(uid)
      u.isPersonalOrg implies and {
        db.orgs.get(u.orgId).kind == OrgStandard,
        db.orgs.get(u.orgId).name == expectedPersonalOrgName(u.name, u.originOrgName),
      }
    })

  invariant noOrphanRows = and {
    db.credentials.keys().forall(cid => db.credentials.get(cid).userId.in(db.users.keys())),
    db.auditEvents.keys().forall(aid => db.auditEvents.get(aid).userId.in(db.users.keys())),
    db.orgAdmins.forall(row => and {
      row.orgId.in(db.orgs.keys()),
      row.userId.in(db.users.keys()),
      db.users.get(row.userId).orgId == row.orgId,
      db.users.get(row.userId).orgRole == OrgAdmin,
    }),
    db.profilePending.forall(entry =>
      match entry.kind {
        | PendingUserKind => entry.subjectId.in(db.users.keys())
        | PendingOrgKind => entry.subjectId.in(db.orgs.keys())
      }
    ),
  }

  invariant registrationCreatesNoSession =
    db.sessions == Set()

  invariant responseMatchesMutationContract =
    match lastResponse {
      | RespNone => true
      | RespBeginOk(ch) => and {
          lastAction == ActBeginOk,
          not(lastDbMutated),
          ch.handle.in(issuedChallenges.keys()),
          issuedChallenges.get(ch.handle) == ch,
        }
      | RespFinishCreated(acct) => and {
          match lastAction {
            | ActFinishWriteCreated(_) => true
            | _ => false
          },
          lastDbMutated,
          acct.userId.in(db.users.keys()),
          db.users.get(acct.userId).orgId == acct.orgId,
          db.users.get(acct.userId).role == acct.role,
          db.users.get(acct.userId).orgRole == acct.orgRole,
        }
      | RespErr(e) => and {
          not(lastDbMutated),
          match lastAction {
            | ActBeginDenied => e.status == 403 and e.code == ErrRegistrationDenied
            | ActFinishReadDenied => e.status == 403 and e.code == ErrRegistrationDenied
            | ActFinishWriteConflict(_) => e.status == 409 and e.code == ErrAcceptFailed
            | ActFinishExpiredChallenge => e.status == 400 and e.code == ErrInvalidChallenge
            | ActFailRead => e.status == 503 and e.code == ErrInvitationCheckFailed
            | ActFailWrite => e.status == 503 and e.code == ErrAcceptFailed
            | ActFailDefective => e.status == 500 and e.code == ErrInternal
            | ActStatelessReject => true
            | _ => false
          },
        }
    }

  invariant idAllocatorBounds = and {
    clock >= 0,
    nextInvId >= 1,
    nextHandle >= 1,
    nextUserId >= 1,
    userCount == nextUserId - 1,
    db.invitations.keys() == TOKENS,
    TOKENS.forall(tok =>
      match db.invitations.get(tok) {
        | None => true
        | Some(inv) => inv.id >= 1 and inv.id < nextInvId
      }
    ),
    issuedChallenges.keys().forall(h => h >= 1 and h < nextHandle),
    db.users.keys().forall(uid => and {
      uid >= 1,
      uid < nextUserId,
      db.users.get(uid).handle >= 1,
      db.users.get(uid).handle < nextHandle,
    }),
    db.orgs.keys().forall(oid => oid >= 1 and oid < nextUserId),
    db.credentials.keys().forall(cid => cid >= 1 and cid < nextUserId),
    db.auditEvents.keys().forall(aid => aid >= 1 and aid < nextUserId),
  }

  invariant inFlightPhaseConsistency = and {
    requests.keys() == REQ_IDS,
    REQ_IDS.forall(rid =>
      match requests.get(rid) {
        | PhaseIdle => true
        | PhaseBeginAwaitRead(ctx) => ctx.ad.token.in(TOKENS)
        | PhaseFinishAwaitRead(ctx) => and {
            ctx.ad.token.in(TOKENS),
            ctx.handle.in(issuedChallenges.keys()),
            issuedChallenges.get(ctx.handle).ad == ctx.ad,
          }
        | PhaseFinishAwaitWrite(ctx) => and {
            ctx.ad.token.in(TOKENS),
            ctx.handle.in(issuedChallenges.keys()),
            issuedChallenges.get(ctx.handle).ad == ctx.ad,
            ctx.role == roleForInvitation(ctx.invType),
          }
      }
    ),
  }

  invariant issuedChallengesValid =
    issuedChallenges.keys().forall(h => {
      val ch = issuedChallenges.get(h)
      and {
        ch.handle == h,
        ch.signed,
        ch.ad.token.in(TOKENS),
        ch.expires >= CHALLENGE_TTL,
        ch.expires <= clock + CHALLENGE_TTL,
      }
    })

  val allInvariants = and {
    invitationUsesWithinBounds,
    uniqueWebAuthnKeys,
    everyAccountIsComplete,
    personalOrgNameMatchesChoice,
    noOrphanRows,
    registrationCreatesNoSession,
    responseMatchesMutationContract,
    idAllocatorBounds,
    inFlightPhaseConsistency,
    issuedChallengesValid,
  }

  // ---------------------------------------------------------------------------
  // Initial State & Helpers
  // ---------------------------------------------------------------------------

  action init = all {
    db' = {
      invitations: TOKENS.mapBy(_ => None),
      orgs: Map(),
      users: Map(),
      orgAdmins: Set(),
      credentials: Map(),
      auditEvents: Map(),
      profilePending: Set(),
      sessions: Set(),
    },
    clock' = 0,
    configState' = ConfigOk,
    requests' = REQ_IDS.mapBy(_ => PhaseIdle),
    issuedChallenges' = Map(),
    nextInvId' = 1,
    nextHandle' = 1,
    nextUserId' = 1,
    activeInvUses' = 0,
    sweptUses' = 0,
    userCount' = 0,
    lastAction' = ActNone,
    lastResponse' = RespNone,
    lastDbMutated' = false,
  }

  action noop: bool = all {
    false,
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

  // ---------------------------------------------------------------------------
  // Stateful Protocol & Environment Actions
  // ---------------------------------------------------------------------------

  action createInvitation(
    tok: Token,
    invType: InvType,
    numInvites: int,
    ttl: Time,
    boundOrg: Option[BoundOrg]
  ): bool = all {
    tok.in(TOKENS),
    db.invitations.get(tok) == None,
    numInvites >= 1,
    ttl >= 1,
    match boundOrg {
      | None => true
      | Some(b) => b.orgId.in(db.orgs.keys()) and invType != InvFirstRun
    },
    db' = {
      ...db,
      invitations: db.invitations.set(tok, Some({
        id: nextInvId,
        invType: invType,
        numInvites: numInvites,
        uses: 0,
        expiresAt: clock + ttl,
        revokedAt: None,
        boundOrg: boundOrg,
      })),
    },
    nextInvId' = nextInvId + 1,
    lastAction' = ActStep,
    lastResponse' = RespNone,
    lastDbMutated' = true,
    clock' = clock,
    configState' = configState,
    requests' = requests,
    issuedChallenges' = issuedChallenges,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  action revokeInvitation(tok: Token, delay: Time): bool = all {
    tok.in(TOKENS),
    delay >= 0,
    match db.invitations.get(tok) {
      | None => noop
      | Some(inv) => all {
          db' = {
            ...db,
            invitations: db.invitations.set(tok, Some({ ...inv, revokedAt: Some(clock + delay) })),
          },
          lastAction' = ActStep,
          lastResponse' = RespNone,
          lastDbMutated' = true,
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
        }
    },
  }

  action sweepInvitation(tok: Token): bool = all {
    tok.in(TOKENS),
    match db.invitations.get(tok) {
      | None => noop
      | Some(inv) => all {
          db' = { ...db, invitations: db.invitations.set(tok, None) },
          activeInvUses' = activeInvUses - inv.uses,
          sweptUses' = sweptUses + inv.uses,
          lastAction' = ActStep,
          lastResponse' = RespNone,
          lastDbMutated' = true,
          clock' = clock,
          configState' = configState,
          requests' = requests,
          issuedChallenges' = issuedChallenges,
          nextInvId' = nextInvId,
          nextHandle' = nextHandle,
          nextUserId' = nextUserId,
          userCount' = userCount,
        }
    },
  }

  action advanceClock: bool = all {
    clock' = clock + 1,
    lastAction' = ActStep,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    db' = db,
    configState' = configState,
    requests' = requests,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  action startBegin(rid: ReqId, ad: CeremonyAD): bool = all {
    rid.in(REQ_IDS),
    ad.token.in(TOKENS),
    configState == ConfigOk,
    requests.get(rid) == PhaseIdle,
    requests' = requests.set(rid, PhaseBeginAwaitRead({ ad: ad })),
    lastAction' = ActStep,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    db' = db,
    clock' = clock,
    configState' = configState,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  action finishBeginRead(rid: ReqId): bool = all {
    rid.in(REQ_IDS),
    match requests.get(rid) {
      | PhaseBeginAwaitRead(ctx) =>
        if (isRedeemable(db, ctx.ad.token, clock)) {
          val ch = { handle: nextHandle, ad: ctx.ad, expires: clock + CHALLENGE_TTL, signed: true }
          all {
            requests' = requests.set(rid, PhaseIdle),
            issuedChallenges' = issuedChallenges.put(ch.handle, ch),
            nextHandle' = nextHandle + 1,
            lastAction' = ActBeginOk,
            lastResponse' = RespBeginOk(ch),
            lastDbMutated' = false,
            db' = db,
            clock' = clock,
            configState' = configState,
            nextInvId' = nextInvId,
            nextUserId' = nextUserId,
            activeInvUses' = activeInvUses,
            sweptUses' = sweptUses,
            userCount' = userCount,
          }
        } else all {
          requests' = requests.set(rid, PhaseIdle),
          lastAction' = ActBeginDenied,
          lastResponse' = RespErr({ status: 403, code: ErrRegistrationDenied }),
          lastDbMutated' = false,
          db' = db,
          clock' = clock,
          configState' = configState,
          issuedChallenges' = issuedChallenges,
          nextInvId' = nextInvId,
          nextHandle' = nextHandle,
          nextUserId' = nextUserId,
          activeInvUses' = activeInvUses,
          sweptUses' = sweptUses,
          userCount' = userCount,
        }
      | _ => noop
    },
  }

  action startFinish(rid: ReqId, ch: Challenge, credId: CredId, pubKey: PubKey): bool = all {
    rid.in(REQ_IDS),
    configState == ConfigOk,
    requests.get(rid) == PhaseIdle,
    ch.handle.in(issuedChallenges.keys()),
    issuedChallenges.get(ch.handle) == ch,
    canOpenChallenge(ch, ch.ad, clock),
    requests' = requests.set(rid, PhaseFinishAwaitRead({
      ad: ch.ad, handle: ch.handle, credId: credId, pubKey: pubKey,
    })),
    lastAction' = ActStep,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    db' = db,
    clock' = clock,
    configState' = configState,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  action finishFinishRead(rid: ReqId): bool = all {
    rid.in(REQ_IDS),
    match requests.get(rid) {
      | PhaseFinishAwaitRead(ctx) =>
        match db.invitations.get(ctx.ad.token) {
          | Some(inv) =>
            if (isRedeemableInv(inv, clock)) all {
              requests' = requests.set(rid, PhaseFinishAwaitWrite({
                ad: ctx.ad, handle: ctx.handle, credId: ctx.credId, pubKey: ctx.pubKey,
                invType: inv.invType, role: roleForInvitation(inv.invType),
              })),
              lastAction' = ActStep,
              lastResponse' = RespNone,
              lastDbMutated' = false,
              db' = db,
              clock' = clock,
              configState' = configState,
              issuedChallenges' = issuedChallenges,
              nextInvId' = nextInvId,
              nextHandle' = nextHandle,
              nextUserId' = nextUserId,
              activeInvUses' = activeInvUses,
              sweptUses' = sweptUses,
              userCount' = userCount,
            } else all {
              requests' = requests.set(rid, PhaseIdle),
              lastAction' = ActFinishReadDenied,
              lastResponse' = RespErr({ status: 403, code: ErrRegistrationDenied }),
              lastDbMutated' = false,
              db' = db,
              clock' = clock,
              configState' = configState,
              issuedChallenges' = issuedChallenges,
              nextInvId' = nextInvId,
              nextHandle' = nextHandle,
              nextUserId' = nextUserId,
              activeInvUses' = activeInvUses,
              sweptUses' = sweptUses,
              userCount' = userCount,
            }
          | None => all {
              requests' = requests.set(rid, PhaseIdle),
              lastAction' = ActFinishReadDenied,
              lastResponse' = RespErr({ status: 403, code: ErrRegistrationDenied }),
              lastDbMutated' = false,
              db' = db,
              clock' = clock,
              configState' = configState,
              issuedChallenges' = issuedChallenges,
              nextInvId' = nextInvId,
              nextHandle' = nextHandle,
              nextUserId' = nextUserId,
              activeInvUses' = activeInvUses,
              sweptUses' = sweptUses,
              userCount' = userCount,
            }
        }
      | _ => noop
    },
  }

  action finishFinishWrite(rid: ReqId): bool = all {
    rid.in(REQ_IDS),
    match requests.get(rid) {
      | PhaseFinishAwaitWrite(ctx) =>
        match db.invitations.get(ctx.ad.token) {
          | Some(inv) =>
            if (and {
              isRedeemableInv(inv, clock),
              inv.invType == ctx.invType,
              areKeysUnique(db, ctx.handle, ctx.credId, ctx.pubKey),
            }) {
              val uid = nextUserId
              val isPersonal = inv.boundOrg == None
              val targetOrgId = match inv.boundOrg {
                | None => uid
                | Some(b) => b.orgId
              }
              val targetOrgRole = match inv.boundOrg {
                | None => OrgAdmin
                | Some(b) => b.orgRole
              }
              val nextOrgs = match inv.boundOrg {
                | None => db.orgs.put(uid, {
                    id: uid,
                    kind: OrgStandard,
                    name: expectedPersonalOrgName(ctx.ad.name, ctx.ad.orgName),
                  })
                | Some(_) => db.orgs
              }
              val nextOrgAdmins =
                if (targetOrgRole == OrgAdmin)
                  db.orgAdmins.union(Set({ orgId: targetOrgId, userId: uid }))
                else
                  db.orgAdmins
              val nextPending =
                if (isPersonal)
                  db.profilePending.union(Set(
                    { kind: PendingUserKind, subjectId: uid },
                    { kind: PendingOrgKind, subjectId: uid }
                  ))
                else
                  db.profilePending.union(Set({ kind: PendingUserKind, subjectId: uid }))
              all {
                db' = {
                  ...db,
                  invitations: db.invitations.set(ctx.ad.token, Some({ ...inv, uses: inv.uses + 1 })),
                  orgs: nextOrgs,
                  users: db.users.put(uid, {
                    id: uid,
                    role: ctx.role,
                    name: ctx.ad.name,
                    email: ctx.ad.email,
                    handle: ctx.handle,
                    orgId: targetOrgId,
                    orgRole: targetOrgRole,
                    firstCredId: uid,
                    auditId: uid,
                    isPersonalOrg: isPersonal,
                    originOrgName: ctx.ad.orgName,
                  }),
                  orgAdmins: nextOrgAdmins,
                  credentials: db.credentials.put(uid, {
                    id: uid, userId: uid, credId: ctx.credId, pubKey: ctx.pubKey,
                  }),
                  auditEvents: db.auditEvents.put(uid, {
                    id: uid, secretId: inv.id, userId: uid, credentialKind: "invitation",
                  }),
                  profilePending: nextPending,
                },
                requests' = requests.set(rid, PhaseIdle),
                nextUserId' = nextUserId + 1,
                activeInvUses' = activeInvUses + 1,
                userCount' = userCount + 1,
                lastAction' = ActFinishWriteCreated({
                  invType: inv.invType,
                  isPersonalOrg: isPersonal,
                  hadFutureRevoke: hasFutureRevoke(inv, clock),
                }),
                lastResponse' = RespFinishCreated({
                  userId: uid, orgId: targetOrgId, role: ctx.role, orgRole: targetOrgRole,
                }),
                lastDbMutated' = true,
                clock' = clock,
                configState' = configState,
                issuedChallenges' = issuedChallenges,
                nextInvId' = nextInvId,
                nextHandle' = nextHandle,
                sweptUses' = sweptUses,
              }
            } else all {
              requests' = requests.set(rid, PhaseIdle),
              lastAction' = ActFinishWriteConflict(classifyConflict(db, ctx, clock)),
              lastResponse' = RespErr({ status: 409, code: ErrAcceptFailed }),
              lastDbMutated' = false,
              db' = db,
              clock' = clock,
              configState' = configState,
              issuedChallenges' = issuedChallenges,
              nextInvId' = nextInvId,
              nextHandle' = nextHandle,
              nextUserId' = nextUserId,
              activeInvUses' = activeInvUses,
              sweptUses' = sweptUses,
              userCount' = userCount,
            }
          | None => all {
              requests' = requests.set(rid, PhaseIdle),
              lastAction' = ActFinishWriteConflict(ConflictSwept),
              lastResponse' = RespErr({ status: 409, code: ErrAcceptFailed }),
              lastDbMutated' = false,
              db' = db,
              clock' = clock,
              configState' = configState,
              issuedChallenges' = issuedChallenges,
              nextInvId' = nextInvId,
              nextHandle' = nextHandle,
              nextUserId' = nextUserId,
              activeInvUses' = activeInvUses,
              sweptUses' = sweptUses,
              userCount' = userCount,
            }
        }
      | _ => noop
    },
  }

  action finishExpiredChallenge(ch: Challenge): bool = all {
    configState == ConfigOk,
    ch.handle.in(issuedChallenges.keys()),
    issuedChallenges.get(ch.handle) == ch,
    clock >= ch.expires,
    lastAction' = ActFinishExpiredChallenge,
    lastResponse' = RespErr({ status: 400, code: ErrInvalidChallenge }),
    lastDbMutated' = false,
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
  }

  action failRegistrationStep(rid: ReqId, fault: FaultKind): bool = all {
    rid.in(REQ_IDS),
    requests.get(rid) != PhaseIdle,
    requests' = requests.set(rid, PhaseIdle),
    lastAction' = match fault {
      | FaultDefective => ActFailDefective
      | FaultUnavailable => if (isWritePhase(requests.get(rid))) ActFailWrite else ActFailRead
    },
    lastResponse' = RespErr(faultResponse(requests.get(rid), fault)),
    lastDbMutated' = false,
    db' = db,
    clock' = clock,
    configState' = configState,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  // ---------------------------------------------------------------------------
  // Transition Relation (strictly stateful, concurrent, and clock-driven)
  // ---------------------------------------------------------------------------

  action step = any {
    // 1a. Create initial personal invitation (InvFirstRun/1, InvAdmin/1, or InvMember/2).
    {
      nondet spec = Set(
        { invType: InvFirstRun, numInvites: 1 },
        { invType: InvAdmin, numInvites: 1 },
        { invType: InvMember, numInvites: 2 }
      ).oneOf()
      all {
        nextInvId == 1,
        createInvitation(STEP_TOKEN, spec.invType, spec.numInvites, INV_TTL, None),
      }
    },
    // 1b. Create second personal InvFirstRun invitation after an existing user (proves decoupling).
    {
      all {
        nextInvId == 2,
        userCount == 1,
        clock == 0,
        lastAction == ActStep,
        nextHandle <= MAX_HANDLES,
        requests.get("r1") == PhaseIdle,
        requests.get("r2") == PhaseIdle,
        1.in(db.users.keys()),
        db.users.get(1).role == RoleAdmin,
        createInvitation(STEP_TOKEN, InvFirstRun, 1, INV_TTL, None),
      }
    },
    // 1c. Create second org-bound invitation targeting an existing org (OrgMember or OrgAdmin).
    {
      all {
        nextInvId == 2,
        userCount == 1,
        clock == 0,
        lastAction == ActStep,
        nextHandle <= MAX_HANDLES,
        requests.get("r1") == PhaseIdle,
        requests.get("r2") == PhaseIdle,
        1.in(db.users.keys()),
        db.users.get(1).role == RoleAdmin,
        db.orgs.keys() != Set(),
        nondet oid = db.orgs.keys().oneOf()
        nondet orgRole = ALL_ORG_ROLES.oneOf()
        createInvitation(
          STEP_TOKEN,
          InvMember,
          1,
          INV_TTL,
          Some({ orgId: oid, orgRole: orgRole })
        )
      }
    },
    // 2a. Start POST /api/register/begin on a redeemable invitation.
    {
      nondet rid = REQ_IDS.oneOf()
      val slot = nextHandle + inFlightBeginCount(requests)
      all {
        isRedeemable(db, STEP_TOKEN, clock),
        slot <= MAX_HANDLES,
        rid == "r1" or (userCount == 0 and requests.get("r1") != PhaseIdle),
        startBegin(rid, makeAD(STEP_TOKEN, callerForBegin(db, STEP_TOKEN, slot))),
      }
    },
    // 2b. Start POST /api/register/begin against an absent invitation on empty DB (403 / 503 / 500).
    {
      all {
        db.invitations.get(STEP_TOKEN) == None,
        db.users == Map(),
        issuedChallenges == Map(),
        clock == 0,
        requests.get("r1") == PhaseIdle,
        requests.get("r2") == PhaseIdle,
        startBegin("r1", makeAD(STEP_TOKEN, ALICE)),
      }
    },
    // 3. Complete POST /api/register/begin DB read against live clock.
    {
      nondet rid = REQ_IDS.oneOf()
      finishBeginRead(rid)
    },
    // 4a. Start POST /api/register/finish while invitation is redeemable.
    {
      all {
        isRedeemable(db, STEP_TOKEN, clock),
        issuedChallenges.keys() != Set(),
        nondet rid = REQ_IDS.oneOf()
        nondet h = issuedChallenges.keys().oneOf()
        nondet kp = keyPairsFor(db, rid).oneOf()
        all {
          rid == "r1" or (userCount == 0 and requests.get("r1") != PhaseIdle),
          startFinish(rid, issuedChallenges.get(h), kp.credId, kp.pubKey),
        }
      }
    },
    // 4b. Start POST /api/register/finish after invitation is no longer redeemable (403 path).
    {
      all {
        not(isRedeemable(db, STEP_TOKEN, clock)),
        requests.get("r1") == PhaseIdle,
        requests.get("r2") == PhaseIdle,
        issuedChallenges.keys() != Set(),
        nondet h = issuedChallenges.keys().oneOf()
        startFinish("r1", issuedChallenges.get(h), PAIR_A.credId, PAIR_A.pubKey)
      }
    },
    // 5. Complete POST /api/register/finish Batch #1 (invitation check).
    {
      nondet rid = REQ_IDS.oneOf()
      finishFinishRead(rid)
    },
    // 6. Complete POST /api/register/finish Batch #2 (atomic write or 409 rollback).
    {
      nondet rid = REQ_IDS.oneOf()
      finishFinishWrite(rid)
    },
    // 7. Reject an expired issued challenge with 400 invalid_challenge.
    {
      all {
        requests.get("r1") == PhaseIdle,
        requests.get("r2") == PhaseIdle,
        lastAction != ActFinishExpiredChallenge,
        issuedChallenges.keys() != Set(),
        nondet h = issuedChallenges.keys().oneOf()
        finishExpiredChallenge(issuedChallenges.get(h))
      }
    },
    // 8. Environment & fault interference (grouped so random simulation balances
    //    forward protocol progression against faults, revokes, sweeps, and ticks;
    //    identical transition relation for exhaustive Veil verification).
    any {
      // 8a. Inject FaultUnavailable (503) or FaultDefective (500) on any in-flight step.
      {
        nondet rid = REQ_IDS.oneOf()
        nondet fault = ALL_FAULTS.oneOf()
        failRegistrationStep(rid, fault)
      },
      // 8b. Revoke invitation immediately (0) or strictly before expiry (> 0).
      {
        nondet delay = REVOKE_DELAYS.oneOf()
        match db.invitations.get(STEP_TOKEN) {
          | None => noop
          | Some(inv) => all {
              inv.revokedAt == None,
              delay == 0 or clock + delay < inv.expiresAt,
              revokeInvitation(STEP_TOKEN, delay),
            }
        }
      },
      // 8c. Sweep invitation after use, inactivity, or while a request is in-flight.
      {
        match db.invitations.get(STEP_TOKEN) {
          | None => noop
          | Some(inv) => all {
              inv.uses > 0 or not(isSecretActive(inv, clock)) or requests.get("r1") != PhaseIdle,
              sweepInvitation(STEP_TOKEN),
            }
        }
      },
      // 8d. Advance live wall clock while an invitation or challenge exists.
      {
        all {
          clock < MAX_TIME,
          db.invitations.get(STEP_TOKEN) != None or issuedChallenges != Map(),
          advanceClock,
        }
      },
    },
  }

  // ---------------------------------------------------------------------------
  // Standalone Stateless Rejections & Test Helpers (outside step())
  // ---------------------------------------------------------------------------

  action statelessReject(status: int, code: ErrCode): bool = all {
    lastAction' = ActStatelessReject,
    lastResponse' = RespErr({ status: status, code: code }),
    lastDbMutated' = false,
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
  }

  action setConfigState(cfg: ConfigState): bool = all {
    configState' = cfg,
    lastAction' = ActStep,
    lastResponse' = RespNone,
    lastDbMutated' = false,
    db' = db,
    clock' = clock,
    requests' = requests,
    issuedChallenges' = issuedChallenges,
    nextInvId' = nextInvId,
    nextHandle' = nextHandle,
    nextUserId' = nextUserId,
    activeInvUses' = activeInvUses,
    sweptUses' = sweptUses,
    userCount' = userCount,
  }

  action beginNotConfigured: bool = all {
    configState == ConfigMissing,
    statelessReject(503, ErrNotConfigured),
  }

  action finishNotConfigured: bool = all {
    configState == ConfigMissing,
    statelessReject(503, ErrNotConfigured),
  }

  action beginBadInput: bool = all {
    configState == ConfigOk,
    statelessReject(400, ErrBadInput),
  }

  action finishBadInput: bool = all {
    configState == ConfigOk,
    statelessReject(400, ErrBadInput),
  }

  action finishBadCredential: bool = all {
    configState == ConfigOk,
    statelessReject(400, ErrInvalidCredential),
  }

  action finishBadChallengeStateless(ch: Challenge, ad: CeremonyAD): bool = all {
    configState == ConfigOk,
    not(canOpenChallenge(ch, ad, clock)),
    not(ch.signed and ch.ad == ad and clock >= ch.expires and ch.expires <= clock + CHALLENGE_TTL),
    statelessReject(400, ErrInvalidChallenge),
  }

  action nonPostMethodRefused: bool =
    statelessReject(405, ErrMethodNotAllowed)

  action wrongMediaTypeRefused: bool =
    statelessReject(415, ErrUnsupportedMediaType)

  action bodyTooLargeRefused: bool =
    statelessReject(413, ErrBodyTooLarge)

  action finishUnknownInvTypeDefect: bool = all {
    configState == ConfigOk,
    statelessReject(500, ErrInternal),
  }

  // ---------------------------------------------------------------------------
  // Observations (19 sharp, non-overlapping observations disambiguated by lastAction)
  // ---------------------------------------------------------------------------

  observation obsBeginOk200 =
    lastAction == ActBeginOk

  observation obsBeginDenied403 =
    lastAction == ActBeginDenied

  observation obsFinishReadDenied403 =
    lastAction == ActFinishReadDenied

  observation obsFinishExpiredChallenge400 =
    lastAction == ActFinishExpiredChallenge

  observation obsFirstRunRedeemed201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
          info.invType == InvFirstRun and not(info.hadFutureRevoke) and userCount == 1
      | _ => false
    }

  observation obsFirstRunAfterExistingUser201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
          info.invType == InvFirstRun and not(info.hadFutureRevoke) and userCount >= 2
      | _ => false
    }

  observation obsAdminPersonalDefaultOrg201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
        match lastResponse {
          | RespFinishCreated(acct) => and {
              info.invType == InvAdmin,
              info.isPersonalOrg,
              not(info.hadFutureRevoke),
              acct.userId.in(db.users.keys()),
              db.users.get(acct.userId).originOrgName == None,
            }
          | _ => false
        }
      | _ => false
    }

  observation obsMemberPersonalCustomOrg201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
        match lastResponse {
          | RespFinishCreated(acct) => and {
              info.invType == InvMember,
              info.isPersonalOrg,
              not(info.hadFutureRevoke),
              acct.userId.in(db.users.keys()),
              db.users.get(acct.userId).originOrgName != None,
            }
          | _ => false
        }
      | _ => false
    }

  observation obsOrgBoundMemberJoined201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
        match lastResponse {
          | RespFinishCreated(acct) =>
              not(info.isPersonalOrg) and not(info.hadFutureRevoke) and acct.orgRole == OrgMember
          | _ => false
        }
      | _ => false
    }

  observation obsOrgBoundAdminJoined201 =
    match lastAction {
      | ActFinishWriteCreated(info) =>
        match lastResponse {
          | RespFinishCreated(acct) =>
              not(info.isPersonalOrg) and not(info.hadFutureRevoke) and acct.orgRole == OrgAdmin
          | _ => false
        }
      | _ => false
    }

  observation obsFutureRevokeStillRedeemed201 =
    match lastAction {
      | ActFinishWriteCreated(info) => info.hadFutureRevoke
      | _ => false
    }

  observation obsFinishConflictExhausted409 =
    lastAction == ActFinishWriteConflict(ConflictExhausted)

  observation obsFinishConflictRevoked409 =
    lastAction == ActFinishWriteConflict(ConflictRevoked)

  observation obsFinishConflictExpired409 =
    lastAction == ActFinishWriteConflict(ConflictExpired)

  observation obsFinishConflictSwept409 =
    lastAction == ActFinishWriteConflict(ConflictSwept)

  observation obsFinishConflictKeyCollision409 =
    lastAction == ActFinishWriteConflict(ConflictDuplicateKey)

  observation obsFailReadUnavailable503 =
    lastAction == ActFailRead

  observation obsFailWriteUnavailable503 =
    lastAction == ActFailWrite

  observation obsStoreDefective500 =
    lastAction == ActFailDefective
}
