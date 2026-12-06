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

if (typeof document !== "undefined" && typeof navigator !== "undefined")
  wireConnectCopyButtons(document, navigator);
