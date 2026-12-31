import { readAsset } from "./asset-reads.ts";
import { DOWNLOAD_AUTHORIZE_PATH, downloadRefusal } from "./asset-downloads.ts";
import { starterAssetResponse } from "./starter-assets.ts";
import { starterOffers } from "./starter-pages.ts";
import { emptyStateArt } from "./empty-state-art.ts";
import {
  DEPLOYMENT_THEME_PATH,
  deploymentThemeResponse,
  injectDeploymentTheme,
} from "./deployment-theme.ts";
import { deploymentBrandAssetResponse, injectDeploymentBrand } from "./deployment-brand.ts";
import { mixedImageRead } from "./mixed-image-read.ts";
import { DEFAULT_READ_BYTES } from "./tool-reads.ts";
import type { ImageManifest } from "../model/read-content.ts";
import { isMap } from "../model/view-record.ts";
import {
  anonymousToolList,
  authorizeAssetSource,
  authorizeCardImage,
  authorizeImage,
  authorizeUpload,
  forwarded,
  readUpstreamSources,
  requireProjectReader,
  withOwnOrigin,
} from "./gateway-forward.ts";
import {
  SOURCE_COPY_REQUIRED_HEADER,
  collectSourceCopies,
  resolveAndCopySources,
  sourceCopyRefusal,
} from "./source-copies.ts";
import { bodyAgent } from "./page-request.ts";
import { hasNonce } from "../model/nonce.ts";
import { handleLocalOidcRequest } from "@nteract/local-oidc";
import {
  assertSessionKeyring,
  beginServerOidcLogin,
  completeServerOidcLogin,
  deleteServerOidcSession,
  loadServerSession,
  SERVER_SESSION_COOKIE,
  serverOidcSessionStatus,
} from "@nteract/session";
import { sessionKeysFailure } from "./session-keys.ts";
import { PagesSecretsError, withPagesSecrets } from "./sts-secrets.ts";
import type { BundleBinding } from "./sts-secrets.ts";
import { authsuConfigFailure } from "./authsu-config.ts";
import { earlyFailureResponse } from "./error-page.ts";
import { httpsRedirect, withTransportSecurity } from "./transport-security.ts";
import {
  browserAccountMenu,
  browserSessionOptions,
  localPictureOrigin,
} from "./browser-account.ts";
import { logAuthEvent, sessionRowPrincipal } from "./auth-events.ts";
import { connectedAgentOf } from "./oauth-store.ts";
import { authsuProfilePictures } from "./authsu-profile-pictures.ts";
import { checkInlineBatchSize } from "../model/sources-doc.ts";
import { handleMcp } from "../mcp.ts";
import { withMcpAgent } from "./client-provenance.ts";
import {
  declaredLabels,
  logUsage,
  mcpClientLabel,
  requestClient,
  takeReplayedReceipt,
  usageDropped,
  usageOperation,
  withModernMcpClient,
} from "./usage.ts";
import { flushUsage } from "./usage-store.ts";
import { runScheduled } from "./scheduled.ts";
import {
  RENAMED_TOOLS,
  invalidArguments,
  invokeProjectApi,
  refusalCode,
  unknownOperation,
  withRefusalCode,
} from "./project-api.ts";
import { agentGuideResponse } from "../agent-guide.ts";
import { CLAUDE_PLUGIN_PATH, claudePluginResponse } from "../claude-plugin.ts";
import { CODEX_INSTALLER_PATH } from "../codex-installer.ts";
import { CODEX_PLUGIN_PATH, codexPluginResponse } from "../codex-plugin.ts";
import { connectAgentResponse } from "../connect-agent.ts";
import { handleOAuth, mcpAuthChallenge, withAuthsuChallenge } from "./oauth.ts";
import { handleAccountAuth } from "./account-auth.ts";
import { openCatalog } from "./catalog-recipients.ts";
import {
  cookieSessionIds,
  forgetServerAppSession,
  rememberedServerAppSession,
} from "./session-memo.ts";
import {
  ASSET_UPLOAD_OPERATION,
  uploadSource,
  uploadCapabilityToken,
  uploadRefusal,
} from "./asset-uploads.ts";
import { membershipsReady, organizationDirectory } from "./organization-memberships.ts";
import { beforeAnyChange, sessionStoreReady, type PagesD1Database } from "./isolate-setup.ts";
import { isBrowserNavigation, startingPage } from "./starting-page.ts";
import {
  browserSessionProvider,
  handleProviderDocument,
  handleProviderSignIn,
} from "./custom-providers.ts";
import { signInCallbackOptions } from "./sign-in-failure.ts";
import { localOidcStore } from "./local-oidc-store.ts";
import {
  authenticate,
  accountIdentity,
  authsuScopesNeeded,
  presentsAuthsuToken,
  maySharePages,
  requireSameOrigin,
  requireSharing,
  requireWrite,
  HttpError,
  errorResponse,
  logFailure,
  json,
  readJson,
  sessionTag,
} from "./auth.ts";
import { ADMISSION_ROUTES, admissionErrorResponse } from "./admission-reasons.ts";
import { buildAdvertisement } from "../shared/build-identity.ts";
import { advertiseBuild } from "./build-advertisement.ts";
import {
  bufferedResponse,
  readResponseJson,
  untilAborted,
  withinToolDeadline,
} from "./tool-deadline.ts";
import { BodyTooLargeError, isLoopbackHost, readBoundedText } from "./http-safety.ts";
import {
  RENDER_ASSET_PATH,
  RENDER_CONNECT_PATH,
  RENDER_LINK_HEADER,
  RENDER_SESSION_HEADER,
  RENDER_SESSION_PATH,
  RENDER_SYNC_PATH,
  renderCookieValues,
  renderLinkRefusal,
  renderLinkShaped,
  renderLinksEnabled,
  renderOriginRefusal,
  renderSessionCookie,
  renderSessionRefusal,
  renderUnavailable,
} from "./render-links.ts";
import { setResponseHeaders } from "./response-headers.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { ORGANIZATION_MEMBERS_PATH, organizationMembersRoute } from "./organization-members.ts";
import {
  handleAgentAvatarRead,
  handleAgentProfileRoutes,
  lookupAgentAvatars,
} from "./agent-profiles.ts";
import { handlePageProfiles } from "./profiles-route.ts";
import { enrichAccessProfilePictures, lookupProfilePictures } from "./profile-pictures.ts";
import {
  PREVIEW_MANAGE,
  publicPreviewResponse,
  publicProjectPreviewResponse,
} from "./published-preview.ts";
import { isProjectId } from "../shared/routes.ts";
import { handleSlackPreview } from "./slack-previews.ts";
import { catalogTitle } from "./catalog.ts";
import { PAGE_CARDS_MAX, parsePageCardIds, readPageCards } from "./page-cards.ts";
import { streamSharedCards } from "./shared-card-stream.ts";
import { CARD_THEME_HEADER } from "../shared/card-stream.ts";
import { cardObjectReaders, handleCardImage } from "./card-images.ts";
import {
  NO_TIMING,
  PHASE_TIMING_HEADER,
  TIMING_REQUEST_HEADER,
  attachTiming,
  createTiming,
  serverTimingEnabled,
  timingFor,
  withOpenTiming,
  withServerTiming,
} from "./server-timing.ts";
import { listArguments, tagFromSegment } from "./rest-api.ts";
import { catalogIndexTimeouts, withTimeout } from "./catalog-index.ts";
import { validPageId } from "./registration.ts";
import { authenticateAssets, handleImageAssets, privateImageResponse } from "./image-assets.ts";
import {
  COPY_REQUIRED_HEADER,
  copyHintedDatasets,
  copyRefusal,
  takeAssetHints,
} from "./dataset-copies.ts";
import { MAX_DEPTH } from "../model/location.ts";
import { requirePageIdArgument, requireSpaceIdArgument } from "./spaces.ts";
import { handleFileImport } from "./import-file.ts";
import {
  PROJECT_CONTENT_OPERATIONS,
  contentSelector,
  resolveProjectContent,
} from "./project-content.ts";
import { resolvePageQuota } from "./page-quota.ts";
import { holdUntilSettled } from "./request-hold.ts";
import {
  CARDS_LANE,
  CARDS_LANE_HEADER,
  CATALOG_LANE_HEADER,
  EVENT_OPERATIONS,
  INBOX_LANE,
  INBOX_OPERATIONS,
  SEARCH_LANE,
} from "./catalog-lanes.ts";
import { legibleEnv, withRepeatSafety } from "./host-busy.ts";
import { checkArguments, hostArguments } from "./tool-arguments.ts";
import { handleLinkPreview, readLinkRoute } from "./link-previews.ts";
import { agentShellResponse } from "./agent-shell.ts";
import { pageShellSlug, slugShellResponse } from "./page-shell.ts";
import { readPageRoute } from "../shared/routes.ts";
import { SOCIAL_CARD_PATH } from "../shared/social-card.ts";
import { siteShellResponse, socialCard, socialCardResponse } from "./site-tags.ts";
import { outputFrameAssets } from "./output-frame-config.ts";
import { libraryCatalogResponse } from "./library-catalog.ts";
import {
  TABLE_OPERATIONS,
  placeInsertedTables,
  tableRoute,
  tableTool,
  unplaceDeletedTables,
} from "./table-tools.ts";

type Args = Record<string, unknown>;
type Identity = Awaited<ReturnType<typeof authenticate>>;
type Timing = import("./server-timing.ts").ServerTimingRecorder;
type Context = import("./request-hold.ts").WaitUntilContext;
type Seen = { identity?: Identity };
type GatewayEnv = import("./project-content.ts").ProjectContentEnv &
  import("./library-catalog.ts").LibraryCatalogEnv &
  Parameters<typeof handleLocalOidcRequest>[1] &
  Parameters<typeof beginServerOidcLogin>[1] &
  Parameters<typeof authsuProfilePictures>[0] & {
    DB?: import("../types/pages.d.ts").PagesD1Database;
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string;
    PAGES_LIBRARY_ORIGIN?: string;
    PAGES_OUTPUT_FRAME_URL?: string;
    PAGES_CLOUDFLARE_WEB_ANALYTICS?: string;
    PAGES_RENDER_LINKS?: string;
    PAGES_THEME_TOKENS?: string;
    PAGES_BRAND_NAME?: string;
    PAGES_BRAND_MARK_URL?: string;
    PAGES_BRAND_MARK_DARK_URL?: string;
    STS?: BundleBinding;
    NOTEBOOK_CLOUD_APP_SESSION_KEYS?: string;
    PAGES_KILO_EXCHANGE_SECRET?: string;
    PAGES_SLACK_BOT_TOKEN?: string;
    PAGES_SLACK_SIGNING_SECRET?: string;
  };

async function decorateHtmlResponse(
  response: Response,
  env: GatewayEnv,
  url: URL | undefined,
  options: { anyStatus?: boolean } = {},
): Promise<Response> {
  const themed = await injectDeploymentTheme(response, env.PAGES_THEME_TOKENS, options);
  return injectDeploymentBrand(themed, env, { ...options, requestUrl: url });
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function responseRecord(body: unknown): Args {
  if (!isMap(body)) throw new HttpError(502, "The host returned an invalid response");
  return body;
}
const operations = new Set([
  "list_pages",
  // The library grid's cards. /api/tools only: no MCP tool describes it.
  "page_cards",
  // Body-text search (search-catalog.ts). Its MCP tool is listed only
  // where search is on (mcp.ts listedTools).
  "search_pages",
  // The account's comment inbox and its read marks
  // (comment-inbox-read.ts). MCP reads the inbox only as list_page_comments
  // without a Page, the `agents` view (mcp.ts); the marks are /api/tools only.
  ...INBOX_OPERATIONS,
  "create_page",
  "read_page",
  "read_asset",
  "read_page_changes",
  "list_page_comments",
  "read_page_presence",
  "report_comment_activity",
  "report_page_progress",
  ASSET_UPLOAD_OPERATION,
  "edit_page",
  "read_table",
  "edit_table",
  "delete_table",
  "manage_page_comment",
  "reply_page_comment",
  "delete_page",
  "restore_page",
  "purge_page",
  "move_page",
  "create_space",
  "list_spaces",
  "get_space",
  "update_space",
  "delete_project",
  "get_project_access",
  "manage_project_access",
  "get_page_access",
  "manage_page_access",
]);
/** Operations only the REST routes call (`PUT` and `DELETE`
 * /api/pages/<id>/tags/<tag>). Neither /mcp nor /api/tools names them. */
const REST_OPERATIONS = new Set(["put_page_tag", "delete_page_tag"]);
/** Operations only /mcp's `events/*` methods call (mcp-events.ts). No tool
 * and no other route names them. */
const EVENTS_TRANSPORT = "mcp-events";
/** Project operations, under their stored Space names where a rollback build
 * reads the same records (project-api.ts maps callers' Project names onto
 * these); delete_project has no older name. Each goes through the caller's
 * own Catalog, which calls the Project with the caller's credentials. */
const spaceOperations = [
  "create_space",
  "list_spaces",
  "get_space",
  "update_space",
  "delete_project",
];
/** Catalog-owned Page lifecycle operations and the Page route each one uses. */
export const lifecycleRoutes = {
  delete_page: "/internal/trash",
  restore_page: "/internal/restore",
  purge_page: "/internal/purge",
};
export const noop = async () => {};
/** A Page's owner Catalog, reached with a host request. It answers IDs
 * only; callers filter them with the caller's access. */
export const locationRequest = (query: Args) =>
  new Request("https://pages.internal/internal/location", {
    method: "POST",
    body: JSON.stringify(query),
  });
export const publicIdentity = ({ principal, displayName, driver }: Identity) => ({
  principal,
  displayName,
  driver,
});
/** Catalog operations that apply the account's Page limit, or report it. */
const QUOTA_OPERATIONS = new Set([
  "list_pages",
  "create_page",
  "register_page",
  "create_space",
  "delete_page",
  "restore_page",
]);
/** The resolved Page limit for a Catalog forward (page-quota.ts). It sits
 * beside `arguments`, never inside them, so a caller can't set it, and
 * /internal/catalog is reachable only through the host. Timed as `quota`. */
async function quotaFields(
  env: GatewayEnv,
  identity: Identity,
  operation: string,
  timing = NO_TIMING,
) {
  if (!QUOTA_OPERATIONS.has(operation)) return {};
  const listing = operation === "list_pages";
  const quota = await timing.measure("quota", () =>
    resolvePageQuota(env, identity, Date.now(), { includeFallback: listing, timing }),
  );
  return {
    page_limit: quota.limit,
    ...(listing && { page_fallback_limit: quota.fallbackLimit ?? quota.limit }),
  };
}

/** How many live tables the caller may own: as many as Pages. */
const tableLimit = async (env: GatewayEnv, identity: Identity) =>
  (await resolvePageQuota(env, identity)).limit;

/** Create `principal`'s Catalog in the background, near this Worker and so near
 * them (catalog-recipients.ts). */
function openInBackground(
  env: GatewayEnv,
  principal: string | Promise<string | null>,
  ctx: Context,
) {
  const opened = (async () => {
    const named = await principal;
    if (named) await openCatalog(env, named);
  })().catch((error) => logFailure(error, "catalog-placement"));
  holdUntilSettled(ctx, opened);
}

/**
 * `response`, a provider's or generic OIDC's answer. If it signs someone in,
 * their Catalog is created meanwhile, near this Worker and so near them, before
 * a Page or Project they open could create it near itself
 * (catalog-recipients.ts). The answer never waits for it.
 */
function openAfterSignIn(
  request: Request,
  env: GatewayEnv,
  response: Response,
  ctx: Context,
): Response {
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .find((value) => value.startsWith(`${SERVER_SESSION_COOKIE}=`));
  // A refused sign-in may clear the cookie, which leaves it empty.
  if (!cookie || cookie.endsWith("=") || !env.CATALOGS) return response;
  const session = rememberedServerAppSession(
    env,
    new Request(request.url, { headers: { cookie } }),
  );
  openInBackground(
    env,
    session.then((found) => found?.principal ?? null),
    ctx,
  );
  return response;
}

/** Ask the Catalog to time its phases on `internal`, a gateway forward, when
 * this request is timed. */
function askCatalogPhases(internal: Request, timing: Timing) {
  if (timing !== NO_TIMING) internal.headers.set(TIMING_REQUEST_HEADER, "1");
  return internal;
}

/** `response`, a Catalog answer, without its phase timings, which join
 * `timing` as `cat_` metrics. The header never leaves the gateway. */
function takeCatalogPhases(response: Response, timing: Timing) {
  const phases = response.headers.get(PHASE_TIMING_HEADER);
  if (phases === null) return response;
  timing.merge(phases, { prefix: "cat_" });
  const headers = new Headers(response.headers);
  headers.delete(PHASE_TIMING_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const READ_OPERATIONS = [
  "get_project_access",
  "get_page_access",
  "list_pages",
  "page_cards",
  "search_pages",
  "list_comment_inbox",
  // A subscription changes no Page. It hands its owner what this credential
  // can already read, so it needs no more than a read does.
  ...EVENT_OPERATIONS,
  "read_page",
  "read_asset",
  "read_page_changes",
  "read_table",
  "list_page_comments",
  "read_page_presence",
  "list_spaces",
  "get_space",
];

/** Whether repeating `operation` after a lost answer is safe: a read, a
 * progress renewal or clear (the lease names its session), or a write with a
 * valid nonce, whose receipt a repeat with the same nonce and arguments
 * returns. A progress creation is not: a repeat mints a second session and
 * the first one's lease is lost, so it gets lease advice. */
const safeToRepeat = (operation: string, args: Args) => {
  // Issuing an upload URL changes nothing; a repeat issues another one.
  if (operation === ASSET_UPLOAD_OPERATION) return true;
  // Tags are a set: adding or removing one twice changes nothing.
  if (REST_OPERATIONS.has(operation)) return true;
  if (operation === "report_comment_activity") return true;
  if (operation === "report_page_progress")
    return typeof args?.progress_id === "string" && typeof args?.lease_token === "string"
      ? true
      : "lease";
  return READ_OPERATIONS.includes(operation) || hasNonce(args);
};

/** Run one public tool call. `call` is the call as its caller sent it,
 * `{ transport, operation, args }` in the API's names, checked against the
 * arguments its operation takes (tool-arguments.ts) once the credential may
 * make the call: a credential that can't learns that first. */
async function invoke(
  request: Request,
  env: GatewayEnv,
  operation: string,
  input: unknown = {},
  seen?: Seen,
  call?: Parameters<typeof checkArguments>[0],
) {
  const rest = call?.transport === "http-rest";
  const events = call?.transport === EVENTS_TRANSPORT && EVENT_OPERATIONS.includes(operation);
  if (!operations.has(operation) && !(rest && REST_OPERATIONS.has(operation)) && !events)
    throw unknownOperation(operation, operations);
  if (!isMap(input)) throw invalidArguments();
  let args = hostArguments(operation, input);
  const identity = await authenticate(
    request,
    env,
    operation === "report_comment_activity" ? { oauthRoutes: ["/api/tools"] } : undefined,
  );
  if (seen) seen.identity = identity;
  if (
    [
      "get_project_access",
      "manage_project_access",
      "get_page_access",
      "manage_page_access",
    ].includes(operation)
  ) {
    requireSharing(identity);
    const read = operation.startsWith("get_");
    if (!read) requireWrite(identity);
    if (call) checkArguments(call, identity);
    if (operation.endsWith("project_access")) {
      requireSpaceIdArgument(args.space_id);
      const response = await env.CATALOGS.getByName(identity.principal).fetch(
        forwarded(request, "/internal/catalog", { operation, arguments: { ...args, read } }),
      );
      return enrichAccessProfilePictures(env.DB, response);
    }
    const pageId = requirePageIdArgument(args.page_id);
    const response = await env.PAGES.getByName(pageId).fetch(
      forwarded(request, "/internal/access", { ...args, read }),
    );
    return enrichAccessProfilePictures(env.DB, response);
  }
  if (!READ_OPERATIONS.includes(operation)) requireWrite(identity);
  if (call) checkArguments(call, identity);
  if (["get_space", "update_space", "delete_project"].includes(operation))
    requireSpaceIdArgument(args.space_id);
  if (operation === "page_cards") return await pageCards(request, env, identity, args);
  if (operation === "search_pages") return await searchPages(request, env, identity, args);
  if (INBOX_OPERATIONS.includes(operation) || events)
    return await commentInbox(request, env, identity, operation, args);
  if (
    [
      "list_pages",
      "create_page",
      "move_page",
      ...Object.keys(lifecycleRoutes),
      ...spaceOperations,
    ].includes(operation)
  ) {
    if (
      operation === "list_pages" &&
      args.include_cards !== undefined &&
      typeof args.include_cards !== "boolean"
    )
      throw new HttpError(400, "include_cards must be a boolean", "invalid_arguments");
    const catalogArgs =
      operation === "list_pages" && Object.hasOwn(args, "include_cards")
        ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== "include_cards"))
        : args;
    const timing = timingFor(request);
    const body = {
      operation,
      arguments: catalogArgs,
      ...(await quotaFields(env, identity, operation, timing)),
    };
    const safe = safeToRepeat(operation, catalogArgs);
    // `catalog` is the call as the gateway sees it: the Catalog's queue wait
    // and its work, which its own `cat_` phases break down.
    const response = await timing.measure("catalog", () =>
      withinToolDeadline(
        async (signal) =>
          takeCatalogPhases(
            await bufferedResponse(
              await withRepeatSafety(
                await untilAborted(
                  env.CATALOGS.getByName(identity.principal).fetch(
                    askCatalogPhases(forwarded(request, "/internal/catalog", body), timing),
                    { signal },
                  ),
                  signal,
                ),
                safe,
                signal,
              ),
              signal,
            ),
            timing,
          ),
        { safe },
      ),
    );
    return response;
  }
  if (TABLE_OPERATIONS.includes(operation))
    return withinToolDeadline(
      async (signal) =>
        bufferedResponse(
          await withRepeatSafety(
            await tableTool(request, env, operation, args, identity.principal, signal, async () =>
              tableLimit(env, identity),
            ),
            safeToRepeat(operation, args),
            signal,
          ),
          signal,
        ),
      { safe: safeToRepeat(operation, args) },
    );
  // A render link is for one Page, and its arguments name nothing else
  // (render-links.ts). With the feature off no Page host is asked; the host
  // checks the flag again. `render: undefined` is no render: the forwarded
  // JSON drops it, so the host answers an ordinary read.
  const render = operation === "read_page" && args.render !== undefined;
  if (render && !renderLinksEnabled(env)) throw renderUnavailable();
  if (render && Object.hasOwn(args, "project_id"))
    throw new HttpError(400, "render applies to a Page. Pass page_id.", "invalid_arguments");
  if (render && Object.keys(args).some((key) => !["page_id", "view_id", "render"].includes(key)))
    throw new HttpError(
      400,
      "With render, read_page takes page_id and an optional view_id only",
      "invalid_read_selector",
    );
  const projectId = PROJECT_CONTENT_OPERATIONS.has(operation) ? contentSelector(args) : null;
  const directPageId = projectId ? undefined : requirePageIdArgument(args.page_id);
  // Mapping, Page admission and response projection share one deadline.
  const safe = safeToRepeat(operation, args);
  return withinToolDeadline(
    async (signal) => {
      if (projectId) {
        await untilAborted(
          requireProjectReader(request, env, projectId, { opened: operation === "read_page" }),
          signal,
        );
        args = await resolveProjectContent(env, { ...args, project_id: projectId }, signal);
      }
      const pageId = directPageId ?? requirePageIdArgument(args.page_id);
      if (operation === "read_asset") {
        const resolve = (arguments_: Record<string, unknown>) =>
          untilAborted(
            env.PAGES.getByName(pageId).fetch(
              forwarded(request, "/internal/tool", { operation, arguments: arguments_ }),
            ),
            signal,
          );
        const admitted = await resolve(args);
        if (!admitted.ok) return bufferedResponse(admitted, signal);
        const resolved = responseRecord(await readResponseJson(admitted, signal));
        const result = await readAsset(
          env.PAGES_ASSETS,
          pageId,
          resolved.asset_id as string,
          args,
          signal,
        );
        if (result.delivery === "download" && !resolved.download_url) {
          const download = await resolve({
            page_id: pageId,
            asset_id: resolved.asset_id,
            representation: "download",
          });
          if (!download.ok) return bufferedResponse(download, signal);
          Object.assign(resolved, await readResponseJson(download, signal));
        }
        return privateImageResponse(
          json({
            ...result,
            ...resolved,
            ...(projectId && { kind: "project", project_id: projectId }),
          }),
        );
      }
      if (operation === ASSET_UPLOAD_OPERATION && Object.hasOwn(args, "file")) {
        if (Object.keys(args).some((key) => !["page_id", "file", "source"].includes(key)))
          throw new HttpError(
            400,
            `With file, ${ASSET_UPLOAD_OPERATION} takes page_id (or project_id) and file, with optional source`,
            "invalid_arguments",
          );
        // Transfer bytes at the Worker edge; access stays with the Page host.
        const imported = await untilAborted(
          handleFileImport(request, env, {
            pageId,
            file: args.file,
            source: uploadSource(args.source),
            authorize: (write, completion) =>
              authorizeImage(request, env, pageId, write, completion),
          }),
          signal,
        );
        if (!projectId || !imported.ok) return bufferedResponse(imported, signal);
        // Named as every Project-addressed answer is, below.
        const body = responseRecord(await readResponseJson(imported, signal));
        return json({ ...body, kind: "project", project_id: projectId }, imported.status);
      }
      // Transient and storage failures use this request's repeat safety,
      // as a timeout does.
      const forward = async (extra: Args) =>
        withRepeatSafety(
          await untilAborted(
            env.PAGES.getByName(pageId).fetch(
              forwarded(request, "/internal/tool", { operation, arguments: args, ...extra }),
              { signal },
            ),
            signal,
          ),
          safe,
          signal,
        );
      let response;
      if (operation === "edit_page") {
        const inserted = args.operations;
        const refused = await placeInsertedTables(request, env, pageId, inserted, signal, {
          check: true,
        });
        if (refused) return bufferedResponse(refused, signal);
        const destination = { page_id: pageId, project_id: projectId ?? undefined };
        const sourceRefs = collectSourceCopies(args, destination);
        let hints;
        ({ args, hints } = takeAssetHints(args));
        // Inline set_source text past its JSON cap would pass the host's
        // request limit; refuse it here with the cap and the upload named.
        try {
          checkInlineBatchSize(args.operations);
        } catch (error) {
          if (
            !isMap(error) ||
            typeof error.status !== "number" ||
            typeof error.message !== "string"
          )
            throw error;
          throw new HttpError(
            error.status,
            error.message,
            typeof error.code === "string" ? error.code : undefined,
          );
        }
        const projectContent = projectId ? { project_content: true } : {};
        let sourceCopies: Record<string, unknown> | undefined;
        response = await forward({
          ...projectContent,
          ...(hints.size ? { asset_hints: [...hints.keys()] } : {}),
        });
        if (
          response.status === 409 &&
          response.headers.get(SOURCE_COPY_REQUIRED_HEADER) === "required"
        ) {
          const { source_ids } = responseRecord(await readResponseJson(response, signal));
          try {
            sourceCopies = await untilAborted(
              resolveAndCopySources({
                sourceIds: strings(source_ids),
                refs: sourceRefs,
                destination,
                bucket: env.PAGES_ASSETS,
                readUpstreamGroup: (container, items) =>
                  readUpstreamSources(request, env, container, items, signal),
              }),
              signal,
            );
          } catch (error) {
            return sourceCopyRefusal(error);
          }
          response = await forward({
            ...projectContent,
            source_copies: sourceCopies,
            ...(hints.size ? { asset_hints: [...hints.keys()] } : {}),
          });
          if (
            response.status === 409 &&
            response.headers.get(SOURCE_COPY_REQUIRED_HEADER) === "required"
          ) {
            await response.body?.cancel();
            return Response.json(
              { error: "Source copy could not be completed", code: "internal_error" },
              { status: 500 },
            );
          }
        }
        if (response.status === 409 && response.headers.get(COPY_REQUIRED_HEADER) === "required") {
          const { asset_ids } = responseRecord(await readResponseJson(response, signal));
          try {
            await untilAborted(
              copyHintedDatasets({
                assetIds: strings(asset_ids),
                hints,
                destination,
                bucket: env.PAGES_ASSETS,
                authorizeSource: (source) => authorizeAssetSource(request, env, source, signal),
              }),
              signal,
            );
          } catch (error) {
            return copyRefusal(error);
          }
          // Every asset is on this Page now, or the edit is refused as it
          // would be without asset_from. Edit access is checked again.
          response = await forward({
            ...projectContent,
            ...(sourceCopies && { source_copies: sourceCopies }),
          });
        }
        if (response.ok) {
          const unplaced = await placeInsertedTables(request, env, pageId, inserted, signal);
          // The same nonce again returns the edit's receipt and places the
          // table. For any other refusal the node offers to share it.
          if (unplaced && (unplaced.status >= 500 || unplaced.status === 429)) {
            await response.body?.cancel();
            return bufferedResponse(await withRepeatSafety(unplaced, safe, signal), signal);
          }
          await unplaced?.body?.cancel();
          if (
            Array.isArray(inserted) &&
            inserted.some((op) => isMap(op) && op.op === "delete_node")
          ) {
            const { status } = response;
            const receipt = responseRecord(await readResponseJson(response, signal));
            const settled = await unplaceDeletedTables(
              request,
              env,
              pageId,
              receipt.result,
              signal,
            );
            if (settled instanceof Response)
              return bufferedResponse(await withRepeatSafety(settled, safe, signal), signal);
            response = json(
              { ...receipt, ...(settled.length && { unshared_tables: settled }) },
              status,
            );
          }
        }
      } else response = await forward({});
      if (!response.ok || render || (operation !== "read_page" && !projectId))
        return bufferedResponse(response, signal);
      const body = responseRecord(await readResponseJson(response, signal));
      // A project_id address answers only to a caller who can read the
      // Project; locationView then reports it as Project content. A direct
      // grant alone reads by document ID and is never told the Project.
      // Every other tool's answer names it as read_page does: kind project
      // beside project_id, so its link is the Project's, not the document's.
      if (projectId && operation !== "read_page") {
        delete body._owner;
        body.kind = "project";
        body.project_id = projectId;
        // Project content is excluded from render links.
        delete body.preview;
      } else await locationView(request, env, body, signal, args);
      if (
        operation === "read_page" &&
        args.include_images === true &&
        Array.isArray(body.image_asset_ids) &&
        body.image_asset_ids.length > 0
      ) {
        if (body.image_asset_ids.length) {
          const access = await untilAborted(authorizeImage(request, env, pageId, false), signal);
          if (!access.ok) return bufferedResponse(access, signal);
        }
        body.image_content = await mixedImageRead(
          env.PAGES_ASSETS,
          pageId,
          body.image_manifest as ImageManifest,
          args,
          signal,
        );
      }
      return json(body, response.status);
    },
    { safe },
  );
}

/** Which of `ids` the caller's Catalog allows cards for (page-cards.ts
 * allowedPageCards): `{ body: { allowed, principal } }`, or `{ refused }`
 * with the Catalog's own refusal. No Page document loads. */
async function allowedCards(
  request: Request,
  env: GatewayEnv,
  identity: Pick<Identity, "principal">,
  ids: string[],
) {
  const timing = timingFor(request);
  const internal = askCatalogPhases(
    forwarded(request, "/internal/catalog", {
      operation: "page_cards",
      arguments: { page_ids: ids },
    }),
    timing,
  );
  // The access step reads and never writes the Catalog, so it runs outside
  // the Catalog's queue (catalog-lanes.ts). `forwarded` drops every caller
  // header outside its allowlist, so only this line can set the lane.
  internal.headers.set(CARDS_LANE_HEADER, CARDS_LANE);
  // An <img> fetch sends no Origin; this request is the gateway's own.
  if (!internal.headers.has("origin"))
    internal.headers.set("origin", new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin);
  return timing.measure("catalog", () =>
    withinToolDeadline(async (signal) => {
      const response = takeCatalogPhases(
        await untilAborted(
          env.CATALOGS.getByName(identity.principal).fetch(internal, { signal }),
          signal,
        ),
        timing,
      );
      // A refusal passes through as the Catalog wrote it, JSON or not.
      if (response.status !== 200) return { refused: await bufferedResponse(response, signal) };
      return { body: responseRecord(await readResponseJson(response, signal)) };
    }),
  );
}

/**
 * page_cards (page-cards.ts). The caller's Catalog answers which IDs it
 * allows, outside its serial queue; the card objects are read here, so a
 * slow bucket never holds the account's listings or writes. Only the allowed
 * IDs reach the bucket.
 */
async function pageCards(request: Request, env: GatewayEnv, identity: Identity, args: Args) {
  const ids = parsePageCardIds(args.page_ids);
  const decided = await allowedCards(request, env, identity, ids);
  if (decided.refused) return decided.refused;
  const allowed = strings(decided.body.allowed);
  const bucket = env.PAGES_ASSETS;
  // Every R2 read is one `r2` run: a card object, and a legacy card's image
  // pointer.
  const timing = timingFor(request);
  const cards = bucket
    ? await readPageCards(ids, allowed, {
        ...cardObjectReaders(bucket, (read) => timing.measure("r2", read)),
        onError: (error) => logFailure(error, "page-cards"),
      })
    : Object.fromEntries(ids.map((id) => [id, null]));
  return json({ cards, principal: decided.body.principal ?? identity.principal });
}

/**
 * Attach up to PAGE_CARDS_MAX cards from the assets bucket to a 200 list_pages
 * response when the library grid asked for `include_cards`. Every Page in
 * `pages` was just authorized by the caller's Catalog, so no second Catalog
 * hop or shared-Page re-check runs, and card reads run outside the Catalog's
 * serial queue under readPageCards' own bounded deadline.
 */
async function withListedCards(
  response: Response,
  env: GatewayEnv,
  timing: ReturnType<typeof timingFor>,
  theme: string | null,
): Promise<Response> {
  const listed = responseRecord(await response.json());
  const rawPages = Array.isArray(listed.pages) ? listed.pages : [];
  const cardIds = [
    ...new Set(
      rawPages
        .slice(0, PAGE_CARDS_MAX)
        .map((page) => (isMap(page) && typeof page.page_id === "string" ? page.page_id : null))
        .filter((id): id is string => id !== null),
    ),
  ];
  const bucket = env.PAGES_ASSETS;
  const cards =
    cardIds.length === 0
      ? {}
      : bucket
        ? await readPageCards(cardIds, cardIds, {
            ...cardObjectReaders(bucket, (read) => timing.measure("r2", read)),
            onError: (error) => logFailure(error, "page-cards"),
          })
        : Object.fromEntries(cardIds.map((id) => [id, null]));
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (bucket && (theme === "light" || theme === "dark")) {
    const stream = await streamSharedCards(bucket, rawPages, { ...listed, cards }, theme, headers);
    if (stream) return stream;
  }
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify({ ...listed, cards }), { status: response.status, headers });
}

/**
 * search_pages (search-catalog.ts), in the caller's own Catalog. It reads
 * the account's search index and never writes a Catalog key, so it runs in
 * the Catalog's `search` lane, outside its serial queue (catalog-lanes.ts),
 * under the tool deadline list_pages runs under. `args.space_id` is the
 * public `project_id` (project-api.ts).
 */
async function searchPages(request: Request, env: GatewayEnv, identity: Identity, args: Args) {
  const timing = timingFor(request);
  const internal = askCatalogPhases(
    forwarded(request, "/internal/catalog", { operation: "search_pages", arguments: args }),
    timing,
  );
  // `forwarded` drops every caller header outside its allowlist, so only
  // this line can set the lane.
  internal.headers.set(CATALOG_LANE_HEADER, SEARCH_LANE);
  return timing.measure("catalog", () =>
    withinToolDeadline(async (signal) =>
      takeCatalogPhases(
        await bufferedResponse(
          await withRepeatSafety(
            await untilAborted(
              env.CATALOGS.getByName(identity.principal).fetch(internal, { signal }),
              signal,
            ),
            true,
            signal,
          ),
          signal,
        ),
        timing,
      ),
    ),
  );
}

/**
 * `list_comment_inbox` and `mark_comment_inbox_read`
 * (comment-inbox-read.ts), in the caller's own Catalog. They read and
 * write only the account's inbox tables, so they run in the Catalog's
 * `inbox` lane, outside its serial queue (catalog-lanes.ts), under the
 * tool deadline. Either operation is safe to send again: a mark names
 * message ids and a mark-all a cursor the inbox has already reached, so a
 * repeat reads nothing the first did not. A repeat can count as a thread's
 * latest mark (user-comment-inbox.ts pruneMarks); the mark naming a row's
 * newest message is kept whatever its age, so a read row stays read.
 *
 * MCP Events' operations (EVENT_OPERATIONS) take the same way. Each is safe to
 * send again too: a subscription's identity is what it names.
 */
async function commentInbox(
  request: Request,
  env: GatewayEnv,
  identity: Identity,
  operation: string,
  args: Args,
) {
  const timing = timingFor(request);
  const internal = askCatalogPhases(
    forwarded(request, "/internal/catalog", { operation, arguments: args }),
    timing,
  );
  // `forwarded` drops every caller header outside its allowlist, so only
  // this line can set the lane.
  internal.headers.set(CATALOG_LANE_HEADER, INBOX_LANE);
  return timing.measure("catalog", () =>
    withinToolDeadline(async (signal) =>
      takeCatalogPhases(
        await bufferedResponse(
          await withRepeatSafety(
            await untilAborted(
              env.CATALOGS.getByName(identity.principal).fetch(internal, { signal }),
              signal,
            ),
            true,
            signal,
          ),
          signal,
        ),
        timing,
      ),
    ),
  );
}

/** Headers on every render answer, refusals included: no search index, no
 * `Referer` from the render page, and no reader on another origin. */
const RENDER_HEADERS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["X-Robots-Tag", "noindex"],
  ["Referrer-Policy", "no-referrer"],
  ["Cross-Origin-Resource-Policy", "same-origin"],
]);
/** The exchange body is `{ "token": "<link>" }`, and a link is at most 4096
 * characters (operation-journal.ts openCapability). */
const RENDER_EXCHANGE_BYTES = 8 * 1024;
const RENDER_METHODS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  session: ["POST"],
  connect: ["GET"],
  sync: ["GET"],
  assets: ["GET", "HEAD"],
});
/** The query parameters the Page host's sync reads (Page.connect,
 * requirePlainSyncClient), and the only ones a sync hop carries. */
const RENDER_SYNC_PARAMS = Object.freeze(["sync", "formats", "schema_features"]);

/** The sync hop: an upgrade to the Page host's render socket carrying the
 * candidate session tokens and the sync parameters, and nothing else the
 * browser sent. */
function renderSyncHop(env: GatewayEnv, pageId: string, request: Request, sessions: string) {
  const url = new URL("https://pages.internal" + RENDER_SYNC_PATH);
  const sent = new URL(request.url).searchParams;
  for (const name of RENDER_SYNC_PARAMS)
    for (const value of sent.getAll(name)) url.searchParams.append(name, value);
  return env.PAGES.getByName(pageId).fetch(
    new Request(url, {
      headers: { upgrade: "websocket", [RENDER_SESSION_HEADER]: sessions },
    }),
  );
}

/** A hop to the Page host's render route: a new request carrying only the
 * capability this code read, so no cookie, bearer or `Origin` reaches it. */
const renderHop = (
  env: GatewayEnv,
  pageId: string,
  path: string,
  capability: [string, string],
  body: Record<string, unknown>,
) =>
  env.PAGES.getByName(pageId).fetch(
    new Request("https://pages.internal" + path, {
      method: "POST",
      headers: { "content-type": "application/json", [capability[0]]: capability[1] },
      body: JSON.stringify(body),
    }),
  );

/** The link token in an exchange body, and nothing else. A body that is not
 * `{"token": <string>}` is malformed; a string that can't be a link token
 * is a bad link, refused before any Page host is asked. */
async function renderExchangeToken(request: Request): Promise<string> {
  const refused = () =>
    new HttpError(
      400,
      'Send the render link\'s token as {"token": "<token>"}',
      "invalid_arguments",
    );
  let body: unknown;
  try {
    body = JSON.parse(await readBoundedText(request.body, RENDER_EXCHANGE_BYTES));
  } catch (error) {
    if (error instanceof BodyTooLargeError || error instanceof SyntaxError) throw refused();
    throw error;
  }
  if (!isMap(body) || Object.keys(body).length !== 1 || typeof body.token !== "string")
    throw refused();
  if (!renderLinkShaped(body.token)) throw renderLinkRefusal();
  return body.token;
}

/**
 * The render routes,
 * `/render/<page_id>/{session,connect,sync,assets/<asset_id>}`
 * (render-links.ts). They never call authenticate() and read no credential
 * but a render capability: the link in the exchange's body, the render
 * cookie on the reads and the socket. The Page host screens the capability,
 * rebuilds the minter's identity from it and runs its usual access check. A
 * socket's 101 passes back untouched, as on `/api/sync`.
 */
async function renderRoute(
  request: Request,
  env: GatewayEnv,
  pageId: string,
  route: "session" | "connect" | "sync" | "assets",
  assetId: string | undefined,
): Promise<Response> {
  let response: Response;
  try {
    if (!renderLinksEnabled(env)) throw renderUnavailable();
    const refusal = renderOriginRefusal(request, pagesPublicOrigin(env));
    if (refusal) throw refusal;
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page", "invalid_page_id");
    if (!RENDER_METHODS[route].includes(request.method))
      throw Object.assign(new HttpError(405, `Use ${RENDER_METHODS[route].join(" or ")}`), {
        allow: RENDER_METHODS[route].join(", "),
      });
    if (route === "session") {
      const token = await renderExchangeToken(request);
      const answer = await renderHop(
        env,
        pageId,
        RENDER_SESSION_PATH,
        [RENDER_LINK_HEADER, token],
        {
          page_id: pageId,
        },
      );
      if (!answer.ok) response = answer;
      else {
        const { session, expires_at } = responseRecord(await answer.json());
        const expiresAt = typeof expires_at === "string" ? Date.parse(expires_at) : NaN;
        if (typeof session !== "string" || !Number.isSafeInteger(expiresAt))
          throw new HttpError(502, "The host returned an invalid response");
        response = json({ page_id: pageId, expires_at });
        response.headers.set("Set-Cookie", renderSessionCookie(pageId, session, expiresAt));
      }
    } else {
      if (route === "sync" && request.headers.get("upgrade")?.toLowerCase() !== "websocket")
        throw new HttpError(426, "WebSocket upgrade required");
      const candidates = renderCookieValues(request.headers.get("cookie"));
      if (!candidates.length) throw renderSessionRefusal();
      const capability: [string, string] = [RENDER_SESSION_HEADER, candidates.join(",")];
      if (route === "sync") {
        const upgraded = await renderSyncHop(env, pageId, request, capability[1]);
        if (upgraded.status === 101) return upgraded;
        response = upgraded;
      } else
        response =
          route === "connect"
            ? await renderHop(env, pageId, RENDER_CONNECT_PATH, capability, { page_id: pageId })
            : privateImageResponse(
                await handleImageAssets(request, env, {
                  pageId,
                  assetId,
                  identify: () => undefined,
                  authorize: () =>
                    renderHop(env, pageId, RENDER_ASSET_PATH, capability, {
                      page_id: pageId,
                      asset_id: assetId,
                    }),
                }),
              );
    }
  } catch (error) {
    response = errorResponse(error, "render");
    const allow = isMap(error) && typeof error.allow === "string" ? error.allow : undefined;
    if (allow) response.headers.set("Allow", allow);
  }
  return setResponseHeaders(await withRefusalCode(response), [
    // Asset bytes keep privateImageResponse's own `private, no-store`.
    ...(route === "assets" ? [] : [["Cache-Control", "no-store"] as const]),
    ...RENDER_HEADERS,
  ]);
}

const moduleHintFields = new Set([
  "page_id",
  "include_content",
  "comments",
  "sources",
  "views",
  "include_images",
  "max_images",
  "max_image_bytes",
  "outline",
  "outline_offset",
  "outline_limit",
  "max_bytes",
]);

// The Page host already validated these arguments. Clients that spell out
// defaults or choose a shorter first outline still get module hints. Avoid
// the extra hop on targeted reads, later pages and reduced byte budgets.
function canSuggestModules(args: Args): boolean {
  if (args.include_images === true || args.outline_offset) return false;
  if (typeof args.max_bytes === "number" && args.max_bytes < DEFAULT_READ_BYTES) return false;
  return Object.keys(args).every((key) => moduleHintFields.has(key));
}

/**
 * Add what the caller may see of a read_page result's location. The Page
 * admitted the caller's read and names its owner. The owner's Catalog, the
 * only record of location, answers the Page's ancestor IDs and Project in
 * one call. Each ancestor and the Project then answer with the caller's own
 * credentials, so a breadcrumb or ID appears only when the caller could open
 * it: the chain stops at the first Page the caller cannot read, and space_id
 * appears only when the Project is readable. Direct access to a Page never
 * reveals its Project. This runs in the stateless gateway: a Page never calls
 * its owner's Catalog.
 */
async function locationView(
  request: Request,
  env: GatewayEnv,
  body: Args,
  signal: AbortSignal,
  args: Args,
) {
  const owner = body._owner;
  delete body._owner;
  body.kind = "page";
  body.breadcrumbs = [];
  // Each read, body included, is bounded by its own timeout and by the
  // request's deadline. Only the request deadline ends the whole view.
  const readable = async (
    namespace: GatewayEnv["PAGES"],
    name: string,
    outbound: Request,
    timeout = catalogIndexTimeouts.verify,
  ) => {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error("Location read timed out")), timeout);
    try {
      const response = await untilAborted(
        namespace.getByName(name).fetch(outbound, { signal: controller.signal }),
        controller.signal,
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      return responseRecord(await readResponseJson(response, controller.signal));
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      logFailure(error, "breadcrumbs");
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  };
  const location =
    typeof owner === "string"
      ? await readable(env.CATALOGS, owner, locationRequest({ page_id: body.page_id }))
      : null;
  if (!location) return;
  // Top-level Pages in Your items.
  if (!location.space_id && !location.parent_id) {
    body.space_id = null;
    body.parent_id = null;
    return;
  }
  if (
    !Array.isArray(location.ancestors) ||
    !location.ancestors.every((id): id is string => typeof id === "string")
  )
    return;
  const ancestors: string[] = location.ancestors.slice(0, MAX_DEPTH);
  const parents = await Promise.all(
    ancestors.map((pageId) =>
      readable(env.PAGES, pageId, forwarded(request, "/internal/catalog", {})),
    ),
  );
  const chain: Args[] = [];
  for (const [index, parent] of parents.entries()) {
    if (!parent || (parent.state && parent.state !== "active")) break;
    chain.unshift({ kind: "page", page_id: ancestors[index], title: catalogTitle(parent.title) });
  }
  const reachedRoot = location.complete && chain.length === location.ancestors.length;
  if (location.parent_id && chain.at(-1)?.page_id === location.parent_id)
    body.parent_id = location.parent_id;
  const space =
    typeof location.space_id === "string" && location.space_id
      ? await readable(
          env.PROJECTS,
          location.space_id,
          // Decorating a response never claims an invitation.
          forwarded(request, "/internal/space/read", {
            space_id: location.space_id,
            claim: false,
          }),
        )
      : null;
  if (space) {
    body.space_id = location.space_id;
    if (!location.parent_id) body.parent_id = null;
    // A Project's content document reads as the Project itself, only for a
    // caller who can read the Project.
    if (location.content) body.kind = "project";
    else if (
      location.state === "active" &&
      space.owner === owner &&
      space.space_id === location.space_id &&
      validPageId(space.document_id) &&
      canSuggestModules(args)
    ) {
      const hints = await readable(
        env.PAGES,
        space.document_id,
        forwarded(request, "/internal/project-modules", { owner, page_id: space.document_id }),
        // A cold Project must not hold a Page read for the full location timeout.
        Math.min(500, catalogIndexTimeouts.verify),
      );
      if (Array.isArray(hints?.modules) && hints.modules.length) {
        body.project_sources = hints.modules;
        if (hints.more) body.project_sources_more = true;
      }
    }
    // The whole chain is visible to whoever can read the Project in this build.
    if (reachedRoot) chain.unshift({ kind: "space", space_id: space.space_id, title: space.title });
  }
  body.breadcrumbs = chain;
  // Never displace requested content to fit optional hints. Count the
  // complete location and both hint fields, including UTF-8 module names.
  if (body.project_sources) {
    const budget = typeof args.max_bytes === "number" ? args.max_bytes : DEFAULT_READ_BYTES;
    if (new TextEncoder().encode(JSON.stringify(body)).byteLength > budget) {
      delete body.project_sources;
      delete body.project_sources_more;
    }
  }
}

/** Operation names a usage event may record: internal operations, the
 * public tool names that map onto them, and browser registration. */
const USAGE_OPERATIONS = new Set([
  ...operations,
  ...REST_OPERATIONS,
  ...EVENT_OPERATIONS,
  ...Object.values(RENAMED_TOOLS),
  "register_page",
]);

/** The largest failed answer whose body is read for its error code. */
const FAILURE_BODY_LIMIT = 64 * 1024;

/** A failed tool answer's error code and phase timings, for the usage record.
 * The code is the one a JSON caller sees: the body's own `code` (or
 * `error.code`), else what withRefusalCode adds for its status. The body is
 * read only when it is JSON and declares at most FAILURE_BODY_LIMIT bytes, or
 * declares no length. usageEvent keeps the code only when it is a code-shaped
 * token, and the body's `error_reason` only when it is a listed reason
 * (model/edit-refusals.ts); nothing else from the body is kept. Phases come from the request's
 * own recorder, since `Server-Timing` is set on the answer after this runs. */
async function failureDetail(response: Response, timing: Timing) {
  const detail = { phases: timing.header() || undefined };
  const length = Number(response.headers.get("content-length"));
  if (!(response.headers.get("content-type") ?? "").includes("json")) return detail;
  if (Number.isFinite(length) && length > FAILURE_BODY_LIMIT) return detail;
  try {
    const text = await response.clone().text();
    if (text.length > FAILURE_BODY_LIMIT) return detail;
    const body: unknown = JSON.parse(text);
    if (!isMap(body)) return detail;
    return {
      ...detail,
      errorCode:
        body.code ??
        (isMap(body.error) ? body.error.code : undefined) ??
        refusalCode(response.status, body),
      errorReason: body.error_reason,
    };
  } catch {
    // An unreadable body records the status alone.
  }
  return detail;
}

/** Records one usage event for a tool call (or, for MCP, a resource list or
 * read) on `surface` once its response is known. `seen` collects the identity
 * the caller authenticated. A create_page that created a Page also records
 * page.create with its id; a replayed receipt records only the call. A
 * read_page that made a render link, and an edit_page set_view that answered
 * with a preview link, also record render.link. */
function toolUsage(
  request: Request,
  surface: import("./usage.ts").UsageSurface,
  operation: unknown,
  args: unknown,
  kind: import("./usage.ts").UsageKind = "tool",
  env: GatewayEnv,
  timing = NO_TIMING,
) {
  const started = Date.now();
  const seen: Seen = {};
  const labels = requestClient(request);
  return {
    seen,
    async finish(received: Response) {
      const { response, replayed } = takeReplayedReceipt(received);
      try {
        const name = usageOperation(operation, USAGE_OPERATIONS);
        const length = Number(response.headers.get("content-length"));
        const failure = response.ok ? {} : await failureDetail(response, timing);
        const common = {
          surface,
          identity: seen.identity,
          labels,
          operation: name,
          kind,
          pageId: isMap(args) ? args.page_id : undefined,
          projectId: isMap(args) ? args.project_id : undefined,
          status: response.status,
          outcome: response.ok ? "ok" : `http_${response.status}`,
          latencyMs: Date.now() - started,
        };
        logUsage({ action: "tool.call", ...common, ...failure, bytes: length || undefined }, env);
        if (name === "read_page" && response.ok && isMap(args) && args.render !== undefined)
          logUsage({ action: "render.link", ...common }, env);
        if (
          name === "edit_page" &&
          response.ok &&
          isMap(args) &&
          Array.isArray(args.operations) &&
          args.operations.some((op) => isMap(op) && op.op === "set_view")
        ) {
          const body: unknown = await response.clone().json();
          if (isMap(body) && isMap(body.preview) && typeof body.preview.url === "string")
            logUsage({ action: "render.link", ...common }, env);
        }
        if (name === "create_page" && response.ok && !replayed) {
          const body: unknown = await response.clone().json();
          logUsage(
            {
              action: "page.create",
              ...common,
              pageId: isMap(body) ? body.page_id : undefined,
              projectId: (isMap(body) ? body.project_id : undefined) ?? common.projectId,
            },
            env,
          );
        }
      } catch {
        // Usage telemetry never fails the request.
        usageDropped();
      }
      return response;
    },
  };
}

/** A refused authsu bearer token gets the RFC 6750 challenge on every route it
 * may reach (401 `invalid_token`, 403 `insufficient_scope`), pointing at the
 * metadata of the resource the route belongs to (the MCP resource's for
 * `/mcp`, the app resource's for REST), so a REST client can recover as an MCP
 * client does. Routes catch their own refusals, so the challenge is added to
 * the answer here rather than where the error is thrown. */
async function challengeAuthsuRefusal(
  request: Request,
  env: GatewayEnv,
  response: Response,
): Promise<Response> {
  if (![401, 403].includes(response.status) || !presentsAuthsuToken(request, env)) return response;
  return withAuthsuChallenge(env, response, {
    scopes: authsuScopesNeeded(request),
    mcp: new URL(request.url).pathname === "/mcp",
  });
}

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: Context): Promise<Response> {
    const started = performance.now();
    // celld answers a stub fetch to a saturated object itself, with a plain
    // 503; the gateway is the first code that can name it (host-busy.ts).
    try {
      // Plain HTTP through Cloudflare is redirected before anything else runs
      // (transport-security.ts).
      const insecure = httpsRedirect(request, env);
      if (insecure) return insecure;
      // View library files are public build output: they answer before the
      // configuration checks and any account code, and never touch a
      // cookie (library-catalog.ts). `ctx` holds the archive of this
      // build's revision past the response.
      const library = await libraryCatalogResponse(request, env, ctx);
      if (library) return withTransportSecurity(request, library);
      // The governed runtime secrets come from the STS bundle on a deployment
      // that binds it; a bundle this build cannot read fails the request
      // instead of falling back to a Worker secret.
      let secured: GatewayEnv;
      try {
        secured = await withPagesSecrets(env);
      } catch (error) {
        if (!(error instanceof PagesSecretsError)) throw error;
        console.error("[pages-native]", {
          service: "nteract-pages-native",
          event: "config.secrets_unavailable",
          reason: error.message,
          transient: error.transient,
          timestamp: new Date().toISOString(),
        });
        const retryAfterSeconds = error.retryAfterSeconds ?? 5;
        return withTransportSecurity(
          request,
          error.transient
            ? earlyFailureResponse(request, {
                code: "secrets_unavailable",
                retryAfterSeconds,
              })
            : earlyFailureResponse(request, { code: "server_misconfigured" }),
        );
      }
      const misconfigured = sessionKeysFailure(secured, request);
      if (misconfigured) return withTransportSecurity(request, misconfigured);
      const authsuMisconfigured = authsuConfigFailure(secured, request);
      if (authsuMisconfigured) return withTransportSecurity(request, authsuMisconfigured);
      return withTransportSecurity(
        request,
        advertiseBuild(
          request,
          await challengeAuthsuRefusal(
            request,
            secured,
            await gateway.fetch(request, legibleEnv(secured), ctx, started),
          ),
        ),
      );
    } finally {
      flushUsage(env, ctx);
    }
  },
  async scheduled(controller: Parameters<typeof runScheduled>[0], env: GatewayEnv) {
    const secured = await withPagesSecrets(env);
    assertSessionKeyring(secured);
    await runScheduled(controller, secured);
  },
};

// The same home URL can answer with the library shell or a sign-in redirect.
function privateHome(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.append("Vary", "Accept, Cookie, Authorization, Sec-Fetch-Mode");
  return new Response(response.body, { status: response.status, headers });
}

/** How long `/api/auth/session` waits for the connected-agent lookup once the
 * rest of its answer is ready. Mutable so tests can shorten it. */
export const connectedAgentBounds = { graceMs: 150 };

const gateway = {
  async fetch(request: Request, env: GatewayEnv, ctx: Context, started: number): Promise<Response> {
    try {
      const url = new URL(request.url);
      // The test issuer is never mounted on a public hostname, even if a local
      // environment flag is accidentally copied into deployment configuration.
      if (env.NOTEBOOK_CLOUD_LOCAL_OIDC === "true" && isLoopbackHost(url.hostname)) {
        const local = await handleLocalOidcRequest(request, env, { store: localOidcStore(env.DB) });
        if (local) return local;
      }
      // The starters this deployment offers. A signed-in account also gets
      // the deployment's own Markdown for each, to preview it; without a
      // session the answer names the starters only. A starter that stores
      // assets is offered only where the asset bucket is bound.
      if (url.pathname === "/api/starters" && request.method === "GET") {
        // Only a refused credential means no session. Any other failure is
        // an error, so a signed-in account is never shown the bundled text
        // in place of the deployment's. A deployment with no Markdown of its
        // own answers everyone alike, so it doesn't wait on the session store.
        const offersTo = (signedIn: boolean) =>
          starterOffers(env as Record<string, unknown>, signedIn);
        const signedIn =
          !offersTo(true).some((offer) => offer.markdown !== undefined) ||
          (await authenticate(request, env).then(
            () => true,
            (error) => {
              if (error instanceof HttpError && (error.status === 401 || error.status === 403))
                return false;
              throw error;
            },
          ));
        return Response.json(offersTo(signedIn), {
          headers: { "cache-control": "private, no-store" },
        });
      }
      const starterAsset = starterAssetResponse(request, url.pathname);
      if (starterAsset) return starterAsset;
      if (url.pathname === "/connect")
        return await decorateHtmlResponse(await connectAgentResponse(request, env), env, url);
      if (url.pathname === CLAUDE_PLUGIN_PATH) return claudePluginResponse(request, env);
      if (url.pathname === CODEX_PLUGIN_PATH || url.pathname === CODEX_INSTALLER_PATH)
        return codexPluginResponse(request, env);
      if (url.pathname === DEPLOYMENT_THEME_PATH) return deploymentThemeResponse(request, env);
      const brandAsset = deploymentBrandAssetResponse(request, url, env);
      if (brandAsset) return brandAsset;
      if (url.pathname.startsWith("/empty-")) {
        const art = await emptyStateArt(request, url, env);
        if (art) return art;
      }
      const agentAvatarRoute = url.pathname.match(/^\/api\/agent-avatars\/([^/]+)$/);
      if (agentAvatarRoute) return await handleAgentAvatarRead(request, env, agentAvatarRoute[1]!);
      if (url.pathname === SOCIAL_CARD_PATH) return await socialCardResponse(request, env);
      if (url.pathname === "/api/slack/events")
        return await handleSlackPreview(request, env, {
          background:
            typeof ctx?.waitUntil === "function"
              ? (work: Promise<unknown>) => ctx.waitUntil?.(work)
              : undefined,
        });
      if (url.pathname === "/llms.txt" || url.pathname.startsWith("/llms/"))
        return agentGuideResponse(request, env);
      if (url.pathname === "/health") return json({ ok: true, ...buildAdvertisement() });
      // Only a browser opening the bare home URL should enter the sign-in flow.
      const signInHome =
        env.PAGES_SIGNED_OUT_HOME === "sign-in" &&
        request.method === "GET" &&
        url.pathname === "/" &&
        !url.search &&
        isBrowserNavigation(request);
      // The session route reports its phases, since Home waits for its answer.
      const sessionTiming =
        url.pathname === "/api/auth/session" &&
        request.method === "GET" &&
        !request.headers.has("authorization") &&
        serverTimingEnabled(env)
          ? createTiming()
          : NO_TIMING;
      const endSession = sessionTiming.start("total");
      if (sessionTiming !== NO_TIMING) attachTiming(request, sessionTiming);
      // A new isolate checks both schemas once. Nearly every signed-in request
      // reads its account's organizations after its session, so the second
      // check runs beside the first. A failed one is left to that read.
      if (
        env.DB &&
        request.headers.has("cookie") &&
        url.pathname.startsWith("/api/") &&
        organizationDirectory(env)
      )
        void membershipsReady(env.DB as PagesD1Database, ctx).catch(noop);
      try {
        await sessionTiming.measure("setup", () =>
          beforeAnyChange(sessionStoreReady(request, env, signInHome, ctx)),
        );
      } catch (error) {
        if (!ADMISSION_ROUTES.includes(url.pathname)) throw error;
        if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
          logFailure(error, "gateway");
        return admissionErrorResponse(error, { stage: "gateway" });
      }
      if (signInHome) {
        const session = await loadServerSession(env, request, Math.floor(Date.now() / 1000));
        if (!session)
          return privateHome(
            new Response(null, {
              status: 302,
              headers: { Location: "/api/auth/login?return_to=%2F" },
            }),
          );
        // The viewer already opens the library at /. Serve the normal shell below.
      }
      const providerDocument = handleProviderDocument(request, env);
      if (providerDocument) return providerDocument;
      const oauth = await handleOAuth(request, env, ctx, () =>
        browserSessionProvider(env, request),
      );
      if (oauth) return await decorateHtmlResponse(oauth, env, url, { anyStatus: true });
      if (url.pathname === "/whoami") {
        if (request.method !== "GET") {
          const response = json({ error: "Use GET" }, 405);
          response.headers.set("allow", "GET");
          return response;
        }
        const identity = await authenticate(request, env);
        return json({
          account: accountIdentity(identity),
          credential: { kind: identity.credentialKind, can_write: identity.canWrite },
        });
      }
      // A provider that names the person early gets their Catalog a head start:
      // Home asks for it moments after this answer. A sign-in that then fails
      // leaves an empty Catalog, which their next one finds.
      let opening = false;
      const providerSignIn = await handleProviderSignIn(request, env, ctx, (principal) => {
        if (!env.CATALOGS) return;
        opening = true;
        openInBackground(env, principal, ctx);
      });
      if (providerSignIn)
        return opening ? providerSignIn : openAfterSignIn(request, env, providerSignIn, ctx);
      if (url.pathname === "/api/auth/login" && request.method === "GET")
        return beginServerOidcLogin(request, env);
      if (url.pathname === "/oidc")
        return openAfterSignIn(
          request,
          env,
          await completeServerOidcLogin(request, env, noop, signInCallbackOptions(env)),
          ctx,
        );
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        requireSameOrigin(request, env);
        // The audit line names who signed out; a missing or unreadable
        // session still signs out.
        const signedIn = await loadServerSession(env, request, Math.floor(Date.now() / 1000)).catch(
          () => null,
        );
        const signedOut = await deleteServerOidcSession(request, env);
        await forgetServerAppSession(env, request);
        if (signedIn)
          await logAuthEvent({
            action: "sign_out",
            principal: sessionRowPrincipal(signedIn),
            credential: "oidc",
          });
        return signedOut;
      }
      const account = await handleAccountAuth(request, env);
      if (account) return account;
      if (url.pathname === "/api/auth/session" && request.method === "GET") {
        let refreshed;
        // For the header's Connect agent button. It starts with the first of
        // the session's own reads, so the answer rarely waits for it.
        let agent: ReturnType<typeof connectedAgentOf> | undefined;
        if (!request.headers.has("authorization")) {
          agent = cookieSessionIds(env, request).then((ids) => connectedAgentOf(env, ids));
          refreshed = await sessionTiming.measure("status", () =>
            serverOidcSessionStatus(request, env, noop, {
              ...browserSessionOptions(env),
              provider: browserSessionProvider(env, request),
              hold: (work) => holdUntilSettled(ctx, work),
            }),
          );
          // A renewal may have changed or ended the session; the expiry
          // below comes from the row as it is now.
          await forgetServerAppSession(env, request);
          if (!refreshed.ok) return refreshed;
        }
        let identity = null;
        try {
          identity = await authenticate(request, env);
        } catch (error) {
          if (!isMap(error) || error.status !== 401) throw error;
        }
        let sessionBody: Record<string, unknown> = { identity: null, canWrite: false };
        if (identity) {
          const accountControls = identity.credentialKind === "oidc";
          const accountMenu = await browserAccountMenu(request, env, identity);
          // Without an answer the button stays hidden, so a slow one is dropped.
          const known =
            accountControls && agent
              ? await sessionTiming
                  .measure("agent", () => withTimeout(agent, connectedAgentBounds.graceMs))
                  .catch(() => null)
              : null;
          const hasConnectedAgent =
            known && (known.principal === null || known.principal === identity.principal)
              ? known.connected
              : undefined;
          sessionBody = {
            identity: publicIdentity(identity),
            ...accountMenu,
            canWrite: identity.canWrite,
            expiresAt: identity.expiresAt,
            // This host serves account-auth.ts, which only a browser
            // session may call. A viewer shows Connected agents and Sign
            // out everywhere only when this is true.
            accountControls,
            ...(typeof hasConnectedAgent === "boolean" && { hasConnectedAgent }),
          };
        }
        const response = json(sessionBody);
        const cookie = refreshed?.headers.get("set-cookie");
        if (cookie) response.headers.set("set-cookie", cookie);
        endSession();
        return identity ? withServerTiming(response, sessionTiming) : response;
      }
      if (url.pathname === "/mcp") {
        requireSameOrigin(request, env);
        if (await anonymousToolList(request)) {
          // Tool definitions are static and carry no account data. Every other
          // method needs a credential.
          return await handleMcp(
            request,
            async () => {
              throw new HttpError(401, "Sign in to call Pages tools");
            },
            env,
          );
        }
        const identity = await beforeAnyChange(authenticate(request, env));
        return await handleMcp(
          request,
          async (operation, args, { kind = "tool", agent, client } = {}) => {
            // A 2026-07-28 request (client present, possibly null) names its
            // client per request, never by a session it was issued.
            const mcpRequest =
              client === undefined ? request : await withModernMcpClient(request, client);
            const timing = serverTimingEnabled(env) ? createTiming() : NO_TIMING;
            const invocationRequest = attachTiming(withMcpAgent(mcpRequest, agent), timing);
            const usage = toolUsage(mcpRequest, "mcp", operation, args, kind, env, timing);
            // A refusal before invoke() authenticates still names the caller,
            // with the session the invocation request carries: for a
            // 2026-07-28 request, its client's, never a header it sent.
            usage.seen.identity =
              client === undefined
                ? identity
                : { ...identity, session: await sessionTag(mcpRequest, identity.principal) };
            let response;
            try {
              response = await invokeProjectApi(
                (internal, internalArgs) =>
                  invoke(invocationRequest, env, internal, internalArgs, usage.seen, {
                    transport: kind === "event" ? EVENTS_TRANSPORT : "mcp",
                    operation,
                    args,
                  }),
                operation,
                args,
              );
            } catch (error) {
              response = errorResponse(error, "mcp-operation");
            }
            return usage.finish(response);
          },
          env,
          {
            canShare: maySharePages(identity),
            onInitialize: (params) => {
              const declared = declaredLabels(request);
              const mcpClient = mcpClientLabel(params.clientInfo);
              logUsage(
                {
                  action: "mcp.initialize",
                  surface: "mcp",
                  identity,
                  labels: {
                    ...declared,
                    ...(!declared.client && mcpClient && { client: mcpClient }),
                    ...(mcpClient && { mcp_client: mcpClient }),
                  },
                  protocolVersion: params.protocolVersion,
                },
                env,
              );
            },
          },
        );
      }
      if (url.pathname === "/api/pages/register" && request.method === "POST") {
        const started = Date.now();
        const identity = await authenticate(request, env);
        requireWrite(identity);
        const args = await readJson(request);
        const quota = await quotaFields(env, identity, "register_page");
        const { response, replayed } = takeReplayedReceipt(
          await withinToolDeadline(async (signal) =>
            bufferedResponse(
              await untilAborted(
                env.CATALOGS.getByName(identity.principal).fetch(
                  forwarded(request, "/internal/catalog", {
                    operation: "register_page",
                    arguments: args,
                    ...quota,
                  }),
                  { signal },
                ),
                signal,
              ),
              signal,
            ),
          ),
        );
        // The browser creates a Page by registering it; a retry that replays
        // the stored receipt created nothing.
        if (response.ok && !replayed)
          logUsage(
            {
              action: "page.create",
              surface: "browser-sync",
              identity,
              labels: requestClient(request),
              operation: "register_page",
              pageId: isMap(args) ? args.page_id : undefined,
              status: response.status,
              outcome: "ok",
              latencyMs: Date.now() - started,
            },
            env,
          );
        return response;
      }
      if (url.pathname === "/api/tools" && request.method === "POST") {
        // Phase timings go only on an answer to a caller who authenticated.
        const timing = serverTimingEnabled(env) ? createTiming() : NO_TIMING;
        const endTotal = timing.start("total");
        let response;
        let usage = toolUsage(request, "http-tools", undefined, undefined, "tool", env, timing);
        try {
          const input = await readJson(request);
          const body = isMap(input) ? input : {};
          usage = toolUsage(
            request,
            "http-tools",
            body?.operation,
            body?.arguments,
            "tool",
            env,
            timing,
          );
          const invocationRequest = attachTiming(withMcpAgent(request, bodyAgent(body)), timing);
          const operation = body.operation;
          if (typeof operation !== "string") throw unknownOperation(operation, operations);
          response = await invokeProjectApi(
            (internal, internalArgs) =>
              invoke(invocationRequest, env, internal, internalArgs, usage.seen, {
                transport: "http-tools",
                operation,
                args: body.arguments,
              }),
            operation,
            body.arguments,
            { env },
          );
          // Only the browser tool route accepts include_cards. Attach the cards
          // after Project names and links are mapped, before streaming any bytes.
          if (
            operation === "list_pages" &&
            response.status === 200 &&
            isMap(body.arguments) &&
            body.arguments.include_cards === true &&
            body.arguments.in_trash !== true
          ) {
            response = await withListedCards(
              response,
              env,
              timing,
              body.arguments.cursor ? null : request.headers.get(CARD_THEME_HEADER),
            );
          }
        } catch (error) {
          response = errorResponse(error, "gateway");
        }
        const answer = await withRefusalCode(await usage.finish(response));
        endTotal();
        return usage.seen.identity ? withServerTiming(answer, timing) : answer;
      }
      if (url.pathname === "/api/pages") {
        // list_pages, with its query string as its arguments.
        let response;
        const timing = serverTimingEnabled(env) ? createTiming() : NO_TIMING;
        let usage = toolUsage(request, "http-rest", undefined, undefined, "tool", env, timing);
        try {
          if (request.method !== "GET") throw new HttpError(405, "Use GET");
          const args = listArguments(url.searchParams);
          usage = toolUsage(request, "http-rest", "list_pages", args, "tool", env, timing);
          const listing = attachTiming(withOwnOrigin(request, env), timing);
          response = await invokeProjectApi(
            (internal, internalArgs) =>
              invoke(listing, env, internal, internalArgs, usage.seen, {
                transport: "http-rest",
                operation: "list_pages",
                args,
              }),
            "list_pages",
            args,
            { env },
          );
        } catch (error) {
          response = errorResponse(error, "gateway");
        }
        return await withRefusalCode(await usage.finish(response));
      }
      const tagRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/tags\/([^/]+)$/);
      if (tagRoute) {
        // One tag of one Page: PUT adds it, DELETE removes it.
        const operation = { PUT: "put_page_tag", DELETE: "delete_page_tag" }[request.method];
        let args: { page_id: string; tag?: string } = { page_id: tagRoute[1] };
        let response;
        let usage = toolUsage(request, "http-rest", operation, args, "tool", env);
        try {
          if (!operation) throw new HttpError(405, "Use PUT or DELETE");
          args = { page_id: tagRoute[1], tag: tagFromSegment(tagRoute[2]) };
          response = await invoke(request, env, operation, args, usage.seen, {
            transport: "http-rest",
            operation,
            args,
          });
        } catch (error) {
          response = errorResponse(error, "gateway");
        }
        return await withRefusalCode(await usage.finish(response));
      }
      const render = /^\/render\/([^/]+)\/(session|connect|sync|assets\/([^/]+))$/.exec(
        url.pathname,
      );
      if (render)
        return await renderRoute(
          request,
          env,
          render[1],
          render[3] === undefined ? (render[2] as "session" | "connect" | "sync") : "assets",
          render[3],
        );
      const imageRoute = url.pathname.match(
        /^\/api\/(pages|projects)\/([^/]+)\/assets(?:\/([^/]+))?$/,
      );
      if (imageRoute) {
        const [, container, id, assetId] = imageRoute;
        // An upload capability from create_page_asset_upload authorizes one
        // thing: a POST of file bytes to its own Page's asset route. It never
        // reaches authenticate(), so it is never sent to the API-key verifier
        // or read as an OAuth token, and no other route accepts its scheme.
        if (url.searchParams.has("download")) {
          if (container !== "pages" || !assetId || !["GET", "HEAD"].includes(request.method))
            return await withRefusalCode(
              privateImageResponse(errorResponse(downloadRefusal(), "image-assets")),
            );
          const token = url.searchParams.get("download") ?? "";
          const download = privateImageResponse(
            await handleImageAssets(request, env, {
              pageId: id,
              assetId,
              identify: () => undefined,
              authorize: () =>
                env.PAGES.getByName(id).fetch(
                  new Request("https://pages.internal" + DOWNLOAD_AUTHORIZE_PATH, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-pages-download": token,
                      "x-pages-download-asset": assetId,
                    },
                    body: JSON.stringify({ page_id: id, asset_id: assetId }),
                  }),
                ),
            }),
          );
          if (download.ok)
            download.headers.set("Content-Disposition", `attachment; filename="${assetId}"`);
          download.headers.set("Referrer-Policy", "no-referrer");
          return await withRefusalCode(download);
        }
        const capability = uploadCapabilityToken(request);
        if (capability !== undefined) {
          if (container !== "pages" || assetId !== undefined || request.method !== "POST")
            return await withRefusalCode(
              privateImageResponse(errorResponse(uploadRefusal("misused"), "image-assets")),
            );
          return await withRefusalCode(
            await handleImageAssets(request, env, {
              pageId: id,
              identify: () => requireSameOrigin(request, env),
              authorize: (write, assetId) => authorizeUpload(request, env, id, capability, assetId),
            }),
          );
        }
        // A Project's assets belong to its content document.
        let pageId = id;
        if (container === "projects") {
          try {
            // The route's own credential check comes before the Project
            // lookup, which forwards the bearer to the Project host.
            await authenticateAssets(
              request,
              env,
              assetId === undefined && request.method === "POST",
            );
            await requireProjectReader(request, env, id);
            const target = await resolveProjectContent(
              env,
              { project_id: id },
              new AbortController().signal,
            );
            pageId = requirePageIdArgument(target.page_id);
          } catch (error) {
            return await withRefusalCode(
              privateImageResponse(errorResponse(error, "image-assets")),
            );
          }
        }
        // API-key clients upload here too; their refusals get a code as on /api/tools.
        return await withRefusalCode(
          await handleImageAssets(request, env, {
            pageId,
            assetId,
            authorize: (write) => authorizeImage(request, env, pageId, write),
            // A dataset copied from another Page: the source's own read check,
            // exactly as a read of its asset URL asks it.
            authorizeSource: (sourceId) => authorizeImage(request, env, sourceId, false),
          }),
        );
      }
      const profilesRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/profiles$/);
      if (profilesRoute) return await handlePageProfiles(request, env, profilesRoute[1]);
      const picturesRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/comment-author-pictures$/);
      if (picturesRoute) {
        if (request.method !== "POST") throw new HttpError(405, "Use POST");
        const identity = await authenticate(request, env);
        if (identity.credentialKind !== "oidc")
          throw new HttpError(403, "A signed-in browser session is required");
        const pageId = picturesRoute[1];
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
        const body = await readJson(request);
        const rawPrincipals = isMap(body) ? body.principals : undefined;
        const rawAgents = isMap(body) ? body.agents : undefined;
        const hasPrincipals = rawPrincipals !== undefined;
        const hasAgents = rawAgents !== undefined;
        if (
          !isMap(body) ||
          (!hasPrincipals && !hasAgents) ||
          (hasPrincipals &&
            (!Array.isArray(rawPrincipals) ||
              rawPrincipals.length > 50 ||
              rawPrincipals.some((p) => typeof p !== "string" || !p.length || p.length > 512))) ||
          (hasAgents &&
            (!Array.isArray(rawAgents) ||
              rawAgents.length > 50 ||
              rawAgents.some(
                (entry) =>
                  !isMap(entry) ||
                  typeof entry.principal !== "string" ||
                  !entry.principal.length ||
                  entry.principal.length > 512 ||
                  typeof entry.agent !== "string" ||
                  !entry.agent.length ||
                  entry.agent.length > 64,
              )))
        )
          throw new HttpError(
            400,
            "Provide up to 50 author principals or agent entries",
            "invalid_arguments",
          );
        const admitted = await env.PAGES.getByName(pageId).fetch(
          forwarded(request, "/internal/comment-authors", {
            principals: hasPrincipals ? rawPrincipals : [],
            ...(hasAgents && { agents: rawAgents }),
          }),
        );
        if (!admitted.ok) return admitted;
        const admittedBody = responseRecord(await admitted.json());
        const principals = admittedBody.principals;
        const admittedAgents = admittedBody.agents;
        if (
          !Array.isArray(principals) ||
          !principals.every((id): id is string => typeof id === "string") ||
          (admittedAgents !== undefined &&
            (!Array.isArray(admittedAgents) ||
              !admittedAgents.every(
                (entry): entry is { principal: string; agent: string } =>
                  isMap(entry) &&
                  typeof entry.principal === "string" &&
                  typeof entry.agent === "string",
              )))
        )
          throw new HttpError(502, "Invalid author list from the Page host");
        const pictures = env.PAGES_AUTHSU_URL
          ? await authsuProfilePictures(env, principals)
          : env.PAGES_KILO_APP_URL
            ? await lookupProfilePictures(env.DB, principals)
            : new Map<string, string>();
        const agentPictures = admittedAgents?.length
          ? await lookupAgentAvatars(env.DB, admittedAgents)
          : new Map<string, string>();
        return json({
          pictures: Object.fromEntries(pictures),
          ...(agentPictures.size && { agentPictures: Object.fromEntries(agentPictures) }),
        });
      }
      // A Project intro needs both Project membership and Page read access.
      // Resolve the content here so the browser cannot substitute a Page ID.
      const intro = url.pathname.match(/^\/api\/projects\/([^/]+)\/intro$/);
      if (intro && request.method === "GET") {
        const project = intro[1];
        if (!isProjectId(project)) throw new HttpError(400, "Invalid project");
        const identity = await authenticate(request, env);
        if (identity.credentialKind !== "oidc")
          throw new HttpError(403, "A signed-in browser session is required");
        const reader = withOwnOrigin(request, env);
        await requireProjectReader(reader, env, project);
        const target = await resolveProjectContent(env, { project_id: project }, request.signal);
        return await env.PAGES.getByName(requirePageIdArgument(target.page_id)).fetch(
          forwarded(reader, "/internal/project-intro", {}),
        );
      }
      const previewRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/open-preview$/);
      if (previewRoute && request.method === "POST") {
        const pageId = previewRoute[1];
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
        const identity = await authenticate(request, env);
        if (identity.credentialKind !== "oidc")
          throw new HttpError(403, "A signed-in browser session is required");
        const result = await env.PAGES.getByName(pageId).fetch(
          forwarded(request, "/internal/open-preview", {}),
        );
        if (result.status === 200) return result;
        // An unavailable preview never distinguishes a missing Page from
        // one the current user cannot open. Click gets normal diagnostics.
        await result.body?.cancel();
        return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
      }
      const snapshotRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/view-snapshot$/);
      if (snapshotRoute && request.method === "POST") {
        const pageId = snapshotRoute[1];
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
        requireWrite(await authenticate(request, env));
        return await env.PAGES.getByName(pageId).fetch(
          forwarded(request, "/internal/view-snapshot", await readJson(request)),
        );
      }
      const viewStateRoute = url.pathname.match(/^\/api\/pages\/([^/]+)\/view-state$/);
      if (viewStateRoute && request.method === "POST") {
        const pageId = viewStateRoute[1];
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
        requireWrite(await authenticate(request, env));
        return await env.PAGES.getByName(pageId).fetch(
          forwarded(request, "/internal/view-state", await readJson(request)),
        );
      }
      const table = await tableRoute(request, env, url.pathname, (identity) =>
        tableLimit(env, identity),
      );
      if (table) return table;
      const cardImageRoute = url.pathname.match(
        /^\/api\/pages\/([^/]+)\/card-image(?:\/([^/]+))?$/,
      );
      if (cardImageRoute) {
        const [, pageId, file] = cardImageRoute;
        // Reads are timed; an upload is not. Only a caller who authenticated
        // reaches authorizeRead, so only its answer carries the timings.
        const timing =
          request.method !== "PUT" && serverTimingEnabled(env) ? createTiming() : NO_TIMING;
        attachTiming(request, timing);
        const endTotal = timing.start("total");
        let authenticated = false;
        const answer = await handleCardImage(request, env, {
          pageId,
          file,
          authorizeUpload: (args) => authorizeCardImage(request, env, pageId, args),
          // A card image is read where its card is: page_cards' decision.
          authorizeRead: async (identity) => {
            authenticated = true;
            const decided = await allowedCards(request, env, identity, [pageId]);
            return (
              !decided.refused &&
              Array.isArray(decided.body?.allowed) &&
              decided.body.allowed.includes(pageId)
            );
          },
          recheckUpload: () => authorizeImage(request, env, pageId, false),
        });
        endTotal();
        return authenticated ? withServerTiming(answer, timing) : answer;
      }
      if (url.pathname === "/api/agents" || url.pathname.startsWith("/api/agents/")) {
        const response = await handleAgentProfileRoutes(request, env, url.pathname);
        if (response) return response;
      }
      if (url.pathname === "/api/link-preview") {
        await authenticate(request, env);
        const pageId = url.searchParams.get("page");
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");
        if (!["GET", "POST"].includes(request.method)) throw new HttpError(405, "Use GET or POST");
        const internal = forwarded(
          request,
          PREVIEW_MANAGE,
          request.method === "GET" ? { action: "read" } : await readJson(request),
        );
        if (!internal.headers.has("origin"))
          internal.headers.set(
            "origin",
            new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin,
          );
        return env.PAGES.getByName(pageId).fetch(internal);
      }
      if (url.pathname === ORGANIZATION_MEMBERS_PATH)
        return await organizationMembersRoute(request, env, await authenticate(request, env));
      if (url.pathname === "/api/access") {
        await authenticate(request, env);
        const pageId = url.searchParams.get("page");
        if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id", "invalid_page_id");
        if (!["GET", "POST"].includes(request.method)) throw new HttpError(405, "Use GET or POST");
        // This route forwards without invoke(), so it applies the same
        // argument step invoke() does: a role of CLEAR reaches the Page as null.
        const accessArgs = request.method === "POST" ? await readJson(request) : {};
        const internal = forwarded(request, "/internal/access", {
          ...hostArguments("manage_page_access", isMap(accessArgs) ? accessArgs : {}),
          read: request.method === "GET",
        });
        // The original request already passed authentication/origin checks.
        // This host-created POST uses the configured public origin: a tunnel
        // can give the inbound URL a private HTTP origin instead.
        if (!internal.headers.has("origin"))
          internal.headers.set(
            "origin",
            new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin,
          );
        const response = await env.PAGES.getByName(pageId).fetch(internal);
        return enrichAccessProfilePictures(env.DB, response);
      }
      if (ADMISSION_ROUTES.includes(url.pathname)) {
        let identity;
        try {
          const timing =
            request.method === "GET" &&
            ["/api/connect", "/api/sync"].includes(url.pathname) &&
            serverTimingEnabled(env)
              ? createTiming()
              : NO_TIMING;
          // Include gateway setup, but keep this recorder separate from the host's auth.
          timing.start("gateway", started);
          identity = await timing.measure("gateway_auth", () => authenticate(request, env));
          let page = url.searchParams.get("page");
          const project = url.searchParams.get("project");
          if (url.pathname === "/api/connect" && project !== null) {
            if (page !== null || !isProjectId(project)) throw new HttpError(400, "Invalid project");
            const endProject = timing.start("gateway_project");
            await requireProjectReader(withOwnOrigin(request, env), env, project);
            const target = await resolveProjectContent(
              env,
              { project_id: project },
              request.signal,
            );
            page = requirePageIdArgument(target.page_id);
            endProject();
          } else if (!validPageId(page)) throw new HttpError(400, "Invalid page");
          const response = await timing.measure("gateway_dispatch", () =>
            env.PAGES.getByName(page).fetch(request),
          );
          // Only the host can establish read access. Keep refusals and untimed opens untouched.
          if (
            timing === NO_TIMING ||
            response.status !== (url.pathname === "/api/connect" ? 200 : 101)
          )
            return response;
          const host = response.headers.get("server-timing");
          if (!host) return response;
          timing.merge(host);
          return withOpenTiming(response, timing);
        } catch (error) {
          if (!isMap(error) || typeof error.status !== "number" || error.status >= 500)
            logFailure(error, "gateway");
          return admissionErrorResponse(error, { stage: "gateway", identity });
        }
      }
      // What a link to a Page or a Project shows its reader
      // (link-previews.ts). Only /p/<id>/{meta,card}.json and
      // /project/<id>/{meta,card}.json; everything else under /p/ and /project/
      // is the app's.
      const pictureOrigin = localPictureOrigin(env);
      const cloudflareWebAnalytics = env.PAGES_CLOUDFLARE_WEB_ANALYTICS === "1";
      if (
        env.PAGES_OUTPUT_FRAME_URL !== undefined ||
        env.PAGES_LIBRARY_ORIGIN !== undefined ||
        pictureOrigin ||
        cloudflareWebAnalytics
      ) {
        env = Object.create(env, {
          ASSETS: {
            value: outputFrameAssets(
              env.ASSETS,
              env.PAGES_OUTPUT_FRAME_URL,
              env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || url.origin,
              env.PAGES_LIBRARY_ORIGIN,
              pictureOrigin ?? undefined,
              cloudflareWebAnalytics,
            ),
          },
        });
      }
      const linkRoute = readLinkRoute(url.pathname);
      if (linkRoute) return await handleLinkPreview(request, env, linkRoute, { logFailure });
      // The preview image route answers from stored records and checks them
      // again behind the response when the runtime can hold that work.
      const background =
        typeof ctx?.waitUntil === "function"
          ? (work: Promise<unknown>) => ctx.waitUntil?.(work)
          : undefined;
      const publicPreview = /^\/p\/([^/]+)(?:\/(preview\.json|preview\.png))?\/?$/.exec(
        url.pathname,
      );
      // Every app shell below passes through agentShellResponse
      // (agent-shell.ts), which adds the headers a reader that runs no
      // script sees, and turns a missing file into a 404.
      if (publicPreview && validPageId(publicPreview[1]))
        return await decorateHtmlResponse(
          agentShellResponse(
            request,
            await publicPreviewResponse(
              request,
              env,
              publicPreview[1],
              publicPreview[2],
              undefined,
              background,
            ),
          ),
          env,
          url,
        );
      const projectPreview = /^\/project\/([^/]+)(?:\/(preview\.json|preview\.png))?\/?$/.exec(
        url.pathname,
      );
      if (projectPreview && isProjectId(projectPreview[1]))
        return await decorateHtmlResponse(
          agentShellResponse(
            request,
            await publicProjectPreviewResponse(
              request,
              env,
              projectPreview[1],
              projectPreview[2],
              undefined,
              background,
            ),
          ),
          env,
          url,
        );
      if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/internal/"))
        return json({ error: "Not found" }, 404);
      // A Page or Project link with a slug: the shell titled with the slug's
      // words, for link previews (page-shell.ts).
      const publicOrigin = new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin;
      const card = socialCard(env);
      const slug = pageShellSlug(request, url);
      if (slug) {
        const route = readPageRoute(url.href);
        const fallback = () => slugShellResponse(request, env.ASSETS, slug, publicOrigin, card);
        const shell =
          route.kind === "page"
            ? await publicPreviewResponse(request, env, route.pageId, null, fallback)
            : route.kind === "project"
              ? await publicProjectPreviewResponse(request, env, route.projectId, null, fallback)
              : await fallback();
        return await decorateHtmlResponse(agentShellResponse(request, shell), env, url);
      }
      const shell = await decorateHtmlResponse(
        agentShellResponse(
          request,
          await siteShellResponse(request, env.ASSETS, publicOrigin, card),
        ),
        env,
        url,
      );
      return signInHome ? privateHome(shell) : shell;
    } catch (error) {
      // A browser opening a sign-in route while Pages starts gets a page
      // that loads it again, not the JSON refusal.
      const starting = startingPage(request, error);
      if (starting) {
        logFailure(error, "gateway");
        return await decorateHtmlResponse(starting, env, URL.parse(request.url) ?? undefined, {
          anyStatus: true,
        });
      }
      const response = errorResponse(error, "gateway");
      return new URL(request.url).pathname === "/mcp" && response.status === 401
        ? mcpAuthChallenge(env, response)
        : response;
    }
  },
};
