/** Short-lived read capabilities. The Page host signs and rechecks access;
 * only the gateway streams bytes. No capability is persisted in room state. */
import { HttpError } from "./auth.ts";
import { openCapability, signCapability } from "./operation-journal.ts";
import { uploadVerdict, uploadIdentity } from "./asset-uploads.ts";
import type {
  UploadCapabilityClaims,
  PagesDurableObjectStorage,
  PagesIdentity,
} from "./asset-uploads.ts";
import { validAssetId } from "../shared/image-assets.ts";

export const DOWNLOAD_AUTHORIZE_PATH = "/internal/assets/download";
export const DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const PURPOSE = "pages-asset-download-v1";
const PREFIX = "pd1";
type DownloadClaims = UploadCapabilityClaims & { asset: string };
export const downloadRefusal = () =>
  new HttpError(
    401,
    "Download URL is invalid or expired. Call read_asset again.",
    "download_capability_invalid",
  );
export function downloadVerdict(
  claims: unknown,
  pageId: string | undefined,
  assetId: unknown,
  now: number,
): boolean {
  if (!claims || typeof claims !== "object") return false;
  const c = claims as DownloadClaims;
  return (
    uploadVerdict(c, { pageId, now }) === "valid" &&
    validAssetId(c.asset) &&
    c.asset === assetId &&
    c.exp - c.iat <= DOWNLOAD_TTL_MS
  );
}
export const openDownloadCapability = (storage: PagesDurableObjectStorage, token: string) =>
  openCapability(storage, token, { purpose: PURPOSE, prefix: PREFIX });
export async function verifyAssetDownload(
  storage: PagesDurableObjectStorage,
  token: string,
  pageId: string | undefined,
  assetId: unknown,
  grantActive: (grant: string) => Promise<boolean>,
  now = Date.now(),
) {
  const claims = await openDownloadCapability(storage, token);
  if (!downloadVerdict(claims, pageId, assetId, now)) throw downloadRefusal();
  const c = claims as DownloadClaims;
  if (c.kind === "oauth" && !(await grantActive(c.grant!))) throw downloadRefusal();
  return c;
}
export function downloadIdentity(claims: DownloadClaims) {
  return { ...uploadIdentity(claims), canWrite: false, credentialKind: "download-capability" };
}
export async function issueAssetDownload(
  storage: PagesDurableObjectStorage,
  pageId: string,
  assetId: string,
  identity: PagesIdentity,
  origin: string,
  now = Date.now(),
) {
  const kind = identity.credentialKind;
  if (kind !== "api-key" && kind !== "oauth" && kind !== "kilo-token")
    throw new HttpError(403, "This credential cannot issue download URLs", "access_denied");
  if (kind === "oauth" && (typeof identity.grantId !== "string" || !identity.grantId))
    throw new Error("OAuth identity has no grant");
  const exp = Math.min(now + DOWNLOAD_TTL_MS, identity.expiresAt ?? Infinity);
  if (!Number.isSafeInteger(exp) || exp <= now) throw downloadRefusal();
  const domain = identity.domainAccess;
  const claims: DownloadClaims = {
    page: pageId,
    asset: assetId,
    principal: identity.principal,
    kind,
    iat: now,
    exp,
    ...(identity.namespace !== undefined && { namespace: identity.namespace }),
    ...(kind === "oauth" && { grant: identity.grantId as string }),
    ...(typeof identity.namespace === "string" &&
      domain &&
      typeof domain.domain === "string" &&
      typeof domain.expiresAt === "number" &&
      Number.isSafeInteger(domain.expiresAt) &&
      domain.namespace === identity.namespace && {
        domain: domain.domain,
        domain_exp: Math.min(domain.expiresAt, exp),
      }),
  };
  const token = await signCapability(storage, {
    purpose: PURPOSE,
    prefix: PREFIX,
    payload: claims,
  });
  return {
    download_url: `${origin}/api/pages/${pageId}/assets/${assetId}?download=${encodeURIComponent(token)}`,
    expires_at: new Date(exp).toISOString(),
    methods: ["GET", "HEAD"],
  };
}
