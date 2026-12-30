import { ADMISSION_OUTCOMES } from "../shared/admission.ts";

export type AdmissionReason = keyof typeof ADMISSION_REASONS;
export type AdmissionCode = keyof typeof ADMISSION_CODES;
export type AdmissionStage = "gateway" | "page" | "native" | "unknown";
export type AdmissionErrorLike = {
  status?: number;
  name?: string;
  message?: string;
  reason?: unknown;
  code?: unknown;
  admissionCode?: unknown;
};
export type AdmissionLogOptions = {
  stage?: string;
  identity?: { credentialKind?: string } | null;
};
export type AdmissionDeniedRecord = {
  service: "nteract-pages-native";
  event: "admission.denied";
  stage: AdmissionStage;
  reason: AdmissionReason;
  code: AdmissionCode;
  status: number;
  credential: string;
  timestamp: string;
};

/** Every admission denial maps to one internal reason and one
 * client-safe code from ADMISSION_OUTCOMES. Reasons are a closed set: values
 * outside this table are never logged or returned. A reason names the boundary
 * that refused the request, not the cause of a storage delay. Only the scheduled
 * Project lease boundary is also a client-safe WebSocket close reason.
 */
export const ADMISSION_REASONS = Object.freeze({
  // HTTP gateway and Page host checks on /api/connect, /api/sync and /api/saved.
  origin_rejected: "request_rejected" as const,
  invalid_request: "request_rejected" as const,
  credential_scope: "request_rejected" as const,
  credential_missing: "sign_in_required" as const,
  credential_invalid: "sign_in_required" as const,
  credential_expired: "sign_in_required" as const,
  credential_unverified: "temporarily_unavailable" as const,
  page_not_found: "page_access_denied" as const,
  page_deleted: "page_deleted" as const,
  page_trashed: "page_trashed" as const,
  page_no_grant: "page_access_denied" as const,
  page_access_removed: "page_access_denied" as const,
  activity_epoch_changed: "temporarily_unavailable" as const,
  project_lease_expired: "temporarily_unavailable" as const,
  // The Page's Project could not be read for this request.
  project_unavailable: "temporarily_unavailable" as const,
  connection_capacity: "temporarily_unavailable" as const,
  receipt_heads_missing: "temporarily_unavailable" as const,
  // A receipt for edits SyncHost's schema gate refused: the tab's declared
  // build lacks a feature the Page is stamped with.
  schema_unsupported: "schema_unsupported" as const,
  // The Page's host record names document formats this build doesn't write
  // (documentFormatsUnsupported in model/document-types.ts).
  document_format_unsupported: "document_format_unsupported" as const,
  // Access changed under a live plain-sync connection.
  native_access_changed: "access_changed" as const,
  // A newer plain-sync socket from the same tab (same principal, driver and
  // presence id) replaced this one.
  plain_session_replaced: "access_changed" as const,
  // The socket transport refused a frame, before or after admission.
  native_frame_unsupported: "request_rejected" as const,
  native_frame_too_large: "request_rejected" as const,
  server_error: "temporarily_unavailable" as const,
});

export const ADMISSION_CODES = ADMISSION_OUTCOMES;

export const ADMISSION_ROUTES = Object.freeze(["/api/connect", "/api/sync", "/api/saved"]);

const credentialKinds = new Set(["oidc", "api-key", "oauth", "kilo-token", "render-capability"]);

/**
 * Attach a known reason (and optionally a stricter client code) to an error.
 */
export function withAdmissionReason<T extends object>(
  error: T,
  reason: AdmissionReason,
  code?: AdmissionCode,
): T & { reason?: AdmissionReason; admissionCode?: AdmissionCode } {
  if (!Object.hasOwn(ADMISSION_REASONS, reason)) throw new TypeError("Unknown admission reason");
  if (code !== undefined && !Object.hasOwn(ADMISSION_CODES, code))
    throw new TypeError("Unknown admission code");
  if (!Object.isExtensible(error)) return error;
  return Object.assign(error, { reason, ...(code && { admissionCode: code }) });
}

const statusOf = (error: unknown): number => {
  const err = error as AdmissionErrorLike | null | undefined;
  return err?.status ?? (err?.name === "AuthError" ? 401 : 500);
};

export function admissionReason(error: unknown): AdmissionReason {
  const err = error as AdmissionErrorLike | null | undefined;
  for (const candidate of [err?.reason, err?.code])
    if (typeof candidate === "string" && Object.hasOwn(ADMISSION_REASONS, candidate))
      return candidate as AdmissionReason;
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

export function admissionCode(error: unknown): AdmissionCode {
  const err = error as AdmissionErrorLike | null | undefined;
  const code = err?.admissionCode;
  return typeof code === "string" && Object.hasOwn(ADMISSION_CODES, code)
    ? (code as AdmissionCode)
    : ADMISSION_REASONS[admissionReason(error)];
}

export function admissionCloseCode(error: unknown): number {
  return ADMISSION_CODES[admissionCode(error)].close;
}

/**
 * Only a scheduled lease boundary is public; all other reasons stay internal.
 */
export function admissionCloseReason(error: unknown): AdmissionCode | "project_lease_expired" {
  return admissionReason(error) === "project_lease_expired" &&
    admissionCode(error) === "temporarily_unavailable"
    ? "project_lease_expired"
    : admissionCode(error);
}

/**
 * One structured, non-sensitive line per denial. celld exports console lines
 * as OTel log bodies without attributes, so the body is a single JSON object.
 * It never includes principals, emails, keys, tokens, Page IDs or messages.
 */
export function logAdmissionDenied(
  error: unknown,
  { stage, identity }: AdmissionLogOptions = {},
): AdmissionDeniedRecord {
  const reason = admissionReason(error);
  const resolvedStage =
    stage === "gateway" || stage === "page" || stage === "native" ? stage : "unknown";
  const credentialKind = identity?.credentialKind;

  const record: AdmissionDeniedRecord = {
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
 */
export function admissionErrorResponse(error: unknown, options?: AdmissionLogOptions): Response {
  const status = statusOf(error);
  const { code } = logAdmissionDenied(error, options);
  const err = error as
    | (AdmissionErrorLike & { details?: { document?: unknown } })
    | null
    | undefined;
  const message = err?.message;
  const document =
    code === "schema_unsupported" && err?.details?.document === "comments" ? "comments" : undefined;
  return Response.json(
    {
      error: status < 500 ? message : "Pages request failed",
      code,
      ...(document && { document }),
    },
    { status, headers: { "cache-control": "no-store" } },
  );
}
