/**
 * Live table slots in the owner's Catalog: one key, `table/<table_id>`, for each
 * table the account owns. They are normative for the count. The Catalog's queue
 * runs one request at a time, so a check and its write are one step.
 *
 * An account may have as many tables as it may have Pages (page-quota.ts), and
 * the two are counted apart. The count is a listing of the keys, read only when
 * a table is made, so there is no stored number to drift from them.
 *
 * A slot names the `claim` of the create that took it (table-lifecycle.ts), and
 * a release gives back only its own. A reserve says when it stops being good, so
 * one that waited in the queue can't take a slot its table has given up on.
 */
import { HttpError } from "./auth.ts";
import { listAll } from "./catalog.ts";
import { ownerPageLimit, type CatalogCreationHost } from "./catalog-creation.ts";
import { validPageLimit } from "./page-quota.ts";
import { validTableId } from "../shared/tables.ts";

/** Host only: the gateway never forwards /internal/* paths. */
export const TABLE_SLOT_PATH = "/internal/table-slot";
export type TableSlotRequest =
  | {
      action: "reserve";
      table_id: string;
      claim: string;
      /** ms: refused after this. */
      before: number;
      /** The owner's own limit, resolved by the gateway from their credential.
       * Absent when an editor of the owner's Page makes the table. */
      limit?: number;
      own: boolean;
    }
  | { action: "release"; table_id: string; claim: string };
type Slot = { claim: string; at: number };

const tableCount = (n: number) =>
  `${n.toLocaleString("en-US")} live ${n === 1 ? "table" : "tables"}`;

export function tableQuotaError(limit: number, count: number, own: boolean) {
  const [error, code] = own
    ? [
        limit === 0
          ? "Making live tables is turned off for this account."
          : `This account has reached its limit of ${tableCount(limit)}. Add rows or columns to a table it has, or delete a table that is no longer needed.`,
        "table_quota_exceeded",
      ]
    : [
        limit === 0
          ? "This Page's owner can't have live tables right now, and tables made on a Page count against its owner's limit. Ask the owner."
          : `This Page's owner has reached their limit of ${tableCount(limit)}. Tables made on a Page count against its owner's limit. Add to a table that is there, or ask the owner to delete a table they no longer need.`,
        "table_owner_quota_exceeded",
      ];
  return Object.assign(new HttpError(409, error, code), {
    details: { limit, ...(own && { count }) },
  });
}

/** Take or give back a slot in `owner`'s Catalog. */
export async function tableSlot(
  host: CatalogCreationHost,
  owner: string,
  body: Record<string, unknown>,
): Promise<{ ok: true }> {
  const { action, table_id: tableId, claim } = body;
  if (!validTableId(tableId) || typeof claim !== "string" || !claim)
    throw new HttpError(400, "Invalid table slot");
  const key = `table/${tableId}`;
  const held = await host.storage.get<Slot>(key);
  if (action === "release") {
    if (held?.claim === claim) await host.storage.delete(key);
    return { ok: true };
  }
  if (action !== "reserve" || typeof body.before !== "number")
    throw new HttpError(400, "Invalid table slot");
  if (Date.now() > body.before)
    throw new HttpError(503, "This table took too long to make. Try again.", "table_unavailable");
  if (held?.claim === claim) return { ok: true };
  if (!held) {
    const limit = validPageLimit(body.limit)
      ? (body.limit as number)
      : await ownerPageLimit(host, owner);
    const { size: count } = await listAll(host.storage, "table/");
    if (count >= limit) throw tableQuotaError(limit, count, body.own === true);
  }
  await host.storage.put(key, { claim, at: Date.now() } satisfies Slot);
  return { ok: true };
}
