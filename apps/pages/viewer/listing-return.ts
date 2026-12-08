// A foreground tab can receive focus, visibilitychange and pageshow together.
// Each mounted listing owns its listeners and does no work while hidden.
export function onListingReturn(refresh: () => void): () => void {
  let last = performance.now();
  const away = () => {
    last = -Infinity;
  };
  const resume = (event: Event) => {
    if (document.visibilityState === "hidden") return away();
    if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
    const now = performance.now();
    if (now - last < 1000) return;
    last = now;
    refresh();
  };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("blur", away);
  const events = ["focus", "online", "pageshow"];
  for (const event of events) window.addEventListener(event, resume);
  return () => {
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("blur", away);
    for (const event of events) window.removeEventListener(event, resume);
  };
}
