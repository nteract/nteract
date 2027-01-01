import { blockChangeRefusal } from "../model/block-shape.ts";
import { commentsGenesis } from "../model/comments-doc.ts";
import { documentFeatures } from "../model/schema-features.ts";
import { sourcesGenesis } from "../model/sources-doc.ts";
import {
  extractStateTargets,
  stateChangeRefusal,
  type StateAdmissionHost,
} from "../model/state-shape.ts";
import { stateGenesis } from "../model/view-state-doc.ts";
import { viewGenesis } from "../model/view-doc.ts";
import { SOURCES_LABEL, STATE_LABEL, VIEW_LABEL } from "../shared/document-ids.ts";
import { BLOCKING, commentAdmission } from "../sync/comments.ts";
import { Refusal } from "../sync/host.ts";
import { COMMENTS_LABEL } from "./comments-store.ts";

export type HostAutomergeDoc = import("../sync/host.ts").HostAutomergeDoc;
export type HostConnection = import("../sync/host.ts").HostConnection;
export type HostDocument = import("../sync/host.ts").HostDocument;
export type ActorPrincipalLookup = import("../sync/host.ts").ActorPrincipalLookup;
export type StateModuleHost = StateAdmissionHost & {
  /** True while a deferred `set_view_state` journal intent awaits recovery. */
  pendingRecovery(): boolean;
  /** True when the Page is not active or is recovery-blocked. */
  blocked?(): boolean;
  /** Charge per-frame state rate limits; returns tripped scope or null. */
  chargeRate(principal: string, targets: readonly string[]): "view" | "principal" | "page" | null;
};
export type DocumentModuleHost = {
  isBlocked: (principal: string) => boolean;
  block: (principal: string, code: string) => void;
  state?: StateModuleHost;
};
export type DocumentModule = {
  type: "pages.page" | "pages.comments" | "pages.sources" | "pages.view" | "pages.state";
  kind: string;
  revisionLetter: string | null;
  revisionNoun: string;
  revisionField: string | null;
  writeAccess: true | "comment" | null;
  deniedWrites: "strip" | "refuse";
  writeAction: string | null;
  hostMessages: boolean;
  keyed?: boolean;
  derived?: Readonly<{ label: string; genesis: (uuid: string) => unknown }>;
  featureStamps?: (live: HostAutomergeDoc) => string[][];
  admit?: (
    conn: HostConnection,
    doc: HostDocument,
    live: HostAutomergeDoc,
    fresh: Uint8Array[],
    preview: HostAutomergeDoc,
    actorPrincipal: ActorPrincipalLookup,
    host: DocumentModuleHost,
  ) => HostAutomergeDoc;
  refused?: (
    conn: HostConnection,
    doc: HostDocument,
    refusal: Refusal,
    host: DocumentModuleHost,
  ) => void;
};

// The Page host's document type modules. The host serves a document by its
// `kind` and asks that kind's module every question whose answer depends on
// the document's type; it compares no kind itself. A Page's host serves one
// family: the Page document, its comments document, once the Page has a
// source its sources document, and one document per view it holds.
//
// A module is host code. The browser bundle reads the type registry
// (model/document-types.ts) and never imports this file.
//
// Members, and who asks:
//
//   type            the registered document type (model/document-types.ts)
//   kind            the short name PlainSync registers a document under, and
//                   the name logs, revision storage and journal entries use
//   revisionLetter  the first letter of the document's revision handles
//                   (revisions.ts), or null for a document the agent edge
//                   never names by handle
//   revisionNoun    what a refused handle's message names (revisions.ts)
//   revisionField   the receipt field that carries a write's revision handle
//                   (mutations.ts), or null with a null revisionLetter
//   writeAccess     the access a browser write needs, as the second argument
//                   to DocumentPolicy.account (PlainSync's role gate), or
//                   null when no browser writes the document: only the host
//                   does, through the journal and `admitTrusted`
//   deniedWrites    what a browser frame that carries changes gets when its
//                   author lacks writeAccess: "strip" drops the changes and
//                   the rest of the frame stands; "refuse" refuses the frame
//                   with a non-fatal `request_rejected`, so nothing of it is
//                   stored and the principal is not blocked
//   writeAction     the usage action an admitted browser write reports
//                   (usage-session.ts BrowserWrites), or null for none
//   hostMessages    whether the document carries the Page's host messages to
//                   its readers: who wrote each admitted change
//                   (`actor-profiles`), and for a browser that joins it,
//                   presence, activity and the actor snapshot (PlainSync)
//   featureStamps(live)
//                   optional: the document's own stored schema-feature
//                   stamps a browser must support to write it. The Page's
//                   stamp gates every document of the Page and comes from
//                   PlainSync's `pageFeatures`, not from here
//   admit(conn, doc, live, fresh, preview, actorPrincipal, host)
//                   a browser's changes, after the schema gate and history
//                   cap: returns the preview to store or throws a Refusal
//                   (PlainSync's SyncHost `admit` policy). Absent when
//                   writeAccess is null
//   derived         optional: `{ label, genesis(uuid) }` for a document the
//                   host derives from the Page: its UUID derived from the
//                   Page ID and `label` (shared/document-ids.ts
//                   derivedDocUuid), its first change the fixed `genesis`,
//                   so creating it twice stores one document
//   keyed           optional: true for a type a Page holds several documents
//                   of, each derived from the Page ID and its own key (a
//                   view id). Its journal entries name the document as
//                   `<kind>:<key>` (keyedDoc)
//   refused(conn, doc, refusal, host)
//                   optional: what the document's type does after a browser
//                   frame to it is refused (PlainSync's SyncHost `refused`)
//
// `host` is PlainSync's state a module may act on: `isBlocked(principal)`
// and `block(principal, code)` over the Page's comment-blocked principals.

/** The Page document: rich text blocks, written by editors.
 * @satisfies {Readonly<DocumentModule>}
 */
export const PAGE_MODULE = Object.freeze({
  type: "pages.page" as const,
  kind: "page",
  revisionLetter: "r",
  revisionNoun: "Page",
  revisionField: "revision",
  writeAccess: true as const,
  deniedWrites: "strip" as const,
  writeAction: "page.write",
  hostMessages: true,
  /**
   * Root and block shape admission (model/block-shape.ts): touched root keys
   * (`blocks`, `title`, `schema`, `page_id`, `footnote:<uuid>`), monotonic
   * host-known schema stamps, immutable `page_id`, text `title`, and block
   * `{ position, richText }` shape. A refusal is not fatal: the socket stays
   * open and the principal is not blocked. Host writes skip this check.
   */
  admit(_conn, _doc, live, fresh, preview) {
    const refused = blockChangeRefusal(preview, fresh, { before: live });
    if (refused) throw new Refusal(refused.code, refused.message);
    return preview;
  },
} satisfies Readonly<DocumentModule>);

/** The Page's comments document: threads anchored to the Page, written by
 * commenters under the comment rules.
 * @satisfies {Readonly<DocumentModule>}
 */
export const COMMENTS_MODULE = Object.freeze({
  type: "pages.comments" as const,
  kind: "comments",
  revisionLetter: "c",
  revisionNoun: "Page's comments",
  revisionField: "comment_revision",
  writeAccess: "comment" as const,
  deniedWrites: "strip" as const,
  writeAction: "comment.write",
  hostMessages: false,
  derived: Object.freeze({ label: COMMENTS_LABEL, genesis: commentsGenesis }),
  /** The comments document's own schema stamp gates its writes too. */
  featureStamps: (live) => [documentFeatures(live)],
  /** The comment rules (sync/comments.ts). A blocked principal's frames
   * are refused, and so is a change the rules forbid. */
  admit(conn, doc, live, fresh, preview, actorPrincipal, host) {
    return commentAdmission({
      isBlocked: (blocked) =>
        typeof blocked.principal === "string" && host.isBlocked(blocked.principal),
    })(conn, doc, live, fresh, preview, actorPrincipal);
  },
  /** A refusal that means the principal authored a forbidden comment change
   * blocks its comment writes on this Page. */
  refused(conn, _doc, refusal, host) {
    if (BLOCKING.has(refusal.code) && typeof conn.principal === "string")
      host.block(conn.principal, refusal.code);
  },
} satisfies Readonly<DocumentModule>);

/** The Page's named sources (model/sources-doc.ts): written by the host
 * alone, from edit_page set_source. A browser reads it; a browser frame that
 * changes it is refused, not stripped, so a client bug shows up as a
 * refusal and leaves nothing behind.
 * @satisfies {Readonly<DocumentModule>}
 */
export const SOURCES_MODULE = Object.freeze({
  type: "pages.sources" as const,
  kind: "sources",
  revisionLetter: "s",
  revisionNoun: "Page's sources",
  revisionField: "sources_revision",
  writeAccess: null,
  deniedWrites: "refuse" as const,
  writeAction: null,
  hostMessages: false,
  derived: Object.freeze({ label: SOURCES_LABEL, genesis: sourcesGenesis }),
} satisfies Readonly<DocumentModule>);

/** One of the Page's views (model/view-doc.ts): written by the host alone,
 * from edit_page set_view, and read-only to browsers like the sources
 * document. A view carries its own decimal `revision` in the document, which
 * set_view checks and its receipt returns as `view_revision`, so the agent
 * edge names no handle for it and it has no revision letter.
 * @satisfies {Readonly<DocumentModule>}
 */
export const VIEW_MODULE = Object.freeze({
  type: "pages.view" as const,
  kind: "view",
  revisionLetter: null,
  revisionNoun: "view",
  revisionField: null,
  writeAccess: null,
  deniedWrites: "refuse" as const,
  writeAction: null,
  hostMessages: false,
  keyed: true,
  derived: Object.freeze({ label: VIEW_LABEL, genesis: viewGenesis }),
} satisfies Readonly<DocumentModule>);

/** Shared live view state and cross-view channels for one Page
 * (model/view-state-doc.ts): written by editors directly over PlainSync and by
 * agents via edit_page set_view_state. Viewers, commenters, and render sockets
 * have writes stripped unrefused; invalid editor frames are refused non-fatally
 * so the Page's shared socket stays open for prose and comments.
 * @satisfies {Readonly<DocumentModule>}
 */
export const STATE_MODULE = Object.freeze({
  type: "pages.state" as const,
  kind: "state",
  revisionLetter: null,
  revisionNoun: "view state",
  revisionField: null,
  writeAccess: true as const,
  deniedWrites: "strip" as const,
  writeAction: null,
  hostMessages: false,
  derived: Object.freeze({ label: STATE_LABEL, genesis: stateGenesis }),
  admit(conn, _doc, live, fresh, preview, _actorPrincipal, host) {
    const stateHost = host.state;
    if (!stateHost)
      throw new Refusal("host_only", "View state admission is unavailable.", { fatal: false });
    if (stateHost.pendingRecovery())
      throw new Refusal("page_recovery_blocked", "A pending view-state edit is recovering.", {
        fatal: false,
      });
    if (stateHost.blocked?.())
      throw new Refusal("request_rejected", "Cannot update view state on this Page.", {
        fatal: false,
      });
    const principal = typeof conn.principal === "string" ? conn.principal : "unknown";
    const tripped = stateHost.chargeRate(principal, extractStateTargets(fresh));
    if (tripped)
      throw new Refusal(
        "state_rate_limited",
        `Too many view state updates (${tripped} rate limit).`,
        { fatal: false },
      );
    const refused = stateChangeRefusal(live, preview, fresh, stateHost);
    if (refused) throw new Refusal(refused.code, refused.message, { fatal: false });
    return preview;
  },
} satisfies Readonly<DocumentModule>);

/**
 * The documents a Page's host serves, in registration order.
 */
export const PAGE_FAMILY_MODULES: readonly Readonly<DocumentModule>[] = Object.freeze([
  PAGE_MODULE,
  COMMENTS_MODULE,
  SOURCES_MODULE,
  VIEW_MODULE,
  STATE_MODULE,
]);

/**
 * `kind → module` over `modules`. Two modules may not share a kind or a
 * revision letter, since both name a document in storage and on the agent
 * edge.
 */
export function modulesByKind(
  modules: readonly Readonly<DocumentModule>[] = PAGE_FAMILY_MODULES,
): Map<string, Readonly<DocumentModule>> {
  const byKind: Map<string, Readonly<DocumentModule>> = new Map();

  const letters: Set<string> = new Set();
  for (const module of modules) {
    if (byKind.has(module.kind)) throw new TypeError(`Two modules share kind ${module.kind}`);
    if (module.revisionLetter !== null && letters.has(module.revisionLetter))
      throw new TypeError(`Two modules share revision letter ${module.revisionLetter}`);
    byKind.set(module.kind, module);
    if (module.revisionLetter !== null) letters.add(module.revisionLetter);
  }
  return byKind;
}

/** The Page family's modules by kind. */
export const PAGE_FAMILY = modulesByKind(PAGE_FAMILY_MODULES);

/**
 * The name a journal entry gives one document of a keyed module:
 * `view:<view_id>`.
 */
export const keyedDoc = (module: Pick<DocumentModule, "kind">, key: string): string =>
  `${module.kind}:${key}`;

/**
 * The module of the document a journal entry names: a kind, or a keyed
 * module's `<kind>:<key>`. Undefined for neither.
 */
export function documentModule(
  doc: unknown,
  family: Map<string, Readonly<DocumentModule>> = PAGE_FAMILY,
): Readonly<DocumentModule> | undefined {
  if (typeof doc !== "string") return undefined;
  const split = doc.indexOf(":");
  if (split === -1) return family.get(doc);
  const module = family.get(doc.slice(0, split));
  return module?.keyed ? module : undefined;
}
