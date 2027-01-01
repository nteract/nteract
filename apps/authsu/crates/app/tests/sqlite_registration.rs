//! Real SQLite integration tests for registration `/begin` and `/finish`
//! against `migrations/0001_schema.sql`.

mod common;

use std::collections::HashMap;

use authsu_app::auth::HostCrypto;
use authsu_app::http::RequestMeta;
use authsu_app::input::{
    HostUnicode, InvitationToken, SECRET_FIRST_RUN, SECRET_HMAC, VAR_API_ORIGIN, VAR_UI_ORIGIN,
};
use authsu_app::outbox::DispatchTask;
use authsu_app::policy::registration::InvitationType;
use authsu_app::store::{
    NewAccount, RegisterAuditClient, Store, StoreError, SubjectKind, CODE_INVITATION_CHECK_REJECTED,
};
use authsu_app::{firstrun, handle_fetch, handle_fetch_with_tasks, registration};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use common::{
    assert_error, bind_org, block_on, open_schema_db, seed_invitation, seed_org, table_count,
    BytesBody, FixedClock, MapEnv, SeedInvitation, SqliteExec, TestResult, TEST_NOW,
};
use p256::ecdsa::SigningKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const FIRST_RUN_SECRET: &str = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
const MEMBER_INV_SECRET: &str = "susu_inv_edv2XbaMr24dSyI95lN8x7nAOloEjPObJbUYchtso2U";
const ADMIN_INV_SECRET: &str = "susu_inv_dFLNhvV0ciEeD06FuZjP7Ty-Og8cKv2K9NysZmJlzgw";
const HMAC_SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";
const UI_ORIGIN: &str = "https://app.susu.dev";
const API_ORIGIN: &str = "https://auth.susu.dev";

fn standard_env() -> MapEnv {
    MapEnv(HashMap::from([
        (SECRET_FIRST_RUN.to_owned(), FIRST_RUN_SECRET.to_owned()),
        (SECRET_HMAC.to_owned(), HMAC_SECRET.to_owned()),
        (VAR_API_ORIGIN.to_owned(), API_ORIGIN.to_owned()),
        (VAR_UI_ORIGIN.to_owned(), UI_ORIGIN.to_owned()),
    ]))
}

fn post_json(path: &str) -> RequestMeta {
    let mut req = common::post_json(path);
    req.cf_connecting_ip = Some("203.0.113.10".to_owned());
    req.cf_ipcountry = Some("US".to_owned());
    req.cf_ray = Some("abc123-SFO".to_owned());
    req.user_agent = Some("authsu-test/1".to_owned());
    req
}

fn encode_cose_es256(seed: u8) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let sk = SigningKey::from_bytes(&[seed; 32].into())?;
    let point = sk.verifying_key().to_encoded_point(false);
    let x = &point.x().ok_or("missing x")?[..];
    let y = &point.y().ok_or("missing y")?[..];
    let mut out = Vec::with_capacity(77);
    out.push(0xa5); // map(5)
    out.extend_from_slice(&[0x01, 0x02]); // 1: 2 (EC2)
    out.extend_from_slice(&[0x03, 0x26]); // 3: -7 (ES256)
    out.extend_from_slice(&[0x20, 0x01]); // -1: 1 (P-256)
    out.extend_from_slice(&[0x21, 0x58, 0x20]); // -2: bytes(32)
    out.extend_from_slice(x);
    out.extend_from_slice(&[0x22, 0x58, 0x20]); // -3: bytes(32)
    out.extend_from_slice(y);
    Ok(out)
}

fn encode_attestation_none(auth_data: &[u8]) -> Vec<u8> {
    // CTAP2 canonical key order: "fmt"(3), "attStmt"(7), "authData"(8).
    let mut out = Vec::new();
    out.push(0xa3); // map(3)
    out.extend_from_slice(b"\x63fmt\x64none");
    out.extend_from_slice(b"\x67attStmt\xa0");
    out.extend_from_slice(b"\x68authData");
    if auth_data.len() <= 23 {
        out.push(0x40 | (auth_data.len() as u8));
    } else if auth_data.len() <= 255 {
        out.extend_from_slice(&[0x58, auth_data.len() as u8]);
    } else {
        out.push(0x59);
        out.extend_from_slice(&(auth_data.len() as u16).to_be_bytes());
    }
    out.extend_from_slice(auth_data);
    out
}

fn make_finish_body(
    invitation_code: &str,
    name: &str,
    email: &str,
    org_name: &str,
    challenge_b64: &str,
    cred_id: &[u8],
    key_seed: u8,
) -> Result<Value, Box<dyn std::error::Error>> {
    let cose = encode_cose_es256(key_seed)?;
    let mut auth_data = Vec::new();
    auth_data.extend_from_slice(&Sha256::digest(b"app.susu.dev"));
    auth_data.push(0x01 | 0x04 | 0x08 | 0x10 | 0x40); // UP|UV|BE|BS|AT
    auth_data.extend_from_slice(&0u32.to_be_bytes());
    auth_data.extend_from_slice(&[0u8; 16]);
    auth_data.extend_from_slice(&(cred_id.len() as u16).to_be_bytes());
    auth_data.extend_from_slice(cred_id);
    auth_data.extend_from_slice(&cose);

    let att = encode_attestation_none(&auth_data);
    let client_data = format!(
        r#"{{"type":"webauthn.create","challenge":"{challenge_b64}","origin":"{UI_ORIGIN}","crossOrigin":false}}"#
    );
    let cred_id_b64 = URL_SAFE_NO_PAD.encode(cred_id);
    Ok(json!({
        "invitationCode": invitation_code,
        "name": name,
        "email": email,
        "orgName": org_name,
        "credential": {
            "id": cred_id_b64,
            "rawId": cred_id_b64,
            "type": "public-key",
            "response": {
                "clientDataJSON": URL_SAFE_NO_PAD.encode(client_data.as_bytes()),
                "attestationObject": URL_SAFE_NO_PAD.encode(&att),
                "transports": ["usb", "internal", "usb", "x-future"],
                "publicKeyAlgorithm": -7
            },
            "clientExtensionResults": {}
        }
    }))
}

#[test]
fn first_run_then_begin_then_finish_persists_every_column() -> TestResult {
    let conn = open_schema_db()?;
    let env = standard_env();
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);

    // 1. Promote first-run invitation via POST /api/first-run.
    let mut fr_req = RequestMeta::get(firstrun::PATH);
    fr_req.method = "POST".to_owned();
    fr_req.content_types = vec!["application/json".to_owned()];
    let fr_resp = block_on(handle_fetch(
        &fr_req,
        &BytesBody(vec![]),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(fr_resp.status, 201);

    // 2. Begin registration.
    let begin_payload = serde_json::to_vec(&json!({
        "invitationCode": FIRST_RUN_SECRET,
        "name": "Alice",
        "email": "alice@example.com",
        "orgName": ""
    }))?;
    let begin_resp = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(begin_payload),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(begin_resp.status, 200);
    let begin_json: Value = serde_json::from_slice(&begin_resp.body)?;
    let pk = &begin_json["publicKey"];
    assert_eq!(pk["rp"]["id"], "app.susu.dev");
    assert_eq!(pk["rp"]["name"], "app.susu.dev");
    assert_eq!(pk["user"]["name"], "alice@example.com");
    assert_eq!(pk["user"]["displayName"], "Alice");
    assert_eq!(pk["timeout"], 300_000);
    assert_eq!(pk["attestation"], "none");

    let challenge_b64 = pk["challenge"].as_str().ok_or("missing challenge")?;
    let user_handle_b64 = pk["user"]["id"].as_str().ok_or("missing user.id")?;
    let expected_handle = URL_SAFE_NO_PAD.decode(user_handle_b64)?;
    let challenge_bytes = URL_SAFE_NO_PAD.decode(challenge_b64)?;
    assert_eq!(challenge_bytes.len(), 73);
    assert_eq!(&challenge_bytes[9..41], expected_handle.as_slice());

    // 3. Finish registration.
    let finish_body = make_finish_body(
        FIRST_RUN_SECRET,
        "Alice",
        "alice@example.com",
        "",
        challenge_b64,
        b"cred-alice-1",
        0x42,
    )?;
    let finish_resp = block_on(handle_fetch(
        &post_json(registration::PATH_FINISH),
        &BytesBody(serde_json::to_vec(&finish_body)?),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(finish_resp.status, 201);
    assert_eq!(finish_resp.header("Cache-Control"), Some("no-store"));

    let finish_json: Value = serde_json::from_slice(&finish_resp.body)?;
    let user_id = finish_json["userId"].as_str().ok_or("missing userId")?;
    assert_eq!(finish_json["role"], "admin");
    assert_eq!(user_id.len(), 36);

    // Check every stored row/column.
    assert_eq!(table_count(&conn, "orgs")?, 1);
    assert_eq!(table_count(&conn, "users")?, 1);
    assert_eq!(table_count(&conn, "org_admins")?, 1);
    assert_eq!(table_count(&conn, "credentials")?, 1);
    assert_eq!(table_count(&conn, "audit_events")?, 1);

    let (org_id, org_name, org_created_by): (String, String, String) =
        conn.query_row("SELECT id, name, created_by FROM orgs", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
    assert_eq!(org_name, "Alice's org");
    assert_eq!(org_created_by, user_id);

    let (stored_handle, role, name, email, picture, user_org_id, created_at): (
        Vec<u8>,
        String,
        String,
        String,
        String,
        String,
        i64,
    ) = conn.query_row(
        "SELECT user_handle, role, name, email, picture, org_id, created_at FROM users WHERE id = ?1",
        [user_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
    )?;
    assert_eq!(stored_handle, expected_handle);
    assert_eq!(role, "admin");
    assert_eq!(name, "Alice");
    assert_eq!(email, "alice@example.com");
    assert_eq!(picture, "monogram:vermilion:AL");
    assert_eq!(user_org_id, org_id);
    assert_eq!(created_at, TEST_NOW);

    let uses: i64 = conn.query_row("SELECT uses FROM invitations", [], |r| r.get(0))?;
    assert_eq!(uses, 1);

    let (flags, meta_str): (i64, String) =
        conn.query_row("SELECT flags, metadata FROM credentials", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    assert_eq!(flags, 0x01 | 0x04 | 0x08 | 0x10);
    let meta: Value = serde_json::from_str(&meta_str)?;
    assert_eq!(meta["fmt"], "none");
    assert_eq!(meta["aaguid"], "00000000-0000-0000-0000-000000000000");
    assert_eq!(meta["transports"], json!(["internal", "usb", "x-future"]));

    let (audit_type, audit_user, cred_kind, ip, ua, ray, country): (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    ) = conn.query_row(
        "SELECT type, user_id, credential_kind, ip, user_agent, ray_id, country FROM audit_events",
        [],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        },
    )?;
    assert_eq!(audit_type, "account.register");
    assert_eq!(audit_user, user_id);
    assert_eq!(cred_kind, "invitation");
    assert_eq!(ip, "203.0.113.10");
    assert_eq!(ua, "authsu-test/1");
    assert_eq!(ray, "abc123-SFO");
    assert_eq!(country, "US");

    // 4. Sequential replay returns 403 invalid_invitation and writes nothing new.
    let replay_resp = block_on(handle_fetch(
        &post_json(registration::PATH_FINISH),
        &BytesBody(serde_json::to_vec(&finish_body)?),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(replay_resp.status, 403);
    assert_eq!(table_count(&conn, "users")?, 1);
    assert_eq!(table_count(&conn, "credentials")?, 1);
    assert_eq!(table_count(&conn, "audit_events")?, 1);

    Ok(())
}

#[test]
fn bound_org_invitations_and_invitation_time_predicates() -> TestResult {
    let conn = open_schema_db()?;
    let env = standard_env();
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);

    // Seed an existing org and two bound invitations (member and admin).
    let org_id = "01930000-0000-7000-8000-000000000001";
    let founder_id = "01930000-0000-7000-8000-000000000002";
    seed_org(&conn, org_id, "Acme", founder_id)?;
    conn.execute(
        "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'admin', ?3, 'standard', ?4)",
        rusqlite::params![founder_id, vec![0x99u8; 32], org_id, TEST_NOW - 100],
    )?;

    // Member invitation revoked in the future (still redeemable at TEST_NOW).
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000010",
            secret: MEMBER_INV_SECRET,
            inv_type: "member",
            num_invites: 1,
            uses: 0,
            revoked_at: Some(TEST_NOW + 10),
            expires_at: TEST_NOW + 100,
        },
    )?;
    bind_org(
        &conn,
        "01930000-0000-7000-8000-000000000010",
        org_id,
        "member",
    )?;

    // Admin org-bound invitation.
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000011",
            secret: ADMIN_INV_SECRET,
            inv_type: "member",
            num_invites: 1,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 100,
        },
    )?;
    bind_org(
        &conn,
        "01930000-0000-7000-8000-000000000011",
        org_id,
        "admin",
    )?;

    for (secret, name, email, want_org_admin, key_seed) in [
        (MEMBER_INV_SECRET, "Bob", "bob@example.com", 0i64, 0x12u8),
        (ADMIN_INV_SECRET, "Carol", "carol@example.com", 1i64, 0x34u8),
    ] {
        let begin_resp = block_on(handle_fetch(
            &post_json(registration::PATH_BEGIN),
            &BytesBody(serde_json::to_vec(&json!({
                "invitationCode": secret,
                "name": name,
                "email": email
            }))?),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(begin_resp.status, 200);
        let bj: Value = serde_json::from_slice(&begin_resp.body)?;
        let ch = bj["publicKey"]["challenge"]
            .as_str()
            .ok_or("missing challenge")?;
        let finish_outcome = block_on(handle_fetch_with_tasks(
            &post_json(registration::PATH_FINISH),
            &BytesBody(serde_json::to_vec(&make_finish_body(
                secret,
                name,
                email,
                "",
                ch,
                format!("cred-{name}").as_bytes(),
                key_seed,
            )?)?),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        let finish_resp = finish_outcome.response;
        assert_eq!(finish_resp.status, 201);
        let fj: Value = serde_json::from_slice(&finish_resp.body)?;
        let uid = fj["userId"].as_str().ok_or("missing userId")?;
        // Bound-org invitations do not insert a personal org, so only the user
        // notification task should be emitted.
        assert_eq!(finish_outcome.tasks.len(), 1);
        assert!(matches!(
            &finish_outcome.tasks[0],
            DispatchTask::Direct { key } if key.kind == SubjectKind::User && key.id == uid
        ));
        assert_eq!(fj["role"], "member");

        let is_admin: i64 = conn.query_row(
            "SELECT count(*) FROM org_admins WHERE org_id = ?1 AND user_id = ?2",
            rusqlite::params![org_id, uid],
            |r| r.get(0),
        )?;
        assert_eq!(is_admin, want_org_admin);
    }

    // No personal orgs were created.
    assert_eq!(table_count(&conn, "orgs")?, 1);

    Ok(())
}

#[test]
fn duplicate_user_handle_collision_rolls_back_atomically() -> TestResult {
    let conn = open_schema_db()?;
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000020",
            secret: MEMBER_INV_SECRET,
            inv_type: "member",
            num_invites: 5,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 1000,
        },
    )?;
    let hash = InvitationToken::parse(MEMBER_INV_SECRET)?.hash();
    let db = SqliteExec(&conn);
    let store = Store::new(&db);

    let shared_handle = [0xab; 32];
    let public_key = encode_cose_es256(0x42)?;
    let make_account =
        |user_id: &str, org_id: &str, cred_row_id: &str, audit_id: &str, cred_id: &[u8]| {
            NewAccount {
                user_id: user_id.to_owned(),
                user_handle: shared_handle,
                role: "member".to_owned(),
                org_id: org_id.to_owned(),
                org_name: "Alice's org".to_owned(),
                name: "Alice".to_owned(),
                email: "alice@example.com".to_owned(),
                picture: "monogram:vermilion:AL".to_owned(),
                token_hash: hash,
                invitation_type: InvitationType::Member,
                credential_row_id: cred_row_id.to_owned(),
                credential_id: cred_id.to_vec(),
                public_key: public_key.clone(),
                flags: 0x05,
                aaguid: "00000000-0000-0000-0000-000000000000".to_owned(),
                transports: vec![],
                created_at: TEST_NOW,
                audit_id: audit_id.to_owned(),
                audit_client: RegisterAuditClient::default(),
            }
        };

    let first = make_account(
        "01930000-0000-7000-8000-000000000101",
        "01930000-0000-7000-8000-000000000102",
        "01930000-0000-7000-8000-000000000103",
        "01930000-0000-7000-8000-000000000104",
        b"cred-1",
    );
    let second = make_account(
        "01930000-0000-7000-8000-000000000201",
        "01930000-0000-7000-8000-000000000202",
        "01930000-0000-7000-8000-000000000203",
        "01930000-0000-7000-8000-000000000204",
        b"cred-2",
    );

    block_on(store.create_account(&first))??;
    let err = block_on(store.create_account(&second))?;
    assert!(matches!(err, Err(StoreError::Conflict { .. })));

    // Rollback left zero rows from the failed second account.
    assert_eq!(table_count(&conn, "orgs")?, 1);
    assert_eq!(table_count(&conn, "users")?, 1);
    assert_eq!(table_count(&conn, "org_admins")?, 1);
    assert_eq!(table_count(&conn, "credentials")?, 1);
    assert_eq!(table_count(&conn, "audit_events")?, 1);
    let uses: i64 = conn.query_row("SELECT uses FROM invitations", [], |r| r.get(0))?;
    assert_eq!(uses, 1);

    Ok(())
}

#[test]
fn rejects_null_array_and_huge_number_bodies_and_unknown_invitation_type() -> TestResult {
    let conn = open_schema_db()?;
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000030",
            secret: MEMBER_INV_SECRET,
            inv_type: "member",
            num_invites: 10,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 1000,
        },
    )?;
    let env = standard_env();
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);

    // Missing config returns 503 not_configured on both /begin and /finish.
    let empty_env = MapEnv(HashMap::new());
    let unconfigured_begin = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(serde_json::to_vec(&json!({
            "invitationCode": MEMBER_INV_SECRET,
            "name": "Alice",
            "email": "alice@example.com"
        }))?),
        &db,
        &empty_env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_error(&unconfigured_begin, 503, "not_configured", "not_configured");
    let unconfigured_finish = block_on(handle_fetch(
        &post_json(registration::PATH_FINISH),
        &BytesBody(serde_json::to_vec(&make_finish_body(
            MEMBER_INV_SECRET,
            "Alice",
            "alice@example.com",
            "",
            "AAAA",
            b"cred-unconf",
            0x11,
        )?)?),
        &db,
        &empty_env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_error(
        &unconfigured_finish,
        503,
        "not_configured",
        "not_configured",
    );

    // Null and array bodies fail normally as invalid_field_type (no null-body quirk).
    for path in [registration::PATH_BEGIN, registration::PATH_FINISH] {
        for raw in [b"null".as_slice(), b"[]".as_slice()] {
            let resp = block_on(handle_fetch(
                &post_json(path),
                &BytesBody(raw.to_vec()),
                &db,
                &env,
                &clock,
                &HostCrypto,
                &HostUnicode,
            ))?;
            assert_eq!(resp.status, 400);
            let body: Value = serde_json::from_slice(&resp.body)?;
            assert_eq!(body["error"]["code"], "invalid_field_type");
        }
    }

    // Huge syntactically valid JSON number on string fields fails as invalid_field_type.
    for raw in [
        br#"{"invitationCode":"x","name":1e999}"#.as_slice(),
        br#"{"invitationCode":"x","name":"A","email":1e999}"#.as_slice(),
    ] {
        let resp = block_on(handle_fetch(
            &post_json(registration::PATH_BEGIN),
            &BytesBody(raw.to_vec()),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(resp.status, 400);
        let body: Value = serde_json::from_slice(&resp.body)?;
        assert_eq!(body["error"]["code"], "invalid_field_type");
    }

    // Unknown invitation type is rejected immediately on /begin as a redacted 500 defect
    // (unified InvitationType decoding).
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000031",
            secret: ADMIN_INV_SECRET,
            inv_type: "e2e_no_role",
            num_invites: 1,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 1000,
        },
    )?;
    let begin_resp = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(serde_json::to_vec(&json!({
            "invitationCode": ADMIN_INV_SECRET,
            "name": "Eve",
            "email": "eve@example.com"
        }))?),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_error(&begin_resp, 500, "internal", CODE_INVITATION_CHECK_REJECTED);
    assert_eq!(table_count(&conn, "users")?, 0);

    // Ignored integer literals on publicKeyAlgorithm.
    for (idx, (literal, want_status, want_code)) in [
        ("null", 201u16, ""),
        ("9223372036854775807", 201, ""),
        ("-9223372036854775808", 201, ""),
        ("9223372036854775808", 400, "invalid_field_type"),
        ("1.0", 400, "invalid_field_type"),
        ("1e3", 400, "invalid_field_type"),
        ("00", 400, "invalid_json"),
    ]
    .into_iter()
    .enumerate()
    {
        let br = block_on(handle_fetch(
            &post_json(registration::PATH_BEGIN),
            &BytesBody(serde_json::to_vec(&json!({
                "invitationCode": MEMBER_INV_SECRET,
                "name": "Alice",
                "email": "alice@example.com"
            }))?),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        let bj: Value = serde_json::from_slice(&br.body)?;
        let ch = bj["publicKey"]["challenge"]
            .as_str()
            .ok_or("missing challenge")?;
        let raw_body = serde_json::to_string(&make_finish_body(
            MEMBER_INV_SECRET,
            "Alice",
            "alice@example.com",
            "",
            ch,
            format!("cred-int-{idx}").as_bytes(),
            0x22 + idx as u8,
        )?)?
        .replace(
            r#""publicKeyAlgorithm":-7"#,
            &format!(r#""publicKeyAlgorithm":{literal}"#),
        );

        let resp = block_on(handle_fetch(
            &post_json(registration::PATH_FINISH),
            &BytesBody(raw_body.into_bytes()),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(resp.status, want_status, "literal={literal}");
        if !want_code.is_empty() {
            let err_json: Value = serde_json::from_slice(&resp.body)?;
            assert_eq!(err_json["error"]["code"], want_code, "literal={literal}");
        }
    }

    Ok(())
}

#[test]
fn first_run_invitation_redeems_like_admin_after_existing_user() -> TestResult {
    let conn = open_schema_db()?;
    let env = standard_env();
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);

    let org_id = "01930000-0000-7000-8000-000000000001";
    let existing_id = "01930000-0000-7000-8000-000000000002";
    seed_org(&conn, org_id, "Existing", existing_id)?;
    conn.execute(
        "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'admin', ?3, 'standard', ?4)",
        rusqlite::params![existing_id, vec![0x77u8; 32], org_id, TEST_NOW - 100],
    )?;

    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000020",
            secret: FIRST_RUN_SECRET,
            inv_type: "first_run",
            num_invites: 1,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 100,
        },
    )?;

    let begin_resp = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(serde_json::to_vec(&json!({
            "invitationCode": FIRST_RUN_SECRET,
            "name": "Second Admin",
            "email": "second@example.com"
        }))?),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(begin_resp.status, 200);
    let bj: Value = serde_json::from_slice(&begin_resp.body)?;
    let ch = bj["publicKey"]["challenge"]
        .as_str()
        .ok_or("missing challenge")?;

    let finish_resp = block_on(handle_fetch(
        &post_json(registration::PATH_FINISH),
        &BytesBody(serde_json::to_vec(&make_finish_body(
            FIRST_RUN_SECRET,
            "Second Admin",
            "second@example.com",
            "",
            ch,
            b"cred-second-admin",
            0x66,
        )?)?),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(finish_resp.status, 201);
    let fj: Value = serde_json::from_slice(&finish_resp.body)?;
    assert_eq!(fj["role"], "admin");
    assert_eq!(table_count(&conn, "users")?, 2);
    Ok(())
}
