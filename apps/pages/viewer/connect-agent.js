// @ts-check
// This page handles only public endpoint/header examples, never a credential.
const copyStatus = document.querySelector(".setup-copy-status");
if (typeof navigator.clipboard?.writeText === "function") {
  for (const button of document.querySelectorAll("button")) {
    const target = button.dataset.copy;
    if (!target) continue;
    button.hidden = false;
    button.addEventListener("click", async () => {
      const value = document.getElementById(target)?.textContent;
      if (!value) return;
      button.disabled = true;
      try {
        await navigator.clipboard.writeText(value);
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
