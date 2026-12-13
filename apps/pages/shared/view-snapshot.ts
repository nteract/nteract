import { LIBRARY_CATALOG_REVISION } from "./library-catalog.ts";
import {
  viewDependencies,
  type ViewRecordLike,
  type PagesSourceBinding,
} from "./view-dependencies.ts";

export type SnapshotTheme = "light" | "dark";
export type ViewSnapshot = {
  asset_id: string;
  width: number;
  height: number;
  theme: SnapshotTheme;
  fingerprint: string;
  view_revision: string;
};
export type SnapshotPictures = Partial<Record<SnapshotTheme, ViewSnapshot>>;
// The renderer hint belongs to discovery, never to the stored image.
export type ViewSnapshots = Record<string, SnapshotPictures & { executable?: true }>;
export const MAX_SNAPSHOT_BYTES = 512 * 1024;

// A source can advance without changing the view revision. Include the
// resolved versions of every binding (also imports and widget buffers), not
// the source document's heads. Unrelated writes shouldn't retire the image.
export async function viewFingerprint(
  view: ViewRecordLike & {
    view_id: string;
    revision: string;
    catalog_revision?: string;
    title?: string;
  },
  resolve: (source: PagesSourceBinding) => {
    asset_id: string;
    media_type: string;
    revision: string | null;
  },
): Promise<string> {
  const inputs = viewDependencies(view)
    .map(({ source, location }) => {
      const file = resolve(source);
      return [
        location,
        source.source_id,
        source.revision,
        file.revision,
        file.asset_id,
        file.media_type,
      ];
    })
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  const json = JSON.stringify([
    view.view_id,
    view.revision,
    view.media_type,
    view.title,
    view.spec,
    view.catalog_revision,
    LIBRARY_CATALOG_REVISION,
    inputs,
  ]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
