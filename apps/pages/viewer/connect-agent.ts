// This page handles only public endpoint/header examples, never a credential.
export function wireConnectCopyButtons(doc: Document, nav: Navigator): void {
  const copyStatus = doc.querySelector(".setup-copy-status");
  if (typeof nav.clipboard?.writeText !== "function") return;
  for (const button of doc.querySelectorAll("button")) {
    const target = button.dataset.copy;
    if (!target) continue;
    button.hidden = false;
    button.addEventListener("click", async () => {
      const value = doc.getElementById(target)?.textContent;
      if (!value) return;
      button.disabled = true;
      try {
        await nav.clipboard.writeText(value);
        if (copyStatus)
          copyStatus.textContent =
            button.dataset.copyMessage ||
            (button.dataset.copy === "mcp-endpoint"
              ? "Server URL copied."
              : "Headers copied. Replace the placeholders in your client.");
      } catch {
        if (copyStatus) copyStatus.textContent = "Couldn't copy. Select and copy the value above.";
      } finally {
        button.disabled = false;
      }
    });
  }
}

function openAncestorDetails(element: Element | null): void {
  let current: Element | null = element;
  while (current) {
    if (current.tagName === "DETAILS") (current as HTMLDetailsElement).open = true;
    current = current.parentElement;
  }
}

/** Progressively enhance each client picker into an accessible tab view with
 * hash deep-links. Without script, all client panels stay visible in order. */
export function wireConnectClientPickers(doc: Document): void {
  const pickers: Array<{
    select: (id: string, options?: { updateHash?: boolean; focus?: boolean }) => boolean;
    contains: (element: Element) => boolean;
  }> = [];

  for (const root of doc.querySelectorAll<HTMLElement>("[data-client-picker]")) {
    const tablist = root.querySelector<HTMLElement>(".setup-tabs");
    const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-client-tab]")];
    const panels = [...root.querySelectorAll<HTMLElement>("[data-client-panel]")];
    if (!tablist || tabs.length === 0 || panels.length === 0) continue;

    const validIds = new Set(
      tabs.map((tab) => tab.dataset.clientTab).filter((id): id is string => Boolean(id)),
    );
    const defaultId = tabs[0].dataset.clientTab ?? "";

    const select = (
      requestedId: string,
      { updateHash = false, focus = false }: { updateHash?: boolean; focus?: boolean } = {},
    ): boolean => {
      const activeId = validIds.has(requestedId) ? requestedId : defaultId;
      if (!activeId) return false;
      let activeTab: HTMLButtonElement | null = null;
      for (const tab of tabs) {
        const selected = tab.dataset.clientTab === activeId;
        tab.setAttribute("aria-selected", selected ? "true" : "false");
        tab.tabIndex = selected ? 0 : -1;
        if (selected) activeTab = tab;
      }
      for (const panel of panels) {
        panel.hidden = panel.dataset.clientPanel !== activeId;
      }
      if (updateHash) {
        try {
          doc.defaultView?.history?.replaceState?.(null, "", `#${activeId}`);
        } catch {
          // Ignore opaque-origin history errors in embedded or synthetic documents.
        }
      }
      if (focus) activeTab?.focus();
      return true;
    };

    tablist.hidden = false;
    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        const id = tab.dataset.clientTab;
        if (id) select(id, { updateHash: true });
      });
    }

    tablist.addEventListener("keydown", (event) => {
      const current = tabs.indexOf(doc.activeElement as HTMLButtonElement);
      if (current === -1) return;
      let next = -1;
      if (event.key === "ArrowRight") next = (current + 1) % tabs.length;
      else if (event.key === "ArrowLeft") next = (current - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      if (next === -1) return;
      event.preventDefault();
      const id = tabs[next].dataset.clientTab;
      if (id) select(id, { updateHash: true, focus: true });
    });

    select(defaultId);
    pickers.push({ select, contains: (element) => root.contains(element) });
  }

  const revealHash = (rawHash: string): void => {
    const id = rawHash.replace(/^#/, "");
    if (!id) return;
    const target = doc.getElementById(id);
    if (!target) return;
    const panel = target.closest<HTMLElement>("[data-client-panel]");
    if (panel?.dataset.clientPanel) {
      for (const picker of pickers) {
        if (picker.contains(panel)) picker.select(panel.dataset.clientPanel);
      }
    }
    openAncestorDetails(target);
  };

  if (doc.defaultView?.location?.hash) revealHash(doc.defaultView.location.hash);

  doc.defaultView?.addEventListener("hashchange", () => {
    revealHash(doc.defaultView?.location?.hash ?? "");
  });

  for (const anchor of doc.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    anchor.addEventListener("click", () => {
      const href = anchor.getAttribute("href");
      if (href) revealHash(href);
    });
  }
}

export function wireConnectPage(doc: Document, nav: Navigator): void {
  wireConnectCopyButtons(doc, nav);
  wireConnectClientPickers(doc);
}

if (typeof document !== "undefined" && typeof navigator !== "undefined")
  wireConnectPage(document, navigator);
