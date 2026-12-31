import { isExecutableView } from "../shared/output-view.ts";
import { readSource } from "../model/sources-doc.ts";
import { readView } from "../model/view-record.ts";
import { validViewId } from "../shared/views.ts";
import { validAssetId } from "../shared/image-assets.ts";
import {
  MAX_SNAPSHOT_BYTES,
  viewFingerprint,
  type ViewSnapshots,
  type SnapshotPictures,
  type ViewSnapshot,
} from "../shared/view-snapshot.ts";
import { AfterQueue } from "./serial-queue.ts";
import type { PreparedAccess } from "./page-host-types.ts";
import { HttpError, json, errorResponse } from "./auth.ts";
import { requireStoredImageAsset } from "./image-assets.ts";
import type { PageRouterHost } from "./page-router.ts";

type Host = Pick<PageRouterHost, "ctx" | "sourcesView" | "viewDoc">;
export const VIEW_SNAPSHOT_PREFIX = "host/view-snapshot/";
const key = (id: string) => VIEW_SNAPSHOT_PREFIX + id;

async function current(host: Host, id: string) {
  try {
    const view = readView(host.viewDoc(id), id);
    if (!view) return null;
    const sources = host.sourcesView();
    const fingerprint = await viewFingerprint(view, (binding) => {
      const source = readSource(sources, binding.source_id);
      if (!binding.revision && source.derive?.problem) throw Error("No current result");
      if (!binding.revision) return { ...source, revision: source.source_revision };
      const pin = source.history.find((v) => v.revision === binding.revision);
      if (!pin) throw Error("Missing pinned source");
      return pin;
    });
    return {
      fingerprint,
      view_revision: view.revision,
      executable: isExecutableView(view.media_type),
    };
  } catch {
    // Unreadable or no longer resolvable. A picture must never hide that.
    return null;
  }
}

// Only a small pointer lives beside the document. Bytes are ordinary private
// Page assets so read_asset, authorization and Page purge work unchanged.
export async function currentSnapshots(host: Host, ids: string[]): Promise<ViewSnapshots> {
  const result: ViewSnapshots = Object.create(null);
  if (!ids.length) return result;
  const entries =
    ids.length > 1
      ? await host.ctx.storage.list<SnapshotPictures>({ prefix: VIEW_SNAPSHOT_PREFIX })
      : null;
  await Promise.all(
    ids.filter(validViewId).map(async (id) => {
      const saved = entries
        ? entries.get(key(id))
        : await host.ctx.storage.get<SnapshotPictures>(key(id));
      if (!saved) return;
      const match = await current(host, id);
      if (!match) return;
      for (const theme of ["light", "dark"] as const) {
        const picture = saved[theme];
        if (picture && picture.fingerprint === match.fingerprint) {
          // Derive the hint from the matching live view, including for
          // pictures saved by older builds. Only the viewer needs it.
          const entry = (result[id] ??= {});
          entry[theme] = picture;
          if (match.executable) entry.executable = true;
        }
      }
    }),
  );
  return result;
}

export async function saveViewSnapshot(
  host: PageRouterHost,
  request: Request,
  args: Record<string, unknown>,
  image?: PreparedAccess["snapshotImage"],
) {
  const { view_id: id, theme, asset_id, fingerprint } = args;
  if (
    !validViewId(id) ||
    !validAssetId(asset_id) ||
    !validAssetId(fingerprint) ||
    (theme !== "light" && theme !== "dark")
  )
    throw new HttpError(400, "Invalid view snapshot");
  const currentView = await current(host, id);
  if (!currentView || currentView.fingerprint !== fingerprint)
    throw new HttpError(409, "This figure has changed", "stale_view_snapshot");
  const saved = (await host.ctx.storage.get<SnapshotPictures>(key(id))) ?? {};
  // First default render wins. Retrying a capture never replaces another
  // editor's picture of the same inputs and theme.
  if (saved[theme]?.fingerprint === fingerprint) return json(saved[theme]);
  if (!image) {
    // Do the bucket lookup outside the Page's queue. Re-enter through the
    // same admission checks, including permissions and the input version.
    const pageId = host.metadata?.pageId;
    if (!pageId) throw new HttpError(404, "Missing Page");
    return new AfterQueue(async () => {
      try {
        const snapshotImage = await requireStoredImageAsset(host.env.PAGES_ASSETS, {
          pageId,
          assetId: asset_id,
        });
        return host.enqueue(request, { args, snapshotImage });
      } catch (error) {
        return errorResponse(error, "page");
      }
    });
  }
  if (image.size > MAX_SNAPSHOT_BYTES) throw new HttpError(413, "View snapshot is too large");
  const picture: ViewSnapshot = {
    fingerprint: currentView.fingerprint,
    view_revision: currentView.view_revision,
    theme,
    asset_id,
    width: image.width,
    height: image.height,
  };
  await host.ctx.storage.put(key(id), { ...saved, [theme]: picture });
  return json(picture);
}
