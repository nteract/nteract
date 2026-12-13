import { captureAllowed } from "./card-raster.ts";

// Start only this build's modules. Neither the Page nor the saved image
// supplies a URL. Import, input validation and frame creation stay with
// the live renderer. Moving the template consumes it once per document.
export function preloadExecutableView(doc: Document) {
  const hints = doc.head.querySelector<HTMLTemplateElement>("template#executable-view-preloads");
  if (hints) hints.replaceWith(hints.content);
}

// The library supplies this ref from the loaded editor. Wait for the
// saved image too so renderer downloads cannot hold up its first paint.
export function prepareExecutableImage(image: HTMLImageElement | null) {
  if (!image) return;
  const doc = image.ownerDocument;
  const win = doc.defaultView;
  if (
    !win?.IntersectionObserver ||
    !captureAllowed(win.navigator) ||
    !doc.getElementById("executable-view-preloads")
  )
    return;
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
    preloadExecutableView(doc);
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
