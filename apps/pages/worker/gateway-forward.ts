import { isMap } from "../model/view-record.ts";
import { ASSET_AUTHORIZE_PATH, ASSET_UPLOAD_SCHEME } from "./asset-uploads.ts";
import { agentLabel, driverLabel, HttpError } from "./auth.ts";
import type { CardImageTheme } from "./card-images.ts";
import { forwardClientProvenance } from "./client-provenance.ts";
import { sourceNotReadable, type AssetCopySource } from "./dataset-copies.ts";
import { upstreamSourceNotReadable, type UpstreamContainer } from "./source-copies.ts";
import type { ResolvedSourceCopy, SourceFromRef } from "../model/sources-doc.ts";
import { BodyTooLargeError, readBoundedText } from "./http-safety.ts";
import type { handleFileImport } from "./import-file.ts";
import { resolveProjectContent, type ProjectContentEnv } from "./project-content.ts";
import { requirePageIdArgument, requireSpaceIdArgument, spaceNotFound } from "./spaces.ts";

type OriginEnv = { NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: string };
type AssetEnv = Pick<ProjectContentEnv, "PAGES"> & OriginEnv;
type ImportCompletion = Parameters<Parameters<typeof handleFileImport>[2]["authorize"]>[1];

/** Refuse unless the caller can read Project `spaceId`, with the caller's
 * own credentials, as every Project read is. A project_id content address
 * never widens access: a direct grant on the document alone is not a
 * Project reader and gets not-found. */
export async function requireProjectReader(
  request: Request,
  env: ProjectContentEnv,
  spaceId: string,
  { opened = false } = {},
) {
  requireSpaceIdArgument(spaceId);
  const response = await env.PROJECTS.getByName(spaceId).fetch(
    forwarded(request, "/internal/space/read", {
      space_id: spaceId,
      claim: false,
      ...(opened && { opened }),
    }),
  );
  if (response.ok) return void (await response.body?.cancel());
  if (response.status === 404 || response.status === 403) throw spaceNotFound();
  const body: unknown = await response.json().catch(() => undefined);
  throw new HttpError(
    response.status,
    isMap(body) && typeof body.error === "string"
      ? body.error
      : "Project is temporarily unavailable",
    isMap(body) && typeof body.code === "string" ? body.code : undefined,
  );
}
/** A gateway or Catalog request to a host route. It carries only the
 * caller's headers named below, plus headers this code sets: a client can't
 * add an internal header (such as catalog-lanes.ts CARDS_LANE_HEADER) to a
 * host request by sending it. */
export function forwarded(request: Request, path: string, body: unknown) {
  const url = new URL(request.url);
  url.pathname = path;
  url.search = "";
  const headers = new Headers();
  for (const name of ["authorization", "cookie", "origin", "sec-fetch-site", "x-pages-driver"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // The MCP session travels only from /mcp; internal routes trust their forwards.
  const sessionId = request.headers.get("mcp-session-id");
  if (new URL(request.url).pathname === "/mcp" && sessionId !== null)
    headers.set("mcp-session-id", sessionId);
  if (request.headers.has("x-pages-driver") || new URL(request.url).searchParams.has("driver"))
    headers.set("x-pages-driver", driverLabel(request));
  const agent = agentLabel(request);
  if (agent) headers.set("x-pages-agent", agent);
  forwardClientProvenance(request, headers);
  headers.set("content-type", "application/json");
  return new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
}

const ANONYMOUS_MCP_METHODS = new Set(["tools/list", "ping"]);
const ANONYMOUS_MCP_BYTES = 4096;

/** True for a credential-free POST carrying one tools/list or ping message.
 * Any presented credential, bearer or cookie, takes the authenticated path so
 * a failing one still gets its challenge. `initialize` stays behind the 401:
 * MCP clients start OAuth from it. Only a declared small body is read. */
export async function anonymousToolList(request: Request) {
  if (
    request.method !== "POST" ||
    request.headers.has("authorization") ||
    request.headers.has("cookie")
  )
    return false;
  const declared = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > ANONYMOUS_MCP_BYTES)
    return false;
  const body = request.clone().body;
  if (!body) return false;
  let text;
  try {
    // A cloned body is a tee branch: its cancel settles only when the other
    // branch is also cancelled, so don't wait on it.
    text = await readBoundedText(body, ANONYMOUS_MCP_BYTES, { awaitCancel: false });
  } catch (error) {
    if (error instanceof BodyTooLargeError) return false;
    throw error;
  }
  try {
    const message: unknown = JSON.parse(text);
    return (
      isMap(message) &&
      message.jsonrpc === "2.0" &&
      typeof message.method === "string" &&
      ANONYMOUS_MCP_METHODS.has(message.method)
    );
  } catch {
    return false;
  }
}

/**
 * `request`, carrying this deployment's Origin when a browser says the request
 * is from this origin and sends none. For a GET the gateway answers through a
 * host: a browser sends no Origin on a same-origin GET, and the internal hop
 * is a POST (`forwarded`), which a host admits for a cookie only with one.
 *
 * Only `Sec-Fetch-Site: same-origin` earns it. A page can't set that header,
 * and a sibling subdomain's request says `same-site`. list_pages on a shared
 * Project accepts the caller's pending invitation, so this GET is a write
 * under the cookie and gets the same guard as one. Anything else reaches the
 * host unchanged and is refused there.
 */
export function withOwnOrigin(request: Request, env: OriginEnv) {
  if (request.headers.has("origin") || request.headers.get("sec-fetch-site") !== "same-origin")
    return request;
  const headers = new Headers(request.headers);
  headers.set("origin", new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin);
  return new Request(request, { headers });
}

export function authorizeImage(
  request: Request,
  env: AssetEnv,
  pageId: string,
  write: boolean,
  completion?: ImportCompletion,
) {
  const internal = forwarded(request, "/internal/assets/authorize", {
    page_id: pageId,
    write,
    completion,
  });
  // Only the host creates this request. Reauthenticate on every call so a grant
  // or Page permission revoked during a transfer cannot authorize its result.
  if (!internal.headers.has("origin"))
    internal.headers.set("origin", new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin);
  return env.PAGES.getByName(pageId).fetch(internal);
}

/**
 * The read check of edit_page's `asset_from` source (dataset-copies.ts):
 * the one a read of the source's asset URL asks. A Page source asks that
 * Page's host. A Project source asks what /api/projects/<id>/assets/<sha>
 * asks: the Project's reader check, its content document, then that
 * document's host. Resolves to the Page id whose asset store holds the
 * source's datasets. Every refusal below 500 is the same
 * `source_not_readable`, whether the source is missing or closed to the
 * caller; nothing here reads asset storage.
 */
export async function authorizeAssetSource(
  request: Request,
  env: ProjectContentEnv & OriginEnv,
  source: AssetCopySource,
  signal: AbortSignal,
) {
  const unreadable = (status: number): never => {
    if (status < 500) throw sourceNotReadable();
    throw new HttpError(503, "The source is temporarily unavailable");
  };
  let pageId: string;
  if (source.project_id !== undefined) {
    try {
      await requireProjectReader(request, env, source.project_id);
      const target = await resolveProjectContent(env, { project_id: source.project_id }, signal);
      pageId = requirePageIdArgument(target.page_id);
    } catch (error) {
      return unreadable(isMap(error) && typeof error.status === "number" ? error.status : 500);
    }
  } else {
    pageId = source.page_id;
  }
  const access = await authorizeImage(request, env, pageId, false);
  if (!access.ok) unreadable(access.status);
  await access.body?.cancel();
  return pageId;
}

/**
 * Authorize and read a batch of upstream named sources from one Project or Page
 * for `edit_page` `set_source` with `source_from`. Uses the caller's own
 * credentials and the fast `sourcesOnly` read path (no outline projection, no
 * source-text reads for unpinned listings). All unpinned refs from this
 * container resolve against one consistent `sources: true` snapshot so a
 * multi-source install cannot mix two upstream releases.
 */
export async function readUpstreamSources(
  request: Request,
  env: ProjectContentEnv & OriginEnv,
  container: UpstreamContainer,
  items: Array<{ targetId: string; ref: SourceFromRef }>,
  signal: AbortSignal,
): Promise<Array<{ targetId: string; upstreamPageId: string; resolved: ResolvedSourceCopy }>> {
  const unreadable = (status: number): never => {
    if (status < 500) throw upstreamSourceNotReadable();
    throw new HttpError(503, "The upstream source is temporarily unavailable");
  };
  let upstreamPageId: string;
  const from = (container.project_id ?? container.page_id) as string;
  if (container.project_id !== undefined) {
    try {
      await requireProjectReader(request, env, container.project_id);
      const target = await resolveProjectContent(env, { project_id: container.project_id }, signal);
      upstreamPageId = requirePageIdArgument(target.page_id);
    } catch (error) {
      return unreadable(isMap(error) && typeof error.status === "number" ? error.status : 500);
    }
  } else {
    upstreamPageId = container.page_id;
  }

  const readTool = async (args: Record<string, unknown>) => {
    const readRequest = forwarded(request, "/internal/tool", {
      operation: "read_page",
      arguments: args,
    });
    if (!readRequest.headers.has("origin"))
      readRequest.headers.set(
        "origin",
        new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin,
      );
    const response = await env.PAGES.getByName(upstreamPageId).fetch(readRequest, { signal });
    const body: unknown = await response.json().catch(() => undefined);
    return { response, body };
  };

  // Resolve all unpinned refs from a single `sources: true` snapshot.
  let snapshot: Map<string, Record<string, unknown>> | undefined;
  if (items.some(({ ref }) => ref.revision === undefined)) {
    const { response, body } = await readTool({ page_id: upstreamPageId, sources: true });
    if (!response.ok) return unreadable(response.status);
    const list = isMap(body) && Array.isArray(body.sources) ? body.sources : undefined;
    if (!list) throw new HttpError(503, "Upstream source list is unavailable");
    snapshot = new Map();
    for (const entry of list) {
      if (isMap(entry) && typeof entry.source_id === "string") snapshot.set(entry.source_id, entry);
    }
  }

  const results: Array<{ targetId: string; upstreamPageId: string; resolved: ResolvedSourceCopy }> =
    [];
  for (const { targetId, ref } of items) {
    if (ref.revision === undefined) {
      const source = snapshot?.get(ref.source_id);
      if (!source)
        throw new HttpError(
          404,
          `No source with ID ${ref.source_id} on the upstream Page or Project`,
          "source_not_found",
        );
      if (
        typeof source.source_revision !== "string" ||
        typeof source.asset_id !== "string" ||
        typeof source.name !== "string"
      )
        throw new HttpError(503, "Upstream source metadata is unavailable");
      if (isMap(source.derive) && source.derive.problem !== undefined)
        throw new HttpError(
          409,
          `${ref.source_id} has no current result on the upstream Page or Project. Pass source_from.revision to copy an earlier one.`,
          "source_unavailable",
        );
      results.push({
        targetId,
        upstreamPageId,
        resolved: {
          asset_id: source.asset_id,
          name: source.name,
          upstream: {
            from,
            source_id: ref.source_id,
            revision: source.source_revision,
            asset_id: source.asset_id,
          },
        },
      });
      continue;
    }

    // Pinned revision: read single source history via the fast `sourcesOnly` path.
    const { response, body } = await readTool({
      page_id: upstreamPageId,
      source_id: ref.source_id,
    });
    if (!response.ok) {
      const code = isMap(body) && typeof body.code === "string" ? body.code : undefined;
      if (response.status === 404 && code === "source_not_found")
        throw new HttpError(
          404,
          `No source with ID ${ref.source_id} on the upstream Page or Project`,
          "source_not_found",
        );
      return unreadable(response.status);
    }
    const source = isMap(body) && isMap(body.source) ? body.source : undefined;
    const history = source && Array.isArray(source.history) ? source.history : undefined;
    if (!source || !history) throw new HttpError(503, "Upstream source metadata is unavailable");
    const pinned = history.find(
      (state): state is Record<string, unknown> => isMap(state) && state.revision === ref.revision,
    );
    if (
      !pinned ||
      typeof pinned.revision !== "string" ||
      typeof pinned.asset_id !== "string" ||
      typeof pinned.name !== "string"
    )
      throw new HttpError(
        400,
        "The upstream source history does not hold that revision",
        "unknown_source_revision",
      );
    results.push({
      targetId,
      upstreamPageId,
      resolved: {
        asset_id: pinned.asset_id,
        name: pinned.name,
        upstream: {
          from,
          source_id: ref.source_id,
          revision: pinned.revision,
          asset_id: pinned.asset_id,
        },
      },
    });
  }
  return results;
}

/** authorizeImage for an upload capability (asset-uploads.ts). The host
 * request carries only the capability: no cookie, bearer credential or label
 * of the caller's. The Page host verifies it with its own key and decides
 * access for the principal it names, on each call. */
export function authorizeUpload(
  request: Request,
  env: AssetEnv,
  pageId: string,
  capability: string,
  assetId?: string,
) {
  const url = new URL(request.url);
  url.pathname = ASSET_AUTHORIZE_PATH;
  url.search = "";
  return env.PAGES.getByName(pageId).fetch(
    new Request(url, {
      method: "POST",
      headers: {
        authorization: `${ASSET_UPLOAD_SCHEME} ${capability}`,
        origin: new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        page_id: pageId,
        write: true,
        ...(assetId && { completion: { asset_id: assetId } }),
      }),
    }),
  );
}

/** The Page host's card image upload check (card-images.ts). Like
 * authorizeImage, a short host-created request; the bytes stay here. */
export function authorizeCardImage(
  request: Request,
  env: AssetEnv,
  pageId: string,
  { hash, theme }: { hash: string; theme: CardImageTheme },
) {
  const internal = forwarded(request, "/internal/card-image/authorize", {
    page_id: pageId,
    hash,
    theme,
  });
  if (!internal.headers.has("origin"))
    internal.headers.set("origin", new URL(env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN || request.url).origin);
  return env.PAGES.getByName(pageId).fetch(internal);
}
