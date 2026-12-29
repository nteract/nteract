/**
 * A live table's life, from the create that reserves its slot to the tombstone
 * its last Page leaves. table-host.ts keeps the state in the object's `meta` and
 * runs the effects; the Catalog's side of a slot is table-slots.ts.
 *
 * States:
 * - absent: no table, and nothing owed to anyone.
 * - creating: a create is under way as `claim`, for `owner`, on Page `page_id`.
 *   The owner's Catalog may hold a slot for it. A create sent again goes on from
 *   here; one nobody finishes is `expired` by the alarm.
 * - live: the table can be read and written. It is on at least one Page.
 * - releasing: the slot is to be given back and the Catalog hasn't said it was.
 *   A table that was live has no rows, log or receipts by now. `gone` tells it
 *   from a create that failed.
 * - deleted: for good. Only this is kept, so a create sent again late can't make
 *   the table anew.
 *
 * Events:
 * - create: someone who may write Page `page_id` asked for the table.
 * - reserved / refused: the Catalog's answer. A refusal holds no slot.
 * - held: the Page recorded the table, so its purge will say so (`lastPageGone`).
 * - unheld: the Page refused it, after the slot was taken.
 * - expired: the alarm found the create unfinished.
 * - lastPageGone: the last Page the table was on, or was being made on, was
 *   permanently deleted.
 * - released: the Catalog gave slot `claim` back.
 *
 * A create runs its effects one at a time and feeds each answer in, while
 * `lastPageGone` can come between any two. So `held` in `releasing` is refused,
 * and a create can't finish on a Page that is gone.
 *
 * Effects:
 * - reserve, hold: ask the Catalog for the slot, then the Page to record it.
 * - open: write the table and its first edit.
 * - wipe: delete everything the table holds, in the same transaction.
 * - release: give the slot back, now and from the alarm until it is.
 */
import { defineMachine, reject, type TransitionResult } from "../shared/machine.ts";

type Claimed = { claim: string; owner: string };
export type TableLife =
  | { name: "absent" }
  | ({ name: "creating"; page_id: string } & Claimed)
  | ({ name: "live" } & Claimed)
  | ({ name: "releasing"; gone: boolean } & Claimed)
  | { name: "deleted" };
export type TableLifeEvent =
  | ({ type: "create"; page_id: string } & Claimed)
  | { type: "reserved" }
  | { type: "refused" }
  | { type: "held" }
  | { type: "unheld" }
  | { type: "expired" }
  | { type: "lastPageGone" }
  | { type: "released"; claim: string };
export type TableLifeEffect =
  | { type: "reserve" }
  | { type: "hold" }
  | { type: "open" }
  | { type: "wipe" }
  | { type: "release" };
type Result = TransitionResult<TableLife, TableLifeEffect>;

const release = ({ claim, owner }: Claimed, gone: boolean): Result => ({
  state: { name: "releasing", claim, owner, gone },
  effects: [...(gone ? [{ type: "wipe" as const }] : []), { type: "release" }],
});

function transition(state: TableLife, event: TableLifeEvent): Result {
  switch (state.name) {
    case "absent":
      if (event.type !== "create") return reject(state, "absent");
      return {
        state: {
          name: "creating",
          claim: event.claim,
          owner: event.owner,
          page_id: event.page_id,
        },
        effects: [{ type: "reserve" }],
      };
    case "creating":
      switch (event.type) {
        case "create":
          // Its first claim stands: the Catalog may hold a slot under it.
          return event.page_id === state.page_id
            ? { state, effects: [{ type: "reserve" }] }
            : reject(state, "another-page");
        case "reserved":
          return { state, effects: [{ type: "hold" }] };
        case "refused":
          return { state: { name: "absent" }, effects: [] };
        case "held":
          return {
            state: { name: "live", claim: state.claim, owner: state.owner },
            effects: [{ type: "open" }],
          };
        case "unheld":
        case "expired":
        case "lastPageGone":
          return release(state, false);
      }
      return reject(state, "creating");
    case "live":
      return event.type === "lastPageGone" ? release(state, true) : reject(state, "live");
    case "releasing":
      if (event.type !== "released") return reject(state, "releasing");
      if (event.claim !== state.claim) return reject(state, "another-claim");
      return { state: { name: state.gone ? "deleted" : "absent" }, effects: [] };
    case "deleted":
      return reject(state, "deleted");
  }
}

export const tableLifecycle = defineMachine<TableLife, TableLifeEvent, TableLifeEffect>({
  name: "table-lifecycle",
  states: ["absent", "creating", "live", "releasing", "deleted"],
  events: [
    "create",
    "reserved",
    "refused",
    "held",
    "unheld",
    "expired",
    "lastPageGone",
    "released",
  ],
  cases: {
    "creating/create": ["same-page", "another-page"],
    "releasing/released": ["gone", "never-made", "another-claim"],
  },
  initial: { name: "absent" },
  transition,
});
