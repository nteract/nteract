"""Host-side search and page-cited reader for pre-extracted PDF/XLSX public records (`PH-3`).

Ingests the R2 / DO search-ready layout:
  <root>/catalog.jsonl         (1 JSON object per doc: doc_id, agency, fiscal_year,
                                report_stage, title, ...)
  <root>/pages/<doc_id>.jsonl  (1 JSON object per page/sheet: {doc_id, page, sheet, text})

Designed for both Monty `external_lookup` and direct OpenAI tool dispatch so
models cite exact `(doc_id, fiscal_year, report_stage, page)` deterministically.
"""

from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SEARCH_RECORDS_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "search_records",
        "description": (
            "Search indexed public records (PDFs, spreadsheets, agency reports, and structured "
            "documents) by keyword and optional fiscal_year / agency filter. "
            "Returns matching "
            "`(doc_id, page, page_count, sheet, fiscal_year, report_stage, snippet)` hits "
            "(plus `available_pages` if page numbers have gaps); check `page_count` and do not "
            "request pages beyond the final page."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Case-insensitive search terms (all words matched)",
                },
                "fiscal_year": {
                    "type": "string",
                    "description": "Optional filter, e.g. 'FY 2025-26'",
                },
                "agency": {
                    "type": "string",
                    "description": "Optional agency filter, e.g. 'HCD', 'DOF', 'CDE'",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max hits to return (default 8, max 25)",
                },
            },
            "required": ["query"],
        },
    },
}

READ_RECORD_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "read_record",
        "description": (
            "Read one exact page (or Excel worksheet) from an indexed public record by `doc_id` "
            "and `page` (1-based; `1..page_count` for contiguous docs) to verify numbers and "
            "citations verbatim. "
            "Returns `text` alongside `page_count` (and `available_pages` if gapped) so you do "
            "not probe past the final page."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "doc_id": {"type": "string"},
                "page": {
                    "type": "integer",
                    "description": "1-based page number (1..page_count for contiguous docs)",
                },
                "max_chars": {
                    "type": "integer",
                    "description": "Optional character cap (default 12000)",
                },
            },
            "required": ["doc_id", "page"],
        },
    },
}


@dataclass
class RecordLibrary:
    root: Path
    catalog: dict[str, dict[str, Any]] = field(default_factory=dict, init=False)
    _pages_cache: dict[str, dict[int, dict[str, Any]]] = field(
        default_factory=dict, init=False, repr=False
    )

    def __post_init__(self) -> None:
        self.root = Path(self.root)
        cat_path = self.root / "catalog.jsonl"
        if cat_path.is_file():
            for line in cat_path.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                if row.get("doc_id"):
                    self.catalog[str(row["doc_id"])] = row

    def _load_doc_pages(self, doc_id: str) -> dict[int, dict[str, Any]]:
        if doc_id not in self._pages_cache:
            pages_file = self.root / "pages" / f"{doc_id}.jsonl"
            by_page: dict[int, dict[str, Any]] = {}
            if pages_file.is_file():
                for line in pages_file.read_text(encoding="utf-8").splitlines():
                    if not line.strip():
                        continue
                    row = json.loads(line)
                    if "page" in row:
                        by_page[int(row["page"])] = row
            self._pages_cache[doc_id] = by_page
        return self._pages_cache[doc_id]

    @staticmethod
    def _page_bounds_fields(pages: dict[int, dict[str, Any]]) -> dict[str, Any]:
        fields: dict[str, Any] = {"page_count": len(pages)}
        if pages and (min(pages) != 1 or max(pages) != len(pages)):
            fields["available_pages"] = sorted(pages)
        return fields

    def list_documents(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for doc_id, meta in sorted(self.catalog.items()):
            pages = self._load_doc_pages(doc_id)
            out.append(
                {
                    "doc_id": doc_id,
                    "agency": meta.get("agency"),
                    "fiscal_year": meta.get("fiscal_year"),
                    "report_stage": meta.get("report_stage"),
                    "title": meta.get("title"),
                    "source_url": meta.get("source_url"),
                    **self._page_bounds_fields(pages),
                }
            )
        return out

    def search(
        self,
        query: str,
        *,
        fiscal_year: str | None = None,
        agency: str | None = None,
        limit: int = 8,
    ) -> list[dict[str, Any]]:
        terms = [t.lower() for t in re.findall(r"\S+", query or "") if t.strip()]
        if not terms:
            return []
        cap = max(1, min(int(limit or 8), 25))
        hits: list[tuple[int, dict[str, Any]]] = []

        for doc_id, meta in self.catalog.items():
            if fiscal_year and str(meta.get("fiscal_year", "")).lower() != fiscal_year.lower():
                continue
            if agency and str(meta.get("agency", "")).lower() != agency.lower():
                continue
            pages = self._load_doc_pages(doc_id)
            bounds = self._page_bounds_fields(pages)
            for pno, prow in pages.items():
                text = str(prow.get("text") or "")
                low = text.lower()
                if not all(t in low for t in terms):
                    continue
                score = sum(low.count(t) for t in terms)
                first_pos = min(low.find(t) for t in terms)
                start = max(0, first_pos - 100)
                end = min(len(text), first_pos + 260)
                snippet = text[start:end].replace("\n", " ").strip()
                hits.append(
                    (
                        score,
                        {
                            "doc_id": doc_id,
                            "page": pno,
                            **bounds,
                            "sheet": prow.get("sheet"),
                            "agency": meta.get("agency"),
                            "fiscal_year": meta.get("fiscal_year"),
                            "report_stage": meta.get("report_stage"),
                            "title": meta.get("title"),
                            "source_url": meta.get("source_url"),
                            "snippet": snippet,
                        },
                    )
                )

        hits.sort(key=lambda x: (-x[0], x[1]["doc_id"], x[1]["page"]))
        return [h[1] for h in hits[:cap]]

    def read_page(self, doc_id: str, page: int, *, max_chars: int = 12000) -> dict[str, Any]:
        if doc_id not in self.catalog:
            return {"error": f"Unknown doc_id {doc_id!r}"}
        pages = self._load_doc_pages(doc_id)
        bounds = self._page_bounds_fields(pages)
        prow = pages.get(int(page))
        if prow is None:
            return {
                "error": f"Page {page} not found in {doc_id!r} (available: {len(pages)} pages)",
                "doc_id": doc_id,
                "page": int(page),
                **bounds,
            }
        meta = self.catalog[doc_id]
        text = str(prow.get("text") or "")
        lim = max(500, min(int(max_chars or 12000), 40000))
        truncated = len(text) > lim
        return {
            "doc_id": doc_id,
            "page": int(page),
            **bounds,
            "sheet": prow.get("sheet"),
            "agency": meta.get("agency"),
            "fiscal_year": meta.get("fiscal_year"),
            "report_stage": meta.get("report_stage"),
            "title": meta.get("title"),
            "source_url": meta.get("source_url"),
            "text": text[:lim],
            "truncated": truncated,
        }


class RemoteRecordClient:
    """HTTP client matching `RecordLibrary` against a deployed records Worker (e.g. Cloudflare).

    Exposes `.list_docs()`, `.search(...)`, and `.read_page(...)` so the exact same
    Monty Code Mode host functions run identically locally and in deployed Workers.
    """

    def __init__(
        self,
        base_url: str,
        *,
        headers: dict[str, str] | None = None,
        timeout_s: float = 15.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._headers = {"Accept": "application/json", **(headers or {})}
        self._timeout_s = timeout_s

    def _get_json(self, path: str, params: dict[str, Any] | None = None) -> Any:
        url = f"{self.base_url}{path}"
        if params:
            clean = {k: str(v) for k, v in params.items() if v is not None and str(v).strip() != ""}
            if clean:
                url = f"{url}?{urllib.parse.urlencode(clean)}"
        req = urllib.request.Request(url, headers=self._headers, method="GET")
        with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def list_documents(self, *, agency: str | None = None) -> list[dict[str, Any]]:
        data = self._get_json("/api/docs", {"agency": agency})
        docs = data.get("docs", data) if isinstance(data, dict) else data
        return list(docs) if isinstance(docs, list) else []

    def search(
        self,
        query: str,
        *,
        fiscal_year: str | None = None,
        agency: str | None = None,
        limit: int = 8,
    ) -> list[dict[str, Any]]:
        data = self._get_json(
            "/api/search",
            {"q": query, "fiscal_year": fiscal_year, "agency": agency, "limit": limit},
        )
        hits = data.get("results", data.get("hits", data)) if isinstance(data, dict) else data
        return list(hits) if isinstance(hits, list) else []

    def read_page(self, doc_id: str, page: int, *, max_chars: int = 12000) -> dict[str, Any]:
        safe_id = urllib.parse.quote(str(doc_id), safe="")
        data = self._get_json(f"/api/docs/{safe_id}/pages/{int(page)}", {"max_chars": max_chars})
        return (
            dict(data)
            if isinstance(data, dict)
            else {"error": f"Unexpected response for {doc_id} p.{page}"}
        )


def records_extension(library: RecordLibrary | RemoteRecordClient) -> Any:
    """Create a `MontyExtension` exposing search_records, read_record, and list_records."""
    from pages_harness.monty_repl import MontyExtension  # noqa: PLC0415

    def search_records(
        query: str,
        fiscal_year: str | None = None,
        agency: str | None = None,
        limit: int = 8,
    ) -> list[dict[str, Any]]:
        return list(library.search(query, fiscal_year=fiscal_year, agency=agency, limit=int(limit)))

    def read_record(doc_id: str, page: int, max_chars: int = 12000) -> dict[str, Any]:
        return dict(library.read_page(str(doc_id), int(page), max_chars=int(max_chars)))

    def list_records(agency: str | None = None) -> list[dict[str, Any]]:
        docs = list(library.list_documents())
        if agency:
            docs = [d for d in docs if str(d.get("agency") or "").lower() == agency.lower()]
        return docs

    return MontyExtension(
        name="records",
        functions={
            "search_records": search_records,
            "read_record": read_record,
            "list_records": list_records,
        },
        doc=(
            "search_records(query, fiscal_year=None, agency=None, limit=8), "
            "read_record(doc_id, page, max_chars=12000), list_records(agency=None) "
            "(results include page_count, plus available_pages when page numbers have gaps; "
            "do not request pages past the final page)."
        ),
        counter_key="record_calls",
    )
