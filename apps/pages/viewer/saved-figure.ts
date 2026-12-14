// A hint for this browser's existing replica only. Pixels live in the
// browser's private HTTP cache. Never put an old hint in discovery, the
// Automerge documents, or the decision to capture a new default render.
import { validAssetId } from "../shared/image-assets.ts";
import type { SnapshotTheme, ViewSnapshot } from "../shared/view-snapshot.ts";
import type { WordgardReplica } from "./WordgardEditor.tsx";
import { figureImage } from "./figure-preview.ts";
import { themeStore } from "./theme.ts";

const KEY = "nteract.pages.saved-figures.v1";
const LIMIT = 100;
type Hint = Pick<ViewSnapshot, "asset_id" | "width" | "height" | "view_revision"> & {
  executable: boolean;
};
type Row = [string, Hint];

function scope(session: WordgardReplica, id: string, theme: SnapshotTheme) {
  const page = session.localPage;
  if (
    !page?.document_id ||
    !page.principal ||
    !page.replicaKey ||
    page.principal !== session.identity?.principal ||
    page.page_id !== session.pageId ||
    page.deleted ||
    page.revoked ||
    page.retired ||
    page.resetReplica ||
    page.access?.trashed ||
    page.access?.canRead === false
  )
    return null;
  return JSON.stringify([
    page.principal,
    page.page_id,
    page.document_id,
    page.replicaKey,
    page.grant_revision ?? page.access?.revision ?? 0,
    page.recovery_sequence ?? 0,
    id,
    theme,
  ]);
}

function valid(hint: Hint | undefined): hint is Hint {
  return (
    !!hint &&
    validAssetId(hint.asset_id) &&
    typeof hint.view_revision === "string" &&
    typeof hint.executable === "boolean" &&
    [hint.width, hint.height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 8192)
  );
}

function rows(browser: Window): Row[] {
  try {
    const list = JSON.parse(browser.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list)
      ? list
          .slice(-LIMIT)
          .filter((row) => Array.isArray(row) && typeof row[0] === "string" && valid(row[1]))
      : [];
  } catch {
    return [];
  }
}

function remember(
  browser: Window,
  key: string,
  { asset_id, width, height, view_revision, executable }: Hint,
) {
  const previous = rows(browser);
  if (
    previous.some(
      ([k, v]) =>
        k === key &&
        v.asset_id === asset_id &&
        v.view_revision === view_revision &&
        v.executable === executable,
    )
  )
    return;
  const next = previous.filter(([k]) => k !== key);
  next.push([key, { asset_id, width, height, view_revision, executable }]);
  try {
    browser.localStorage.setItem(KEY, JSON.stringify(next.slice(-LIMIT)));
  } catch {
    // A full or unavailable store doesn't affect the current render.
  }
}

export function figureBlocked(session: WordgardReplica) {
  return !!(
    session.hidden ||
    session.authRequired ||
    session.accessDenied ||
    session.accessReloadRequired
  );
}

export function clearSavedFigure(dom: HTMLElement) {
  delete dom.dataset.opening;
  dom.querySelector(".preview-view")?.remove();
}

export function showSavedFigure(
  session: WordgardReplica,
  dom: HTMLElement,
  id: string,
  revision?: string,
  executable = !!session.connection?.view_snapshots?.[id]?.executable,
) {
  const browser = dom.ownerDocument.defaultView;
  let previous = dom.querySelector<HTMLElement>(".preview-view");
  if (!browser || figureBlocked(session)) {
    clearSavedFigure(dom);
    return;
  }
  const theme = themeStore.getSnapshot().resolved;
  const key = scope(session, id, theme);
  if (session.localPage && !key) {
    previous?.remove();
    return;
  }
  const host = session.connection?.view_snapshots?.[id]?.[theme];
  const hint = host
    ? { ...host, executable }
    : key
      ? rows(browser).find(([k]) => k === key)?.[1]
      : undefined;
  // An older source version is useful while refreshing. A different
  // definition of the view could mean an entirely different chart.
  if (!valid(hint) || (revision && hint.view_revision !== revision)) {
    previous?.remove();
    return;
  }
  const picture = figureImage(session.pageId, hint);
  if (!picture) return;
  if (
    previous &&
    (previous.dataset.theme !== theme || previous.dataset.revision !== hint.view_revision)
  ) {
    previous.remove();
    previous = null;
  }
  const existing = previous?.querySelector<HTMLImageElement>("img:not([hidden])");
  const pending = previous?.querySelector<HTMLImageElement>("img[hidden]");
  // Discovery may confirm the same URL under a newer grant. Rebind the
  // pending load to that grant, or remember already decoded pixels without
  // requesting them again. A local hint alone never crosses the boundary.
  const matching =
    pending?.getAttribute("src") === picture.src
      ? pending
      : existing?.getAttribute("src") === picture.src
        ? existing
        : null;
  if (pending !== matching) pending?.remove();
  const keep = !!revision && previous?.hasAttribute("data-saved");
  if (!keep && !matching) previous?.remove();
  const preview =
    (matching || keep) && previous
      ? previous
      : dom.appendChild(dom.ownerDocument.createElement("div"));
  preview.className = "preview-view";
  const renderer = hint.executable ? "module" : "chart";
  if (!keep || matching === existing) preview.dataset.renderer = renderer;
  preview.dataset.theme = theme;
  preview.dataset.revision = hint.view_revision;
  const img = matching ?? preview.appendChild(dom.ownerDocument.createElement("img"));
  if (matching === existing && preview.hasAttribute("data-saved")) {
    if (host && key) remember(browser, key, hint);
    return;
  }
  if (!matching) img.hidden = !!keep;
  const { style, ...attrs } = picture;
  Object.assign(img.style, style);
  const discard = () => (img.hidden ? img.remove() : preview.remove());
  img.onerror = discard;
  img.onload = () => {
    img.onload = null;
    if (!dom.contains(img)) return;
    if (
      figureBlocked(session) ||
      themeStore.getSnapshot().resolved !== theme ||
      key !== scope(session, id, theme)
    ) {
      preview.remove();
      return;
    }
    if (host && session.connection?.view_snapshots?.[id]?.[theme]?.asset_id !== host.asset_id) {
      discard();
      return;
    }
    if (img.hidden) {
      existing?.remove();
      img.hidden = false;
    }
    preview.dataset.renderer = renderer;
    preview.dataset.saved = "";
    if (host && key) remember(browser, key, hint);
  };
  if (matching) {
    if (revision) img.loading = "eager";
    return;
  }
  // Only mounted views need to warm an accepted image behind a live chart.
  if (dom.querySelector('[data-output-state="ready"],[data-chart-status="rendered"]'))
    img.fetchPriority = "low";
  Object.assign(img, { loading: revision ? "eager" : "lazy", ...attrs });
}
