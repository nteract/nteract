import { PREVIEW_LAYOUTS } from "../shared/preview-layouts.ts";

export type PreviewStateName =
  | "loading"
  | "ready"
  | "rendering"
  | "render_failed"
  | "uploading_cover"
  | "uploading"
  | "publishing"
  | "unpublishing"
  | "failed";
export type PreviewLayout = import("../shared/preview-layouts.ts").PreviewLayout;
export type PreviewCoverRef = { asset_id: string; name?: string; [key: string]: unknown };
export type PreviewDraft = {
  title: string;
  description: string;
  author?: string;
  visual: string;
  cover?: PreviewCoverRef | null;
  layout?: PreviewLayout;
  file?: File;
};
export type PreparedPreview = {
  blob: Blob;
  url?: string;
  sourceFile?: File;
};
type PublishedFields = import("../worker/published-preview.ts").PublishedPreviewSnapshot;
export type PreviewSnapshot = Pick<PublishedFields, "title" | "description"> &
  Partial<Pick<PublishedFields, "author" | "cover" | "layout">> &
  Record<string, unknown>;
export type PreviewServerValue = {
  revision?: number;
  snapshot?: PreviewSnapshot | null;
  [key: string]: unknown;
};
export type PreviewEditorState = {
  name: PreviewStateName;
  value?: PreviewServerValue | null;
  draft: PreviewDraft;
  prepared: PreparedPreview | null;
  edited?: boolean;
  error: unknown;
  outcome?: "created" | "updated" | "removed" | null;
  nonce?: string;
  asset?: unknown;
};
export type PreviewEditorEvent =
  | { type: "loaded"; value: PreviewServerValue; visual?: string }
  | { type: "edit"; patch: Partial<Pick<PreviewDraft, "title" | "author" | "description">> }
  | { type: "prepare" }
  | { type: "choose_cover"; file?: File | null }
  | { type: "choose_visual"; visual?: unknown }
  | { type: "choose_layout"; layout?: unknown }
  | { type: "prepared"; draft: PreviewDraft; prepared: PreparedPreview }
  | { type: "publish"; nonce: string }
  | { type: "cover_uploaded"; cover: PreviewCoverRef }
  | { type: "uploaded"; asset: unknown }
  | { type: "unpublish"; nonce: string }
  | { type: "saved"; value: PreviewServerValue }
  | { type: "failed"; error: unknown; draft?: PreviewDraft }
  | { type: "reload" };

export const PREVIEW_STATES = [
  "loading",
  "ready",
  "rendering",
  "render_failed",
  "uploading_cover",
  "uploading",
  "publishing",
  "unpublishing",
  "failed",
];
export const PREVIEW_EVENTS = [
  "loaded",
  "edit",
  "choose_cover",
  "choose_visual",
  "choose_layout",
  "prepare",
  "prepared",
  "publish",
  "uploaded",
  "cover_uploaded",
  "unpublish",
  "saved",
  "failed",
  "reload",
];

const isPreviewLayout = (layout: unknown): layout is PreviewLayout =>
  typeof layout === "string" && PREVIEW_LAYOUTS.some((value) => value === layout);

/**
 * The draft and prepared image are local UI state. Only the server's value
 * reports publication. While rendering edits, retain the last image for display
 * but block publication until the new image is ready.
 */
export function previewEditorTransition(
  state: PreviewEditorState,
  event: PreviewEditorEvent,
): PreviewEditorState {
  switch (event.type) {
    case "loaded": {
      if (state.name !== "loading") return state;
      const draft: PreviewDraft =
        !state.edited && event.value.snapshot
          ? {
              title: event.value.snapshot.title,
              description: event.value.snapshot.description,
              author: event.value.snapshot.author ?? "",
              visual: event.value.snapshot.cover ? "upload" : "text",
              cover: event.value.snapshot.cover,
              // A snapshot with no layout, or with no cover, is caption.
              layout:
                event.value.snapshot.cover && isPreviewLayout(event.value.snapshot.layout)
                  ? event.value.snapshot.layout
                  : "caption",
            }
          : state.draft;
      const loaded: PreviewEditorState = {
        name: state.edited || !event.value.snapshot ? "rendering" : "ready",
        value: event.value,
        draft,
        prepared: null,
        edited: state.edited ?? false,
        error: null,
      };
      return !state.edited && event.visual
        ? previewEditorTransition(loaded, { type: "choose_visual", visual: event.visual })
        : loaded;
    }
    case "edit":
      return ["ready", "rendering", "render_failed"].includes(state.name)
        ? {
            ...state,
            // Metadata lives outside Fit and Fill. Keep the exact pixels.
            name:
              state.prepared && (state.draft.layout === "fit" || state.draft.layout === "fill")
                ? "ready"
                : "rendering",
            draft: {
              ...state.draft,
              file: state.draft.file ?? state.prepared?.sourceFile,
              ...event.patch,
            },
            edited: true,
            error: null,
            outcome: null,
          }
        : state;
    case "prepare":
      return ["ready", "render_failed"].includes(state.name) && state.draft.title.trim()
        ? { ...state, name: "rendering", error: null }
        : state;
    case "choose_cover":
      return ["ready", "rendering", "render_failed"].includes(state.name) && event.file
        ? {
            ...state,
            name: "rendering",
            draft: {
              ...state.draft,
              visual: "upload",
              file: event.file,
              cover: null,
              layout: "fill",
            },
            prepared: null,
            edited: true,
            error: null,
            outcome: null,
          }
        : state;
    case "choose_visual": {
      if (event.visual === "saved") {
        const snapshot = state.value?.snapshot;
        if (!snapshot?.cover || !["ready", "rendering", "render_failed"].includes(state.name))
          return state;
        const draft: PreviewDraft = {
          ...state.draft,
          visual: "upload",
          file: undefined,
          cover: snapshot.cover,
          layout: snapshot.layout ?? "caption",
        };
        const edited =
          draft.title !== snapshot.title ||
          draft.description !== snapshot.description ||
          (draft.author ?? "") !== (snapshot.author ?? "");
        return {
          ...state,
          name: edited ? "rendering" : "ready",
          draft,
          prepared: null,
          edited,
          error: null,
          outcome: null,
        };
      }
      return ["ready", "rendering", "render_failed"].includes(state.name) &&
        typeof event.visual === "string"
        ? {
            ...state,
            name: "rendering",
            draft: {
              ...state.draft,
              visual: event.visual,
              file: undefined,
              cover: null,
              layout: event.visual === "text" ? "caption" : "fit",
            },
            prepared: null,
            edited: true,
            error: null,
            outcome: null,
          }
        : state;
    }
    case "choose_layout":
      return ["ready", "rendering", "render_failed"].includes(state.name) &&
        state.draft.visual !== "text" &&
        isPreviewLayout(event.layout) &&
        event.layout !== (state.draft.layout ?? "caption")
        ? {
            ...state,
            name: "rendering",
            draft: {
              ...state.draft,
              file: state.draft.file ?? state.prepared?.sourceFile,
              layout: event.layout,
            },
            prepared: null,
            edited: true,
            error: null,
            outcome: null,
          }
        : state;
    case "prepared":
      return state.name === "rendering" && event.draft === state.draft
        ? { ...state, name: "ready", prepared: event.prepared }
        : state;
    case "publish":
      return state.name === "ready" && state.prepared && state.draft.title.trim()
        ? {
            ...state,
            name: state.draft.file || state.prepared.sourceFile ? "uploading_cover" : "uploading",
            outcome: null,
            nonce: event.nonce,
          }
        : state;
    case "cover_uploaded":
      return state.name === "uploading_cover"
        ? {
            ...state,
            name: "uploading",
            draft: { ...state.draft, visual: "upload", cover: event.cover, file: undefined },
          }
        : state;
    case "uploaded":
      return state.name === "uploading"
        ? { ...state, name: "publishing", asset: event.asset }
        : state;
    case "unpublish":
      return state.name === "ready" && state.value?.snapshot
        ? { ...state, name: "unpublishing", outcome: null, nonce: event.nonce }
        : state;
    case "saved":
      return ["publishing", "unpublishing"].includes(state.name)
        ? {
            ...state,
            name: event.value.snapshot ? "ready" : "rendering",
            value: event.value,
            prepared: null,
            edited: false,
            // Revision zero is the initial unpublished state. Removing a
            // preview advances the revision, so republishing is quiet too.
            outcome: !event.value.snapshot
              ? "removed"
              : event.value.revision === 1
                ? "created"
                : "updated",
          }
        : state;
    case "failed":
      if (state.name === "rendering")
        return event.draft === state.draft
          ? { ...state, name: "render_failed", error: event.error, prepared: null }
          : state;
      return ["loading", "uploading_cover", "uploading", "publishing", "unpublishing"].includes(
        state.name,
      )
        ? { ...state, name: "failed", error: event.error }
        : state;
    case "reload":
      return ["ready", "failed"].includes(state.name)
        ? { ...state, name: "loading", error: null, prepared: null, outcome: null }
        : state;
    default:
      return state;
  }
}
