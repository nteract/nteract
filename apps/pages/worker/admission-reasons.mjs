// @ts-check
import { ADMISSION_OUTCOMES } from "../shared/admission.mjs";

/**
 * @typedef {keyof typeof ADMISSION_REASONS} AdmissionReason
 * @typedef {keyof typeof ADMISSION_CODES} AdmissionCode
 * @typedef {"gateway" | "page" | "native" | "unknown"} AdmissionStage
 * @typedef {{
 *   status?: number;
 *   name?: string;
 *   message?: string;
 *   reason?: unknown;
 *   code?: unknown;
 *   admissionCode?: unknown;
 * }} AdmissionErrorLike
 * @typedef {{
 *   stage?: string;
 *   identity?: { credentialKind?: string } | null;
 * }} AdmissionLogOptions
 * @typedef {{
 *   service: "nteract-pages-native";
 *   event: "admission.denied";
 *   stage: AdmissionStage;
 *   reason: AdmissionReason;
 *   code: AdmissionCode;
 *   status: number;
 *   credential: string;
 *   timestamp: string;
 * }} AdmissionDeniedRecord
 */

/** Every admission denial maps to one internal reason and one
 * client-safe code from ADMISSION_OUTCOMES. Reasons are a closed set: values
 * outside this table are never logged or returned. A reason names the boundary
 * that refused the request, not the cause of a storage delay. Only the scheduled
 * Project lease boundary is also a client-safe WebSocket close reason.
 */
export const ADMISSION_REASONS = Object.freeze({
  // HTTP gateway and Page host checks on /api/connect, /api/sync and /api/saved.
  origin_rejected: /** @type {const} */ ("request_rejected"),
  invalid_request: /** @type {const} */ ("request_rejected"),
  credential_scope: /** @type {const} */ ("request_rejected"),
  credential_missing: /** @type {const} */ ("sign_in_required"),
  credential_invalid: /** @type {const} */ ("sign_in_required"),
  credential_expired: /** @type {const} */ ("sign_in_required"),
  credential_unverified: /** @type {const} */ ("temporarily_unavailable"),
  page_not_found: /** @type {const} */ ("page_access_denied"),
  page_deleted: /** @type {const} */ ("page_deleted"),
  page_trashed: /** @type {const} */ ("page_trashed"),
  page_no_grant: /** @type {const} */ ("page_access_denied"),
  page_access_removed: /** @type {const} */ ("page_access_denied"),
  activity_epoch_changed: /** @type {const} */ ("temporarily_unavailable"),
  project_lease_expired: /** @type {const} */ ("temporarily_unavailable"),
  // The Page's Project could not be read for this request.
  project_unavailable: /** @type {const} */ ("temporarily_unavailable"),
  connection_capacity: /** @type {const} */ ("temporarily_unavailable"),
  receipt_heads_missing: /** @type {const} */ ("temporarily_unavailable"),
  // A receipt for edits SyncHost's schema gate refused: the tab's declared
  // build lacks a feature the Page is stamped with.
  schema_unsupported: /** @type {const} */ ("schema_unsupported"),
  // The Page's host record names document formats this build doesn't write
  // (documentFormatsUnsupported in model/document-types.mjs).
  document_format_unsupported: /** @type {const} */ ("document_format_unsupported"),
  // Access changed under a live plain-sync connection.
  native_access_changed: /** @type {const} */ ("access_changed"),
  // A newer plain-sync socket from the same tab (same principal, driver and
  // presence id) replaced this one.
  plain_session_replaced: /** @type {const} */ ("access_changed"),
  // The socket transport refused a frame, before or after admission.
  native_frame_unsupported: /** @type {const} */ ("request_rejected"),
  native_frame_too_large: /** @type {const} */ ("request_rejected"),
  server_error: /** @type {const} */ ("temporarily_unavailable"),
});

export const ADMISSION_CODES = ADMISSION_OUTCOMES;

export const ADMISSION_ROUTES = Object.freeze(["/api/connect", "/api/sync", "/api/saved"]);

const credentialKinds = new Set(["oidc", "api-key", "oauth", "kilo-token"]);

/**
 * Attach a known reason (and optionally a stricter client code) to an error.
 * @template {object} T
 * @param {T} error
 * @param {AdmissionReason} reason
 * @param {AdmissionCode} [code]
 * @returns {T & { reason?: AdmissionReason; admissionCode?: AdmissionCode }}
 */
export function withAdmissionReason(error, reason, code) {
  if (!Object.hasOwn(ADMISSION_REASONS, reason)) throw new TypeError("Unknown admission reason");
  if (code !== undefined && !Object.hasOwn(ADMISSION_CODES, code))
    throw new TypeError("Unknown admission code");
  if (!Object.isExtensible(error)) return error;
  return Object.assign(error, { reason, ...(code && { admissionCode: code }) });
}

/**
 * @param {unknown} error
 * @returns {number}
 */
const statusOf = (error) => {
  const err = /** @type {AdmissionErrorLike | null | undefined} */ (error);
  return err?.status ?? (err?.name === "AuthError" ? 401 : 500);
};

/**
 * @param {unknown} error
 * @returns {AdmissionReason}
 */
export function admissionReason(error) {
  const err = /** @type {AdmissionErrorLike | null | undefined} */ (error);
  for (const candidate of [err?.reason, err?.code])
    if (typeof candidate === "string" && Object.hasOwn(ADMISSION_REASONS, candidate))
      return /** @type {AdmissionReason} */ (candidate);
  if (err?.code === "oauth_invalid_token") return "credential_invalid";
  if (err?.code === "page_access_denied") return "page_no_grant";
  const status = statusOf(error);
  if (status === 401) return "credential_invalid";
  if (status === 400 || status === 426) return "invalid_request";
  if (status === 403) return "page_no_grant";
  if (status === 404) return "page_not_found";
  if (status === 429) return "connection_capacity";
  return "server_error";
}

/**
 * @param {unknown} error
 * @returns {AdmissionCode}
 */
export function admissionCode(error) {
  const err = /** @type {AdmissionErrorLike | null | undefined} */ (error);
  const code = err?.admissionCode;
  return typeof code === "string" && Object.hasOwn(ADMISSION_CODES, code)
    ? /** @type {AdmissionCode} */ (code)
    : ADMISSION_REASONS[admissionReason(error)];
}

/**
 * @param {unknown} error
 * @returns {number}
 */
export function admissionCloseCode(error) {
  return ADMISSION_CODES[admissionCode(error)].close;
}

/**
 * Only a scheduled lease boundary is public; all other reasons stay internal.
 * @param {unknown} error
 * @returns {AdmissionCode | "project_lease_expired"}
 */
export function admissionCloseReason(error) {
  return admissionReason(error) === "project_lease_expired" &&
    admissionCode(error) === "temporarily_unavailable"
    ? "project_lease_expired"
    : admissionCode(error);
}

/**
 * One structured, non-sensitive line per denial. celld exports console lines
 * as OTel log bodies without attributes, so the body is a single JSON object.
 * It never includes principals, emails, keys, tokens, Page IDs or messages.
 * @param {unknown} error
 * @param {AdmissionLogOptions} [options]
 * @returns {AdmissionDeniedRecord}
 */
export function logAdmissionDenied(error, { stage, identity } = {}) {
  const reason = admissionReason(error);
  const resolvedStage =
    stage === "gateway" || stage === "page" || stage === "native" ? stage : "unknown";
  const credentialKind = identity?.credentialKind;
  /** @type {AdmissionDeniedRecord} */
  const record = {
    service: "nteract-pages-native",
    event: "admission.denied",
    stage: resolvedStage,
    reason,
    code: admissionCode(error),
    status: Number.isSafeInteger(statusOf(error)) ? statusOf(error) : 500,
    credential:
      typeof credentialKind === "string" && credentialKinds.has(credentialKind)
        ? credentialKind
        : "none",
    timestamp: new Date().toISOString(),
  };
  console.warn(JSON.stringify(record));
  return record;
}

/**
 * JSON error for an admission route. Status and message follow errorResponse;
 * the added `code` is the client-safe outcome.
 * @param {unknown} error
 * @param {AdmissionLogOptions} [options]
 * @returns {Response}
 */
export function admissionErrorResponse(error, options) {
  const status = statusOf(error);
  const { code } = logAdmissionDenied(error, options);
  const message = /** @type {AdmissionErrorLike | null | undefined} */ (error)?.message;
  return Response.json(
    { error: status < 500 ? message : "Pages request failed", code },
    { status, headers: { "cache-control": "no-store" } },
  );
}
