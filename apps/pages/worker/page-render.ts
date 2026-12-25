import type { DurableObjectState } from "@cloudflare/workers-types";
import type { HostEnv } from "./host-env.ts";
import { pageDocuments, recordDocumentFormats } from "../model/document-types.ts";
import { derivedDocumentId } from "./comments-store.ts";
import { logUsage } from "./usage.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { oauthGrantActive } from "./oauth-store.ts";
import { hostUploadCapability } from "./asset-uploads.ts";
import {
  RENDER_ASSET_PATH,
  RENDER_LINK_HEADER,
  RENDER_SESSION_PATH,
  RENDER_SYNC_PATH,
  canIssueRenderLink,
  exchangeRenderLink,
  issueRenderLink,
  renderIdentity,
  renderLinkIneligible,
  renderLinkRefusal,
  renderLinksEnabled,
  renderSessionCandidates,
  renderSessionRefusal,
  renderUnavailable,
  screenRenderLink,
  screenRenderSession,
  verifyRenderSession,
} from "./render-links.ts";
import { validAssetId } from "../shared/image-assets.ts";
import {
  type authenticate,
  HttpError,
  errorResponse,
  logFailure,
  json,
  withDomainAccess,
} from "./auth.ts";
import {
  PAGE_MODULE,
  SOURCES_MODULE,
  STATE_MODULE,
  TABLE_MODULE,
  VIEW_MODULE,
} from "./document-modules.ts";
import type { HOST_SENDER_ID } from "./plain-sync.ts";
import { DocumentPolicy } from "./policy.ts";
import { pageState } from "./access.ts";
import { CONTENT_ACTIVITY_KEY, type ContentActivity, acceptedTime } from "./content-activity.ts";
import { resolveInheritedAccess } from "./project-access.ts";
import type { AfterQueue } from "./serial-queue.ts";
import { requireView } from "./tool-reads.ts";
import {
  type PageStartupState,
  type StoredTitleProjection,
  recordAnswerable,
  storedTitleProjection,
} from "./page-startup.ts";
import { PAGE_UNAVAILABLE, linkUnavailable } from "./link-previews.ts";
import { PROJECTION_PENDING, TITLE_PROJECTION_KEY, catalogAnswer } from "./host-support.ts";
import {
  type HostHandle,
  type PageCreationIntent,
  type PageHostRecord,
  type PageIdentity,
  type PendingLifecycle,
  type SocketTerms,
  finishPageRequest,
  loadedPageValue,
  pageArguments,
} from "./page-host-types.ts";

/** What a render socket reads: the Page and its sources, views, shared
 * view state and live tables, never its comments. */
const RENDER_READABLE_KINDS: ReadonlySet<string> = new Set([
  PAGE_MODULE.kind,
  SOURCES_MODULE.kind,
  VIEW_MODULE.kind,
  STATE_MODULE.kind,
  TABLE_MODULE.kind,
]);

export interface PageRenderHost {
  readonly ctx: DurableObjectState;
  readonly env: HostEnv;
  readonly ready: Promise<void>;
  readonly startup: PageStartupState;
  readonly metadata: PageHostRecord | undefined;
  readonly policyMetadata: PageHostRecord | undefined;
  readonly pendingLifecycle?: PendingLifecycle;
  readonly handle?: HostHandle;
  readonly contentActivity?: ContentActivity;
  readonly policy?: DocumentPolicy;
  readonly sourcesUuid?: string;
  readonly stateUuid?: string;
  readonly serverSenderId?: typeof HOST_SENDER_ID;
  readonly renderSessionPins: WeakMap<Request, string>;
  linkIdentity(request: Request): ReturnType<typeof authenticate>;
  startupDecision(type: "catalog" | "document"): string;
  settledBoot(): Promise<void>;
  documentReady(): Promise<void>;
  hiddenRefusal(
    identity: PageIdentity,
    admissionRoute: boolean,
    metadata?: PageHostRecord,
  ): Error | undefined;
  deletedRefusal(
    identity: PageIdentity,
    admissionRoute: boolean,
    metadata?: PageHostRecord,
  ): Error | undefined;
  run(request: Request): Promise<Response | AfterQueue<Response>>;
  enqueue(request: Request): Promise<Response>;
  connect(request: Request, identity: PageIdentity, terms?: SocketTerms): Response;
  renderSocketTerms(request: Request): SocketTerms;
  sourcesView(): unknown;
  stateDoc(): unknown;
  viewDocumentIds(): Record<string, string>;
  readonly tables: import("./page-tables.ts").PageTables;
  viewReads(): Parameters<typeof requireView>[0];
}

/** linkPreview's answer, or the one refusal for every reason it has. */
export async function linkPreviewResponse(host: PageRenderHost, request: Request) {
  try {
    return await linkPreview(host, request);
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "status" in error &&
        typeof error.status === "number" &&
        error.status < 500
      )
    )
      logFailure(error, "link-preview-host");
    return Response.json(PAGE_UNAVAILABLE, { status: 404 });
  }
}

/**
 * A link preview's check (link-previews.ts): `{ page_id, title, state,
 * role, content_updated_at }` for a caller who may open this Page, or
 * linkUnavailable for anyone else.
 *
 * It decides as a shared-Page check from the record does
 * (catalogFromRecord), with the host record as the authority, except:
 *
 * - It claims no invitation. A pending invitee is refused like a
 *   stranger; opening the Page still claims it.
 * - It decides every refusal from the record without starting a boot
 *   itself. It starts or waits for one only for a reader it admitted
 *   whose title the record can't supply (no stored projection, or one not
 *   yet seen to land), and then decides again over the loaded record.
 * - It records no usage and writes no title projection, index report or
 *   Catalog entry. `identify` isn't used, so not even the cached Project
 *   access changes.
 *
 * Like every route, it can't stop the constructor booting a cold host
 * whose record starts eagerly, nor run()'s shared cleanup flushing
 * content activity that earlier requests deferred.
 *
 * State is `active`, or `trashed` for a caller who may restore it; anyone
 * else is refused for a Page in Trash. A Page whose recovery is blocked
 * answers as usual: its readers can still open it read only.
 */
async function linkPreview(host: PageRenderHost, request: Request) {
  // Only the caller's own credentials: an upload capability opens nothing.
  if (hostUploadCapability(request) !== undefined) throw linkUnavailable();
  // Who asks comes first, so a missing Page and a refused one do the same
  // work before they answer.
  const identity = await host.linkIdentity(request);
  for (;;) {
    const serve = host.startupDecision("catalog");
    if (serve === "record" || serve === "document") break;
    if (serve === "failed") throw linkUnavailable();
    await host.settledBoot();
  }
  const loaded = host.startup.name === "ready";
  const storage = host.ctx.storage;
  const [stored, creation, projection, activity, projectionPending] = await Promise.all([
    loaded ? (host.policyMetadata ?? host.metadata) : storage.get<PageHostRecord>("host/document"),
    storage.get<PageCreationIntent>("host/creation"),
    storage.get<StoredTitleProjection>(TITLE_PROJECTION_KEY),
    storage.get<{ content_updated_at?: string }>(CONTENT_ACTIVITY_KEY),
    storage.get<boolean>(PROJECTION_PENDING),
  ]);
  // A record this build can't answer from (recordAnswerable) is one the
  // boot refuses: refused here, without the boot.
  if (!stored || creation || host.pendingLifecycle || (!loaded && !recordAnswerable(stored)))
    throw linkUnavailable();
  const inherited =
    identity.principal === stored.owner
      ? { project: null, parents: [] }
      : await resolveInheritedAccess(host.env, stored).catch(() => ({
          project: null,
          parents: [],
        }));
  const admit = (metadata: PageHostRecord) => {
    const effective = {
      ...metadata,
      projectAccess: inherited.project,
      parentAccess: inherited.parents,
    };
    if (
      host.hiddenRefusal(identity, false, effective) ||
      host.deletedRefusal(identity, false, effective)
    )
      throw linkUnavailable();
    let access;
    try {
      access = new DocumentPolicy({ metadata: () => effective }).account(identity);
    } catch {
      throw linkUnavailable();
    }
    if (access.trashed && !access.canRestore) throw linkUnavailable();
    return effective;
  };
  let effective = admit(stored);
  let title, contentUpdatedAt;
  const projected = projectionPending === true ? null : storedTitleProjection(projection);
  if (loaded && host.handle) {
    title = host.handle.doc().title;
    contentUpdatedAt = host.contentActivity?.value ?? null;
  } else if (projected) {
    title = projected.title;
    contentUpdatedAt = acceptedTime(activity?.content_updated_at);
  } else {
    // An admitted reader whose title the record can't name. The startup
    // state is read now, not before the reads above: another request
    // (/api/sync and /api/saved skip the queue) may have started the boot,
    // or finished it, meanwhile. Start it, or wait for it, unless it
    // failed or the object is going away.
    if (host.startup.name === "failed" || host.startup.name === "abandoned")
      throw linkUnavailable();
    await host.documentReady();
    if (host.pendingLifecycle || !host.handle) throw linkUnavailable();
    effective = admit(loadedPageValue(host.policyMetadata ?? host.metadata, "metadata"));
    title = host.handle.doc().title;
    contentUpdatedAt = host.contentActivity?.value ?? null;
  }
  const answer = catalogAnswer(effective, identity, { title, contentUpdatedAt });
  return json({
    page_id: answer.page_id,
    title: answer.title,
    state: answer.state,
    role: answer.role,
    content_updated_at: answer.content_updated_at,
  });
}

/** Reject a render route before it may queue or boot documents: the
 * feature is off on this deployment, or its capability (the link on the
 * exchange, a session on the reads) doesn't open for this Page now. The
 * admitted request repeats verification and checks the OAuth grant and the
 * Page's access (render-links.ts). */
export async function screenRender(host: PageRenderHost, request: Request) {
  try {
    if (!renderLinksEnabled(host.env)) throw renderUnavailable();
    await host.ready;
    const at = { pageId: host.metadata?.pageId, now: Date.now() };
    if (new URL(request.url).pathname === RENDER_SESSION_PATH) {
      if (!(await screenRenderLink(host.ctx.storage, request.headers.get(RENDER_LINK_HEADER), at)))
        throw renderLinkRefusal();
    } else if (!(await screenRenderSession(host.ctx.storage, renderSessionCandidates(request), at)))
      throw renderSessionRefusal();
  } catch (error) {
    return errorResponse(error, "page");
  }
  return new URL(request.url).pathname === RENDER_SYNC_PATH
    ? host.run(request).then(finishPageRequest)
    : host.enqueue(request);
}

/**
 * A render route, after admission has checked the minter's read access
 * (render-links.ts). Each reads an active Page only. The exchange consumes
 * the link and answers the session token to the gateway, which sets it as
 * a cookie. Connect answers what a render page needs to read the Page and
 * its views and sources, and nothing about who minted the link: no
 * identity, role or grant, no comments document, profiles, activity or
 * presence, and no write access. It records no member name and caches no
 * title. The asset route authorizes a read of the Page's asset bytes. The
 * socket is a viewer's socket on the render terms (renderSocketTerms).
 */
export async function render(host: PageRenderHost, request: Request, identity: PageIdentity) {
  if (pageState(host.metadata) !== "active")
    throw new HttpError(410, "Page is in Trash", "page_trashed");
  const metadata = loadedPageValue(host.metadata, "metadata");
  const policy = loadedPageValue(host.policy, "access policy");
  policy.account(identity, false);
  const path = new URL(request.url).pathname;
  if (path === RENDER_SYNC_PATH)
    return host.connect(request, identity, host.renderSocketTerms(request));
  if (path === RENDER_SESSION_PATH) {
    const claims = await screenRenderLink(
      host.ctx.storage,
      request.headers.get(RENDER_LINK_HEADER),
      { pageId: metadata.pageId, now: Date.now() },
    );
    if (!claims) throw renderLinkRefusal();
    const { session, expires_at } = await exchangeRenderLink(
      host.ctx.storage,
      claims,
      metadata.owner,
    );
    logUsage(
      {
        action: "render.open",
        surface: "browser-sync",
        identity,
        pageId: metadata.pageId,
        outcome: "ok",
      },
      host.env,
    );
    return json({ page_id: metadata.pageId, session, expires_at });
  }
  const args = await pageArguments(request);
  if (args.page_id !== metadata.pageId) throw new HttpError(400, "Invalid render reference");
  if (path === RENDER_ASSET_PATH) {
    if (!validAssetId(args.asset_id)) throw new HttpError(400, "Invalid render reference");
    return json({ page_id: metadata.pageId });
  }
  return json({
    page_id: metadata.pageId,
    documentId: metadata.documentId,
    documents: pageDocuments(
      loadedPageValue(recordDocumentFormats(metadata), "document formats"),
      metadata.documentId,
      undefined,
      host.sourcesView()
        ? derivedDocumentId(loadedPageValue(host.sourcesUuid, "sources UUID"))
        : undefined,
      host.viewDocumentIds(),
      host.stateDoc()
        ? derivedDocumentId(loadedPageValue(host.stateUuid, "state UUID"))
        : undefined,
      host.tables.documentIds(),
    ),
    recordStorage: "automerge",
    serverSenderId: host.serverSenderId,
    canWrite: false,
    access: { canRead: true, canWrite: false, canComment: false },
  });
}

/**
 * A render socket reads the Page and its sources, views, and shared view
 * state and never its comments, writes nothing, takes no part in presence,
 * and renews against its session capability: the hop's own header, verified
 * again with its OAuth grant, never authenticate(). The rebuilt identity's
 * leases are derived again, so the socket ends at the capability's `exp` at
 * the latest.
 */
export function renderSocketTerms(host: PageRenderHost, request: Request): SocketTerms {
  // Renewal accepts the admitted session and no other. The pin is its
  // `jti`, which is exact: the session carries its link's id, the host
  // signs one session per link (the consumed id refuses a second exchange),
  // and the signature binds the id to that session's `exp`. Another valid
  // cookie on the request carries another id and never counts.
  const jti = host.renderSessionPins.get(request);
  if (jti === undefined) throw renderSessionRefusal();
  return {
    requiredTypes: [PAGE_MODULE.type],
    readableKinds: RENDER_READABLE_KINDS,
    readOnly: true,
    ephemeral: false,
    renew: async () =>
      withDomainAccess(
        renderIdentity(
          await verifyRenderSession(
            host.ctx.storage,
            renderSessionCandidates(request),
            host.metadata?.pageId,
            (grant) => oauthGrantActive(host.env, grant),
            Date.now(),
            jti,
          ),
        ),
        host.env,
      ),
  };
}

/** A one-time render link to this Page, or to one saved view when `viewId`
 * is set (render-links.ts issueRenderLink). */
function mintRenderLink(host: PageRenderHost, identity: PageIdentity, viewId: string | undefined) {
  return issueRenderLink(host.ctx.storage, {
    pageId: loadedPageValue(host.metadata, "metadata").pageId,
    viewId,
    identity,
    origin: pagesPublicOrigin({
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: loadedPageValue(
        host.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
        "public origin",
      ),
    }),
  });
}

/** Mint a one-time preview link for a saved view after the write commits
 * (render-links.ts). Runs outside the persisted receipt so every retry gets
 * a fresh link, and swallows minting failures so a committed write still
 * reports success. */
export async function viewPreview(host: PageRenderHost, identity: PageIdentity, viewId: string) {
  try {
    return await mintRenderLink(host, identity, viewId);
  } catch (error) {
    logFailure(error, "render-preview");
    return undefined;
  }
}

/**
 * `read_page` with `render: "link"`: a render link to the whole Page, or to
 * one saved view when `view_id` is set. Nothing else mints one from a read,
 * so ordinary reads mint nothing. The agent asked for the link, so each
 * condition under which `set_view` leaves out its preview is a refusal here.
 * It stores nothing, so a repeat makes another link. It records no member
 * name and publishes no presence: a browser reads the link later.
 */
export async function renderLink(
  host: PageRenderHost,
  identity: PageIdentity,
  args: Record<string, unknown>,
) {
  if (!renderLinksEnabled(host.env)) throw renderUnavailable();
  if (args.render === "image") throw renderUnavailable(true);
  if (args.render !== "link") throw new HttpError(400, 'render takes "link"', "invalid_arguments");
  if (Object.keys(args).some((key) => !["page_id", "view_id", "render"].includes(key)))
    throw new HttpError(
      400,
      "With render, read_page takes page_id and an optional view_id only",
      "invalid_read_selector",
    );
  if (!canIssueRenderLink(identity)) throw renderLinkIneligible();
  if (pageState(host.metadata) !== "active")
    throw new HttpError(410, "Page is in Trash", "page_trashed");
  const viewId = args.view_id;
  if (viewId !== undefined) requireView(host.viewReads(), viewId);
  const link = await mintRenderLink(host, identity, viewId as string | undefined);
  return {
    kind: "render_link",
    page_id: loadedPageValue(host.metadata, "metadata").pageId,
    ...link,
  };
}
