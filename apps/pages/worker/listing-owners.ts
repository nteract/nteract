import { sessionKeyring } from "@nteract/session";
import { MEMBER_ROLES, type LinkRole } from "./access.ts";
import { logFailure } from "./auth.ts";
import { authsuProfilePictures } from "./authsu-profile-pictures.ts";
import { catalogIndexTimeouts, withTimeout } from "./catalog-index.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import { lookupProfilePictures } from "./profile-pictures.ts";
import { NO_TIMING } from "./server-timing.ts";

/**
 * Who owns each shared Page a listing returns, as the caller may see them.
 *
 * A shared row names its owner as `owner: { key, name, picture? }` and the
 * caller's access as `role`. The owner's principal and email never leave the
 * Catalog: `key` stands in for the principal, so a client can tell two owners
 * with one name apart and keep one owner's Pages together across listing
 * pages. A row whose owner has no usable name carries no `owner`.
 */
export type ListedOwner = { key: string; name: string; picture?: string };
/** A shared row's owner as the access check reported it, by Page ID. Never
 * serialized: `attachOwners` turns it into each row's `owner`. */
export type Sharers = Map<string, { principal: string; name: string }>;

const OWNER_NAME_MAX = 256;
const encoder = new TextEncoder();

/**
 * The owner's display name as a shared row shows it, or null. A host record
 * stores the account's display name at creation, which is the principal when
 * the identity provider sent no name. That fallback and anything shaped like
 * an email address are withheld.
 */
export function listedOwnerName(name: unknown, principal: string): string | null {
  if (typeof name !== "string") return null;
  const shown = Array.from(name.trim()).slice(0, OWNER_NAME_MAX).join("");
  if (!shown || shown === principal || /\S@\S/u.test(shown)) return null;
  return shown;
}

/** The caller's access to a shared row: a grantable role, or null. */
export function listedRole(role: unknown): LinkRole | null {
  return MEMBER_ROLES.includes(role as LinkRole) ? (role as LinkRole) : null;
}

const ownerKeys = new Map<string, Promise<CryptoKey>>();

// The deployment's active session secret, as listing cursors use it. With no
// keyring the key lasts as long as this isolate, like a cursor's.
function ownerKeyMaterial(env: CatalogHostEnv): Promise<CryptoKey> {
  const secret = sessionKeyring(env)?.keys[0]?.secret ?? "";
  let key = ownerKeys.get(secret);
  if (!key) {
    const hmac = { name: "HMAC", hash: "SHA-256" };
    key = secret
      ? crypto.subtle
          .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
          .then((material) =>
            crypto.subtle.deriveKey(
              {
                name: "HKDF",
                hash: "SHA-256",
                salt: new Uint8Array(),
                info: encoder.encode("pages-list-owner-key-v1"),
              },
              material,
              { ...hmac, length: 256 },
              false,
              ["sign"],
            ),
          )
      : (crypto.subtle.generateKey({ ...hmac, length: 256 }, false, [
          "sign",
        ]) as Promise<CryptoKey>);
    ownerKeys.set(secret, key);
  }
  return key;
}

/**
 * An opaque key for `owner` in `caller`'s listings: the same owner gets the
 * same key on every page of a walk, two owners never share one, and it is a
 * keyed digest, so it names no account and differs for every caller.
 */
export async function ownerKey(env: CatalogHostEnv, caller: string, owner: string) {
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await ownerKeyMaterial(env),
      encoder.encode(JSON.stringify([caller, owner])),
    ),
  );
  let binary = "";
  for (const byte of digest.subarray(0, 12)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
}

/** Cached profile pictures for `principals`, from the store the deployment's
 * identity provider fills. Empty on any failure or slow read. */
async function ownerPictures(env: CatalogHostEnv, principals: string[]) {
  try {
    const kilo = (env as { PAGES_KILO_APP_URL?: string }).PAGES_KILO_APP_URL;
    return await withTimeout(
      env.PAGES_AUTHSU_URL
        ? authsuProfilePictures(env, principals)
        : kilo
          ? lookupProfilePictures(env.DB, principals)
          : Promise.resolve(new Map<string, string>()),
      catalogIndexTimeouts.read,
      "Owner picture read timed out",
    );
  } catch (error) {
    logFailure(error, "listing-owners");
    return new Map<string, string>();
  }
}

/**
 * Set `owner` on each listed shared row that has a named owner. One picture
 * read covers the distinct owners of the whole listing page. Nothing here
 * fails a listing: a row keeps its title and role with no `owner`, or an
 * `owner` with no `picture`.
 */
export async function attachOwners(
  env: CatalogHostEnv,
  caller: string,
  pages: { page_id: string; owner?: ListedOwner }[],
  sharers: Sharers,
  timing = NO_TIMING,
) {
  const listed = pages.flatMap((page) => {
    const sharer = sharers.get(page.page_id);
    return sharer ? [{ page, sharer }] : [];
  });
  if (!listed.length) return;
  try {
    const principals = [...new Set(listed.map(({ sharer }) => sharer.principal))];
    const [pictures, keys] = await Promise.all([
      timing.measure("owner_pictures", () => ownerPictures(env, principals)),
      Promise.all(principals.map((principal) => ownerKey(env, caller, principal))),
    ]);
    const keyOf = new Map(principals.map((principal, index) => [principal, keys[index]]));
    for (const { page, sharer } of listed) {
      const key = keyOf.get(sharer.principal);
      if (!key) continue;
      const picture = pictures.get(sharer.principal);
      page.owner = { key, name: sharer.name, ...(picture && { picture }) };
    }
  } catch (error) {
    logFailure(error, "listing-owners");
  }
}
