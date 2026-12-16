import { imageAssetUrl, IMAGE_MAX_BYTES, validAssetId } from "../shared/image-assets.ts";
import { previewDiagram } from "./preview-diagram.ts";
import { chartSnapshot } from "./chart-snapshots.ts";

export type PreviewVisualChoice = {
  id: string;
  node: Element;
  label: string;
  src?: string;
  kind?: string;
};
export type PreviewRect = { x: number; y: number; width: number; height: number };
export type PreviewDraft = import("./published-preview-state.ts").PreviewDraft;

/**
 * Only visual nodes, never the editor chrome, comments, or full document.
 */
export function previewVisuals(
  root: ParentNode = document,
  pageId?: string,
): PreviewVisualChoice[] {
  const scope = pageId
    ? [...root.querySelectorAll(".rich-editor[data-preview-page]")].find(
        (el) => el.getAttribute("data-preview-page") === pageId,
      )
    : root;
  if (!scope) return [];
  return [
    ...scope.querySelectorAll(
      '.rich-editor img, .rich-editor .pages-chart[data-chart-status="rendered"] .pages-chart-canvas, .rich-editor .wordgard-diagram-canvas, .rich-editor [data-preview-asset]',
    ),
  ]
    .filter(
      (node) =>
        node.tagName !== "IMG" ||
        !node.closest("[data-view-id], .pages-chart, .wordgard-diagram-canvas"),
    )
    .filter((node) => (previewVisualNode({ node })?.getBoundingClientRect().width ?? 0) > 0)
    .map((node, index) => {
      const chart = node.closest(".pages-chart");
      const asset = node.getAttribute("data-preview-asset");
      if (pageId && asset && validAssetId(asset))
        return {
          id: String(index),
          node,
          kind: "Figure",
          label:
            node.querySelector(".pages-anywidget-view")?.getAttribute("aria-label") ||
            "Saved figure " + (index + 1),
          src: imageAssetUrl(pageId, asset),
        };
      const image = node.tagName === "IMG" ? (node as HTMLImageElement) : null;
      return {
        id: String(index),
        kind: image ? "Image" : chart ? "Chart" : "Diagram",
        src: image?.currentSrc || image?.src,
        node,
        label:
          node.tagName === "IMG"
            ? (node as HTMLImageElement).alt || `Image ${index + 1}`
            : chart
              ? chart.getAttribute("aria-label") || `Chart ${index + 1}`
              : `Diagram ${index + 1}`,
      };
    });
}

/**
 * Charts draw inside an isolated output frame. Keep the content container as
 * the selection and resolve its current visual node.
 */
export function previewVisualNode(
  choice: { node?: Element | null } | null | undefined,
): Element | null {
  const node = choice?.node;
  if (!node?.isConnected) return null;
  if (node.tagName === "IMG" || node.hasAttribute("data-preview-asset")) return node;
  if (node.matches(".pages-chart-canvas")) return node.querySelector("iframe, img, svg, canvas");
  return node.querySelector(
    node.matches(".wordgard-diagram-canvas") ? ":scope > svg" : "svg, canvas",
  );
}

export function previewTextLines(
  context: { measureText: (text: string) => { width: number } },
  text: string,
  width: number,
  count: number,
): string[] {
  const result: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/u)) {
    const next = line ? `${line} ${word}` : word;
    if (context.measureText(next).width <= width) {
      line = next;
      continue;
    }
    if (line) result.push(line);
    line = "";
    // Break only words too wide to fit on a line, preserving Unicode points.
    for (const character of word) {
      if (line && context.measureText(line + character).width > width) {
        result.push(line);
        line = "";
      }
      line += character;
    }
  }
  if (line) result.push(line);
  if (result.length <= count) return result;
  const visible = result.slice(0, count);
  const last = Array.from(visible[count - 1]);
  while (last.length && context.measureText(last.join("") + "…").width > width) last.pop();
  visible[count - 1] = last.join("").trimEnd() + "…";
  return visible;
}

/**
 * Fit the entire visual inside the available height, preserving axes and edge labels.
 */
export function previewCoverRect(
  width: number,
  height: number,
  availableHeight = 390,
): PreviewRect {
  const scale = Math.min(1152 / width, availableHeight / height);
  return {
    x: (1200 - width * scale) / 2,
    y: 24 + (availableHeight - height * scale) / 2,
    width: width * scale,
    height: height * scale,
  };
}

/**
 * Cover the whole 1200×630 card, centred. The canvas crops the overflow.
 */
export function previewFillRect(width: number, height: number): PreviewRect {
  const scale = Math.max(1200 / width, 630 / height);
  return {
    x: (1200 - width * scale) / 2,
    y: (630 - height * scale) / 2,
    width: width * scale,
    height: height * scale,
  };
}

// Keep the uncropped source for switching layouts. One megapixel leaves room
// below the 5 MiB upload limit even for noisy RGBA, while preserving a native
// 1200 × 630 cover. Cap long edges for extreme aspect ratios.
function previewSourceScale(width: number, height: number): number {
  return Math.min(2048 / Math.max(width, height), Math.sqrt(1_048_576 / (width * height)));
}

export function previewSourceSize(
  width: number,
  height: number,
): { width: number; height: number } {
  const scale = Math.min(1, previewSourceScale(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/**
 * Capture rounds dimensions down. Leave a little headroom above one pixel
 * for thin visuals; the retained raster is bounded separately afterward.
 */
export function previewCaptureScale(width: number, height: number): number {
  return Math.max(1.1 / width, 1.1 / height, Math.min(2, previewSourceScale(width, height)));
}

const pngBlob = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(Error("Could not draw this preview. Choose a different image.")),
      "image/png",
    ),
  );

/**
 * Rasterize once, then show and upload the same bytes. No generated content,
 * remote model call, or live-document update can change the approved image.
 */
export async function renderPublishedPreview(
  draft: PreviewDraft,
  visuals: readonly PreviewVisualChoice[],
  signal: AbortSignal,
  pageId?: string,
): Promise<{ blob: Blob; sourceFile: File | undefined }> {
  await document.fonts?.ready;
  signal.throwIfAborted();
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 630;
  const context = canvas.getContext("2d");
  if (!context) throw Error("Could not draw this preview. Choose a different image.");
  const background = context.createLinearGradient(0, 630, 1200, 0);
  background.addColorStop(0, "#f7f8f5");
  background.addColorStop(0.6, "#f7f8f5");
  background.addColorStop(1, "#dceae3");
  context.fillStyle = draft.visual === "text" ? background : "#f7f8f5";
  context.fillRect(0, 0, 1200, 630);
  const textOnly = draft.visual === "text";
  const layout = textOnly ? "caption" : (draft.layout ?? "caption");

  let sourceFile: File | undefined;
  if (!textOnly) {
    let visual: ImageBitmap | HTMLCanvasElement;
    if (draft.visual === "upload" || draft.file) {
      let source: Blob | undefined = draft.file;
      if (!source && draft.cover && pageId) {
        const response = await fetch(imageAssetUrl(pageId, draft.cover.asset_id), {
          signal,
          credentials: "same-origin",
        });
        if (!response.ok) throw Error("Could not load the cover. Try again or replace it.");
        source = await response.blob();
        signal.throwIfAborted();
      }
      if (!source) throw Error("Choose a cover image first.");
      visual = await createImageBitmap(source);
    } else {
      const choice = visuals.find((item) => item.id === draft.visual);
      const node = previewVisualNode(choice);
      if (!choice || !node)
        throw Error("That visual changed. Reopen Link preview to choose it again.");

      let captured: ImageBitmap | HTMLCanvasElement;
      const chart = node.tagName === "IFRAME" && choice.node.matches(".pages-chart-canvas");
      // A chart snapshot has transparent pixels and axis colors from the Page theme.
      const chartBackground = chart
        ? getComputedStyle(choice.node).getPropertyValue("--background").trim()
        : "";
      if (choice.kind === "Figure" && choice.src) {
        const asset = choice.node.getAttribute("data-preview-asset");
        if (!pageId || !asset || imageAssetUrl(pageId, asset) !== choice.src)
          throw Error("The figure changed. Reopen Link preview to refresh it.");
        const response = await fetch(choice.src, { signal, credentials: "same-origin" });
        if (!response.ok) throw Error("Could not load this saved figure.");
        captured = await createImageBitmap(await response.blob());
      } else if (chart) {
        const snap = await chartSnapshot(choice.node, { scale: 2 });
        signal.throwIfAborted();
        if (!snap) throw Error("Could not capture this chart. Choose a different visual.");
        captured = await createImageBitmap(
          new Blob([snap.bytes as BlobPart], { type: "image/png" }),
        );
      } else if (node.tagName === "IMG") {
        // Read image pixels directly: a wide image may display at a fraction
        // of a CSS pixel high, which cannot survive a DOM/SVG capture.
        const img = node as HTMLImageElement;
        const response = await fetch(img.currentSrc || img.src, {
          signal,
          credentials: "same-origin",
        });
        if (!response.ok) throw Error("Could not load this image. Choose it again or try another.");
        captured = await createImageBitmap(await response.blob());
      } else {
        const bounds = node.getBoundingClientRect();
        const width = Math.max(1, bounds.width);
        const height = Math.max(1, bounds.height);
        const scale = previewCaptureScale(width, height);
        if (choice.kind === "Diagram") {
          captured = await previewDiagram(node, width, height, scale);
        } else {
          const { domToCanvas } = await import("modern-screenshot");
          captured = await domToCanvas(node, { backgroundColor: "#ffffff", width, height, scale });
        }
      }
      // Normalize the capture's actual dimensions too: DOM layout and capture
      // rounding can differ. Compose and retain this same bounded raster.
      try {
        signal.throwIfAborted();
        const visualCanvas = document.createElement("canvas");
        const size = previewSourceSize(captured.width, captured.height);
        visualCanvas.width = size.width;
        visualCanvas.height = size.height;
        const visualContext = visualCanvas.getContext("2d");
        if (!visualContext) throw Error("Could not draw this preview. Choose a different image.");
        if (chartBackground) {
          visualContext.fillStyle = chartBackground;
          visualContext.fillRect(0, 0, size.width, size.height);
        }
        visualContext.drawImage(captured, 0, 0, size.width, size.height);
        visual = visualCanvas;
      } finally {
        if ("close" in captured) captured.close();
      }
      // Preserve the exact uncaptioned raster used below. On approval it is
      // uploaded privately, just like an uploaded cover, for later text edits.
      sourceFile = new File([await pngBlob(visual)], `${choice.label.slice(0, 1000)}.png`, {
        type: "image/png",
      });
      if (sourceFile.size > IMAGE_MAX_BYTES)
        throw Error("Could not fit this visual into a preview. Choose a smaller visual.");
    }
    try {
      signal.throwIfAborted();
      const { x, y, width, height } =
        layout === "fill"
          ? previewFillRect(visual.width, visual.height)
          : previewCoverRect(visual.width, visual.height, layout === "fit" ? 582 : 390);
      context.drawImage(visual, x, y, width, height);
    } finally {
      if ("close" in visual) visual.close();
    }
  }
  // Visual-only layouts leave the title and byline to the receiving app.
  if (layout !== "caption") return finish(canvas, signal, sourceFile);
  // A separate caption keeps text readable without tinting or covering data.
  if (!textOnly) {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 438, 1200, 192);
  }
  const titleSize = textOnly ? 62 : 42;
  const titleHeight = textOnly ? 76 : 52;
  context.font = `600 ${titleSize}px system-ui, sans-serif`;
  const titleLines = previewTextLines(context, draft.title, 1072, textOnly ? 3 : 2);
  const titleY = textOnly ? 180 : 492;
  context.fillStyle = "#172a2b";
  titleLines.forEach((line, i) => context.fillText(line, 64, titleY + i * titleHeight));
  const captionY = titleY + Math.max(0, titleLines.length - 1) * titleHeight + 48;
  context.fillStyle = "#536466";
  context.font = "28px system-ui, sans-serif";
  const byline = draft.author?.trim() ? `by ${draft.author.trim()}` : "";
  if (byline) {
    previewTextLines(context, byline, 920, 1).forEach((line) =>
      context.fillText(line, 64, captionY),
    );
  }
  // Long descriptions belong in the card's metadata. Text-only cards have
  // room for an excerpt; visual cards keep the artwork and byline prominent.
  if (textOnly || !byline) {
    const descriptionY = captionY + (byline ? 44 : 0);
    const lines = previewTextLines(context, draft.description, 920, textOnly ? 3 : 1);
    lines.forEach((line, i) => context.fillText(line, 64, descriptionY + i * 40));
  }
  return finish(canvas, signal, sourceFile);
}

async function finish(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  sourceFile: File | undefined,
): Promise<{ blob: Blob; sourceFile: File | undefined }> {
  signal.throwIfAborted();
  const blob = await pngBlob(canvas);
  signal.throwIfAborted();
  return { blob, sourceFile };
}
