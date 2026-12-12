import { typeIconChar } from "./cell-renderer";
import type { Column, TableData } from "./table-types";

export type DetailSheet = {
  show(dataRow: number, columns: readonly Column[], data: TableData): void;
  dismiss(): void;
};

export function createDetailSheet(): DetailSheet {
  let activeDetailSheet: HTMLDivElement | null = null;

  function dismiss() {
    if (!activeDetailSheet) return;
    const sheet = activeDetailSheet;
    const backdrop = sheet.previousElementSibling as HTMLElement | null;
    sheet.classList.remove("sift-detail-sheet-open");
    sheet.addEventListener(
      "transitionend",
      () => {
        sheet.remove();
        backdrop?.remove();
      },
      { once: true },
    );
    activeDetailSheet = null;
  }

  function show(dataRow: number, columns: readonly Column[], data: TableData) {
    // A windowed placeholder has nothing to show yet.
    if (dataRow < 0) return;

    // Dismiss any existing sheet first
    dismiss();

    // Backdrop
    const backdrop = document.createElement("div");
    backdrop.className = "sift-root sift-detail-backdrop";
    backdrop.addEventListener("click", dismiss);

    // Sheet
    const sheet = document.createElement("div");
    sheet.className = "sift-root sift-detail-sheet";

    // Header with row number and close button
    const header = document.createElement("div");
    header.className = "sift-detail-header";

    const title = document.createElement("span");
    title.className = "sift-detail-title";
    title.textContent = `Row ${dataRow + 1}`;

    const closeBtn = document.createElement("button");
    closeBtn.className = "sift-detail-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", dismiss);

    header.appendChild(title);
    header.appendChild(closeBtn);
    sheet.appendChild(header);

    // Column-value list
    const list = document.createElement("div");
    list.className = "sift-detail-list";

    for (let c = 0; c < columns.length; c++) {
      const row = document.createElement("div");
      row.className = "sift-detail-row";

      const nameEl = document.createElement("div");
      nameEl.className = "sift-detail-col-name";

      const icon = document.createElement("span");
      icon.className = "sift-detail-type-icon";
      icon.textContent = typeIconChar(columns[c].columnType);

      const label = document.createElement("span");
      label.textContent = columns[c].label;

      nameEl.appendChild(icon);
      nameEl.appendChild(label);

      const valueEl = document.createElement("div");
      valueEl.className = "sift-detail-col-value";

      const raw = data.getCellRaw(dataRow, c);
      if (raw == null) {
        const badge = document.createElement("span");
        badge.className = "sift-badge sift-badge-null";
        badge.textContent = "null";
        valueEl.appendChild(badge);
      } else if (columns[c].columnType === "boolean") {
        const badge = document.createElement("span");
        badge.className = raw ? "sift-badge sift-badge-true" : "sift-badge sift-badge-false";
        badge.textContent = raw ? "Yes" : "No";
        valueEl.appendChild(badge);
      } else if (
        Array.isArray(raw) &&
        raw.length > 0 &&
        raw.every((item) => !Array.isArray(item) && (typeof item !== "object" || item === null))
      ) {
        valueEl.classList.add("sift-cell-list");
        for (const item of raw) {
          const badge = document.createElement("span");
          badge.className = "sift-badge sift-badge-list-item";
          badge.textContent = item == null ? "null" : String(item);
          valueEl.appendChild(badge);
        }
      } else {
        valueEl.textContent = data.getCell(dataRow, c);
      }

      row.appendChild(nameEl);
      row.appendChild(valueEl);
      list.appendChild(row);
    }

    sheet.appendChild(list);

    document.body.appendChild(backdrop);
    document.body.appendChild(sheet);
    activeDetailSheet = sheet;

    // Trigger slide-up animation on next frame
    requestAnimationFrame(() => {
      sheet.classList.add("sift-detail-sheet-open");
    });
  }

  return { show, dismiss };
}
