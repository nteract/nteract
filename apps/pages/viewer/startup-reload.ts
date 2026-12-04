/** Keep the complete shared address when reloading before the app has loaded. */
export function enableStartupReload(document: Document, reload: () => void) {
  document.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const target = event.target as Element | null;
    if (!target?.closest?.("[data-startup-reload]")) return;
    event.preventDefault();
    reload();
  });
}
