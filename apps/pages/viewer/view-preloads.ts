import { captureAllowed } from "./card-raster.ts";

// Leave modulepreload to live imports. Unlike an HTTP prefetch, a failed
// modulepreload can make a later import reject for the life of the tab.
export function preloadExecutableView(doc: Document) {
  doc.head.querySelector("template#executable-view-prefetch")?.remove();
  const hints = doc.head.querySelector<HTMLTemplateElement>("template#executable-view-preloads");
  if (hints) hints.replaceWith(hints.content);
}

// The library supplies this ref from the loaded editor. Wait for the
// saved image too so renderer downloads cannot hold up its first paint.
export function prepareExecutableImage(image: HTMLImageElement | null) {
  if (!image) return;
  const doc = image.ownerDocument;
  const win = doc.defaultView;
  const hints = doc.head.querySelector<HTMLTemplateElement>("template#executable-view-prefetch");
  if (!hints || !win?.IntersectionObserver || !captureAllowed(win.navigator)) return;
  // Native lazy loading reaches beyond the viewport. Let the browser
  // report visibility without forcing layout while mounting the preview.
  const observer = new win.IntersectionObserver((entries) => {
    if (
      doc.hidden ||
      !image.isConnected ||
      !entries.some((entry) => entry.isIntersecting && entry.intersectionRatio > 0)
    )
      return;
    observer.disconnect();
    hints.replaceWith(hints.content);
  });
  const loaded = () => {
    if (image.naturalWidth) observer.observe(image);
  };
  if (image.complete) loaded();
  else image.addEventListener("load", loaded, { once: true });
  return () => {
    image.removeEventListener("load", loaded);
    observer.disconnect();
  };
}
