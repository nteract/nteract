import { predicateToEnglish } from "./filter-schema";
import type { Count, TableQuery } from "./query";
import type { Column, ColumnFilter, ColumnSummary } from "./table-types";

/**
 * Footer copy for a provider result. `K` is the resident row count; the
 * count describes the whole dataset. These are the strings hosts and tests
 * match on, so they live here and nowhere else.
 */
export const footerText = {
  committed(query: TableQuery | null, count: Count | undefined, shown: number): string {
    const noun =
      query && query.filters.length > 0 ? "whole-dataset matches" : "rows in whole dataset";
    const k = `${shown.toLocaleString()} rows shown`;
    switch (count?.kind) {
      case "exact":
        return `${count.value.toLocaleString()} ${noun} · ${k}`;
      case "estimate":
        return `≈${count.value.toLocaleString()} ${noun} · Estimated · ${k}`;
      case "lower-bound":
        return `≥${count.value.toLocaleString()} ${noun} · ${k}`;
      default:
        return `Counting ${noun}… · ${k}`;
    }
  },
  localOverCommitted(filtered: number, shown: number): string {
    return `${filtered.toLocaleString()} of ${shown.toLocaleString()} shown rows · Filters use shown rows`;
  },
};

export function filterLabel(
  f: ColumnFilter,
  columns: readonly Column[],
  colIndex?: number,
): string {
  if (!f) return "";
  switch (f.kind) {
    case "range": {
      if (colIndex !== undefined && columns[colIndex].columnType === "timestamp") {
        const tz = columns[colIndex].timezone ?? "UTC";
        const fmt = (v: number) =>
          new Date(v).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            year: "2-digit",
            timeZone: tz,
          });
        return `${fmt(f.min)} – ${fmt(f.max)}`;
      }
      const minStr = f.min.toLocaleString(undefined, {
        maximumFractionDigits: 1,
      });
      const maxStr = f.max.toLocaleString(undefined, {
        maximumFractionDigits: 1,
      });
      return minStr === maxStr ? minStr : `${minStr} – ${maxStr}`;
    }
    case "set": {
      const vals = [...f.values];
      if (vals.length === 1) return vals[0];
      return `${vals.length} values`;
    }
    case "not-in": {
      const vals = [...f.values];
      if (vals.length === 1) return `not ${vals[0]}`;
      return `not ${vals.length} values`;
    }
    case "boolean":
      return f.value ? "Yes" : "No";
  }
}

export function hiddenLabel(
  c: number,
  unfilteredSummaries: readonly ColumnSummary[],
  filteredSummaries: readonly ColumnSummary[],
): string | null {
  const full = unfilteredSummaries[c];
  const filtered = filteredSummaries[c];
  if (!full || !filtered) return null;

  if (full.kind === "categorical" && filtered.kind === "categorical") {
    const hidden = full.uniqueCount - filtered.uniqueCount;
    if (hidden > 0) return `${hidden} values hidden`;
    return null;
  }
  if (full.kind === "boolean" && filtered.kind === "boolean") {
    const anyHidden =
      (full.trueCount > 0 && filtered.trueCount === 0) ||
      (full.falseCount > 0 && filtered.falseCount === 0) ||
      (full.nullCount > 0 && filtered.nullCount === 0);
    return anyHidden ? "Some values hidden" : null;
  }
  // Numeric/timestamp — check if range narrowed
  if (
    (full.kind === "numeric" && filtered.kind === "numeric") ||
    (full.kind === "timestamp" && filtered.kind === "timestamp")
  ) {
    // Binary numeric columns show selection via the ratio bar — no need for "values hidden"
    if (full.kind === "numeric" && full.uniqueCount === 2) return null;
    if (full.min !== filtered.min || full.max !== filtered.max) {
      return "values hidden";
    }
  }
  return null;
}

/** Committed filters first: they describe the rows, local pills narrow them. */
export function appendCommittedPills(
  filterPillsEl: HTMLElement,
  committedQuery: TableQuery | null | undefined,
  onCommittedQueryChange?: (next: TableQuery) => void,
): void {
  const query = committedQuery;
  if (!query) return;
  query.filters.forEach((predicate, index) => {
    const pill = document.createElement("span");
    pill.className = "sift-filter-pill sift-filter-pill--committed";
    pill.title = "Applied to the whole dataset";

    const label = document.createElement("span");
    label.className = "sift-filter-pill-label";
    label.textContent = predicateToEnglish(predicate);

    const closeBtn = document.createElement("button");
    closeBtn.className = "sift-filter-pill-x";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Remove this filter from the whole-dataset query");
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onCommittedQueryChange?.({
        ...query,
        filters: query.filters.filter((_, i) => i !== index),
      });
    });

    pill.append(label, closeBtn);
    filterPillsEl.appendChild(pill);
  });
}

export type RebuildFilterPillsParams = {
  filterPillsEl: HTMLElement;
  columns: readonly Column[];
  filters: readonly ColumnFilter[];
  committedQuery: TableQuery | null | undefined;
  onClearFilter: (colIndex: number) => void;
  onCommittedQueryChange?: (next: TableQuery) => void;
};

export function rebuildFilterPills({
  filterPillsEl,
  columns,
  filters,
  committedQuery,
  onClearFilter,
  onCommittedQueryChange,
}: RebuildFilterPillsParams): void {
  filterPillsEl.innerHTML = "";
  appendCommittedPills(filterPillsEl, committedQuery, onCommittedQueryChange);
  for (let c = 0; c < columns.length; c++) {
    const f = filters[c];
    if (!f) continue;
    const pill = document.createElement("span");
    pill.className = "sift-filter-pill";

    let text = columns[c].label + ": ";
    switch (f.kind) {
      case "range": {
        const colType = columns[c].columnType;
        const tz = columns[c].timezone ?? "UTC";
        if (f.min === f.max) {
          if (colType === "timestamp") {
            text += new Date(f.min).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
              year: "2-digit",
              timeZone: tz,
            });
          } else {
            text += f.min.toLocaleString(undefined, {
              maximumFractionDigits: 1,
            });
          }
        } else if (colType === "timestamp") {
          const fmt = (v: number) =>
            new Date(v).toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
              year: "2-digit",
              timeZone: tz,
            });
          text += `${fmt(f.min)} – ${fmt(f.max)}`;
        } else {
          const minStr = f.min.toLocaleString(undefined, {
            maximumFractionDigits: 1,
          });
          const maxStr = f.max.toLocaleString(undefined, {
            maximumFractionDigits: 1,
          });
          text += minStr === maxStr ? minStr : `${minStr} – ${maxStr}`;
        }
        break;
      }
      case "set":
        text += [...f.values].map((v) => (v.length > 12 ? v.slice(0, 11) + "…" : v)).join(", ");
        break;
      case "boolean":
        text += f.value ? "Yes" : "No";
        break;
    }

    const label = document.createElement("span");
    label.className = "sift-filter-pill-label";
    label.textContent = text;

    const closeBtn = document.createElement("button");
    closeBtn.className = "sift-filter-pill-x";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClearFilter(c);
    });

    pill.append(label, closeBtn);
    filterPillsEl.appendChild(pill);
  }
}

export type UpdateFilteredLabelsParams = {
  columns: readonly Column[];
  headerCells: readonly HTMLDivElement[];
  filters: readonly ColumnFilter[];
  unfilteredSummaries: readonly ColumnSummary[];
  filteredSummaries: readonly ColumnSummary[];
};

export function updateFilteredLabels({
  columns,
  headerCells,
  filters,
  unfilteredSummaries,
  filteredSummaries,
}: UpdateFilteredLabelsParams): void {
  const active = filters.some((f) => f !== null);
  for (let c = 0; c < columns.length; c++) {
    const th = headerCells[c];
    const label = th.querySelector(".sift-th-label") as HTMLElement;

    // Remove existing filter line
    const existing = th.querySelector(".sift-filter-line");
    if (existing) existing.remove();

    const f = filters[c];

    if (label) {
      label.style.color = f ? "var(--sift-accent)" : "";
      label.textContent = columns[c].label;
    }

    if (active) {
      const parts: string[] = [];
      if (f) parts.push(filterLabel(f, columns, c));
      const hidden = hiddenLabel(c, unfilteredSummaries, filteredSummaries);
      if (hidden) parts.push(hidden);

      if (parts.length > 0) {
        const line = document.createElement("div");
        line.className = "sift-filter-line";
        line.textContent = parts.join(" · ");
        th.appendChild(line);
      }

      // Detailed hover tooltip showing which filters affect this column
      if (!f) {
        const activeFilters: string[] = [];
        for (let i = 0; i < columns.length; i++) {
          if (filters[i]) {
            activeFilters.push(`${columns[i].label}: ${filterLabel(filters[i], columns, i)}`);
          }
        }
        th.title = `Values filtered by ${activeFilters.join(", ")}`;
      } else {
        th.title = "";
      }
    } else {
      th.title = "";
    }
  }
}
