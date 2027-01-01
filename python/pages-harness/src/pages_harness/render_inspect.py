"""Local headless Chromium render-link inspector and pooled verifier for nteract Pages.

Opens single-use Pages render links (`http://localhost:<port>/render/<page_id>...`,
returned by `read_page(render="link")` or `set_view` `preview.url`), waits for
`data-render-state` to reach `settled` or `failed`, reads the embedded JSON render
report, inspects child iframes for blank renders and collapsed zero-area bar layers,
captures `pageerror`/console errors, and optionally returns a PNG screenshot as an
OpenAI-compatible `image_url` block.

`HeadlessRenderVerifier` owns one dedicated daemon thread running `sync_playwright()`
and a pooled headless Chromium `Browser`, serving concurrent callers via a job queue
without Playwright thread/greenlet-affinity errors.
"""

from __future__ import annotations

import atexit
import base64
import concurrent.futures
import contextlib
import json
import os
import queue
import re
import threading
import time
import weakref
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

_REV_RE = re.compile(r"-(\d+)(?:/|$)")
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")

_CACHE_PATTERNS: tuple[str, ...] = (
    "chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell",
    "chromium_headless_shell-*/chrome-linux*/headless_shell",
    "chromium-*/chrome-*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chromium-*/chrome-linux*/chrome",
)

_SYSTEM_CHROME_FALLBACKS: tuple[Path, ...] = (
    Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    Path("/usr/bin/chromium"),
    Path("/usr/bin/google-chrome"),
)

_WAIT_RENDER_STATE_JS = """() => {
    const ds = document.documentElement && document.documentElement.dataset
        ? document.documentElement.dataset.renderState
        : null;
    const st =
        ds ||
        document.querySelector('[data-render-state]')?.getAttribute('data-render-state');
    return st === 'settled' || st === 'failed';
}"""

_READ_RENDER_STATE_JS = """() => {
    const ds = document.documentElement && document.documentElement.dataset
        ? document.documentElement.dataset.renderState
        : null;
    if (ds) return ds;
    const el = document.querySelector('[data-render-state]');
    return el ? el.getAttribute('data-render-state') : null;
}"""

_READ_RENDER_REPORT_JS = """() => {
    const selectors = [
        'script#pages-render-report',
        'script#render-report',
        'script[data-render-report]',
    ];
    for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent && el.textContent.trim()) {
            return el.textContent.trim();
        }
    }
    return null;
}"""

_INSPECT_FRAME_JS = """() => {
    const body = document.body;
    const docEl = document.documentElement;
    const svgEls = Array.from(document.querySelectorAll('svg'));
    const svgs = svgEls.length;
    const canvases = document.querySelectorAll('canvas').length;
    const tables = document.querySelectorAll('table').length;
    const text = ((body && body.innerText) || '').trim();
    const bodyRectH = body ? Math.round(body.getBoundingClientRect().height) : 0;
    const docScrollH = docEl ? Math.round(docEl.scrollHeight || 0) : 0;
    const bodyScrollH = body ? Math.round(body.scrollHeight || 0) : 0;
    const h = Math.max(bodyRectH, bodyScrollH, docScrollH);

    const isSvgHidden = (svg) => {
        if (!svg) return true;
        if (typeof svg.getClientRects === 'function' && svg.getClientRects().length === 0) {
            return true;
        }
        try {
            const st = window.getComputedStyle(svg);
            if (st && (st.display === 'none' || st.visibility === 'hidden')) {
                return true;
            }
        } catch (_) {}
        return false;
    };

    const isElementHidden = (el) => {
        if (!el) return true;
        try {
            const st = window.getComputedStyle(el);
            if (st && (st.display === 'none' || st.visibility === 'hidden')) {
                return true;
            }
        } catch (_) {}
        return false;
    };

    const controlEls = Array.from(
        document.querySelectorAll(
            'button, select, input:not([type="hidden"]), '
            + '[role="tab"], [role="radio"], [role="combobox"], '
            + '[role="slider"], [role="switch"]'
        )
    );
    let interactiveControls = 0;
    for (const ctrl of controlEls) {
        if (!isElementHidden(ctrl)) interactiveControls += 1;
    }

    const hasNonZeroBox = (el) => {
        try {
            if (typeof el.getBBox === 'function') {
                const bbox = el.getBBox();
                if (bbox && Number.isFinite(bbox.width) && Number.isFinite(bbox.height)) {
                    return bbox.width > 0.1 || bbox.height > 0.1;
                }
            }
        } catch (_) {}
        try {
            if (typeof el.getBoundingClientRect === 'function') {
                const rect = el.getBoundingClientRect();
                return rect.width > 0.1 || rect.height > 0.1;
            }
        } catch (_) {}
        return false;
    };

    let svgPrimitives = 0;
    let nonemptySvgs = 0;
    const svgBars = [];
    const svgNumericTicks = [];
    const parseTickNum = (raw) => {
        const cleaned = String(raw || '')
            .trim()
            .replace(/^[$€£+]/, '')
            .replace(/[%kKmMbB]$/, '')
            .replace(/,/g, '');
        if (!/^-?\\d+(?:\\.\\d+)?$/.test(cleaned)) return null;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : null;
    };
    for (const svg of svgEls) {
        if (isSvgHidden(svg)) continue;
        const svgRect = svg.getBoundingClientRect();
        let primsInSvg = 0;
        const primEls = svg.querySelectorAll(
            'rect, path, circle, ellipse, polygon, line, polyline'
        );
        for (const prim of primEls) {
            if (prim.closest('defs, clipPath, mask, pattern')) continue;
            if (!isElementHidden(prim) && hasNonZeroBox(prim)) {
                primsInSvg += 1;
                const tag = prim.tagName.toLowerCase();
                const isBarPath = tag === 'path' && (
                    prim.getAttribute('aria-roledescription') === 'bar'
                    || Boolean(prim.closest('g.mark-rect.role-mark, g[aria-roledescription="bar"]'))
                );
                if ((tag === 'rect' || isBarPath) && svgBars.length < 80) {
                    const r = prim.getBoundingClientRect();
                    // Intersect with svg bounds and any ancestor SVG clip-path rect
                    // so clipped bars report true visible height.
                    let x1 = Math.max(r.left, svgRect.left);
                    let y1 = Math.max(r.top, svgRect.top);
                    let x2 = Math.min(r.right, svgRect.right);
                    let y2 = Math.min(r.bottom, svgRect.bottom);
                    let cur = prim;
                    while (cur && cur !== svg) {
                        const cp = cur.getAttribute ? cur.getAttribute('clip-path') : null;
                        const m = cp && cp.match(/url\\(#([^)]+)\\)/);
                        if (m) {
                            const cpEl = svg.getElementById(m[1]);
                            const cpRectEl = cpEl && cpEl.querySelector('rect');
                            if (cpRectEl) {
                                const cr = cpRectEl.getBoundingClientRect();
                                if (cr.width > 0 && cr.height > 0) {
                                    x1 = Math.max(x1, cr.left);
                                    y1 = Math.max(y1, cr.top);
                                    x2 = Math.min(x2, cr.right);
                                    y2 = Math.min(y2, cr.bottom);
                                }
                            }
                        }
                        cur = cur.parentElement;
                    }
                    const vw = Math.max(0, x2 - x1);
                    const vh = Math.max(0, y2 - y1);
                    const isBg =
                        svgRect.width > 0
                        && svgRect.height > 0
                        && vw > svgRect.width * 0.9
                        && vh > svgRect.height * 0.9;
                    const st = window.getComputedStyle(prim);
                    const fill = st ? st.fill : '';
                    const op = st ? parseFloat(st.opacity || '1') : 1;
                    if (!isBg && vw > 0.5 && vh > 0.5 && fill !== 'none' && op > 0.05) {
                        svgBars.push({
                            x: Math.round(x1 * 10) / 10,
                            y: Math.round(y1 * 10) / 10,
                            w: Math.round(vw * 10) / 10,
                            h: Math.round(vh * 10) / 10,
                        });
                    }
                }
            }
        }
        const textEls = svg.querySelectorAll('text');
        for (const tEl of textEls) {
            if (svgNumericTicks.length >= 80) break;
            if (tEl.closest('defs, clipPath, mask, pattern') || isElementHidden(tEl)) continue;
            const raw = (tEl.textContent || '').trim();
            const val = parseTickNum(raw);
            if (val === null) continue;
            const r = tEl.getBoundingClientRect();
            if (r.width <= 0 && r.height <= 0) continue;
            svgNumericTicks.push({
                text: raw,
                value: val,
                x: Math.round((r.x + r.width / 2) * 10) / 10,
                y: Math.round((r.y + r.height / 2) * 10) / 10,
            });
        }
        svgPrimitives += primsInSvg;
        if (primsInSvg > 0) nonemptySvgs += 1;
    }

    const isCollapsedMark = (el) => {
        try {
            if (typeof el.getBBox === 'function') {
                const bbox = el.getBBox();
                if (bbox && Number.isFinite(bbox.width) && Number.isFinite(bbox.height)) {
                    return bbox.width <= 0.1 || bbox.height <= 0.1;
                }
            }
        } catch (_) {}
        try {
            if (typeof el.getBoundingClientRect === 'function') {
                const rect = el.getBoundingClientRect();
                return rect.width <= 0.1 || rect.height <= 0.1;
            }
        } catch (_) {}
        return false;
    };

    const collapsedBarLayers = [];
    let totalBars = 0;
    let totalCollapsedBars = 0;

    const recordLayer = (marks, label) => {
        const count = marks.length;
        if (count === 0) return;
        let collapsed = 0;
        for (const m of marks) {
            if (isCollapsedMark(m)) collapsed += 1;
        }
        totalBars += count;
        totalCollapsedBars += collapsed;
        if (count >= 2 && collapsed === count) {
            collapsedBarLayers.push({
                layer: label,
                bar_count: count,
                collapsed_bars: collapsed,
            });
        }
    };

    for (const svg of svgEls) {
        if (isSvgHidden(svg)) continue;
        const seenMarks = new Set();

        // 1. Inspect Vega-Lite / Vega rect/bar mark layer groups.
        //    Groups sharing a facet `.role-scope` and identical class name belong to one
        //    logical layer.
        const rectGroups = Array.from(
            svg.querySelectorAll('g.mark-rect, g[class*="mark-rect"]')
        );
        const scopedBuckets = new Map();
        for (const g of rectGroups) {
            if (isElementHidden(g)) continue;
            const marks = Array.from(g.querySelectorAll('path, rect')).filter(
                (m) => !seenMarks.has(m) && !isElementHidden(m)
            );
            for (const m of marks) seenMarks.add(m);
            const cls = (g.getAttribute('class') || '').trim() || 'mark-rect';
            const scope = typeof g.closest === 'function' ? g.closest('.role-scope') : null;
            if (scope) {
                let byCls = scopedBuckets.get(scope);
                if (!byCls) {
                    byCls = new Map();
                    scopedBuckets.set(scope, byCls);
                }
                if (!byCls.has(cls)) byCls.set(cls, []);
                byCls.get(cls).push(...marks);
            } else {
                recordLayer(marks, cls);
            }
        }
        for (const byCls of scopedBuckets.values()) {
            for (const [cls, marks] of byCls.entries()) {
                recordLayer(marks, cls);
            }
        }

        // 2. Inspect accessible bar groups (`g[aria-roledescription="bar"]`), supporting both
        //    layer container groups and per-bar wrapper groups.
        const ariaBarGroups = Array.from(
            svg.querySelectorAll('g[aria-roledescription="bar"]')
        );
        const singletonBuckets = new Map();
        for (const g of ariaBarGroups) {
            if (isElementHidden(g)) continue;
            const allMarks = Array.from(g.querySelectorAll('path, rect')).filter(
                (m) => !isElementHidden(m)
            );
            const marks = allMarks.filter((m) => !seenMarks.has(m));
            if (allMarks.length > 0 && marks.length === 0) continue;
            if (marks.length >= 2) {
                for (const m of marks) seenMarks.add(m);
                recordLayer(marks, 'g[aria-roledescription="bar"]');
            } else {
                const target = marks.length === 1 ? marks[0] : g;
                if (seenMarks.has(target)) continue;
                seenMarks.add(target);
                const key = g.parentElement || svg;
                if (!singletonBuckets.has(key)) singletonBuckets.set(key, []);
                singletonBuckets.get(key).push(target);
            }
        }
        for (const marks of singletonBuckets.values()) {
            recordLayer(marks, 'g[aria-roledescription="bar"]');
        }

        // 3. Inspect standalone bar path/rect marks not already inside a matched group.
        const standaloneBuckets = new Map();
        const ariaBarMarks = Array.from(
            svg.querySelectorAll(
                'path[aria-roledescription="bar"], rect[aria-roledescription="bar"]'
            )
        );
        for (const m of ariaBarMarks) {
            if (seenMarks.has(m) || isElementHidden(m)) continue;
            seenMarks.add(m);
            const key = m.parentElement || svg;
            if (!standaloneBuckets.has(key)) standaloneBuckets.set(key, []);
            standaloneBuckets.get(key).push(m);
        }
        for (const marks of standaloneBuckets.values()) {
            recordLayer(marks, 'path[aria-roledescription="bar"]');
        }
    }

    return {
        svgs,
        canvases,
        tables,
        text: text.slice(0, 500),
        full_text: text.slice(0, 2000),
        h,
        bar_count: totalBars,
        collapsed_bars: totalCollapsedBars,
        collapsed_bar_layers: collapsedBarLayers,
        interactive_controls: interactiveControls,
        svg_primitives: svgPrimitives,
        nonempty_svgs: nonemptySvgs,
        svg_bars: svgBars,
        svg_numeric_ticks: svgNumericTicks,
    };
}"""

INSPECT_RENDER_LINK_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "inspect_render_link",
        "description": (
            "Open a rendered nteract Page or saved view in a local headless Chromium browser, "
            "wait for it to settle, read its structured JSON render report (widget status, errors, "
            "dimensions), and optionally attach a PNG screenshot so you can visually verify charts "
            "and layout before placing. Prefer passing `page_id` (and optional `view_id`) so the "
            "harness mints the one-time render link directly without transcribing a long JWT URL; "
            "`url` is also accepted."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "page_id": {
                    "type": "string",
                    "description": (
                        "Page ID to render and inspect. Prefer passing `page_id` (and optional "
                        "`view_id`) so the harness mints the one-time render link directly without "
                        "transcribing a long JWT URL."
                    ),
                },
                "view_id": {
                    "type": "string",
                    "description": (
                        "Optional saved view ID on `page_id` to inspect a single view instead of "
                        "the full page."
                    ),
                },
                "url": {
                    "type": "string",
                    "description": (
                        "Optional single-use render URL returned by Pages MCP (`set_view` "
                        "preview_url or `read_page(render='link')`). Prefer `page_id` (+ optional "
                        "`view_id`) over copying a long URL."
                    ),
                },
                "screenshot": {
                    "type": "boolean",
                    "description": "Attach a PNG screenshot for visual inspection (default true).",
                },
                "theme": {
                    "type": "string",
                    "enum": ["light", "dark"],
                    "description": "Optional theme override (light or dark).",
                },
            },
        },
    },
}


def playwright_available() -> bool:
    """Return True if `playwright.sync_api` is importable."""
    try:
        import playwright.sync_api  # noqa: F401
    except Exception:
        return False
    return True


def _revision_sort_key(path: Path) -> tuple[int, str]:
    matches = _REV_RE.findall(str(path))
    rev = max((int(m) for m in matches), default=-1)
    return (rev, str(path))


def find_chromium_executable() -> str | None:
    """Auto-detect a local headless Chromium executable for Playwright."""
    env_browser = (os.environ.get("PAGES_RENDER_BROWSER") or "").strip()
    if env_browser:
        return os.path.expanduser(env_browser)

    home = Path.home()
    cache_dirs = (
        home / "Library" / "Caches" / "ms-playwright",
        home / ".cache" / "ms-playwright",
    )
    for pattern in _CACHE_PATTERNS:
        hits: list[Path] = []
        for cache_dir in cache_dirs:
            if not cache_dir.is_dir():
                continue
            hits.extend(p for p in cache_dir.glob(pattern) if p.is_file())
        if hits:
            hits.sort(key=_revision_sort_key, reverse=True)
            return str(hits[0])

    for sys_bin in _SYSTEM_CHROME_FALLBACKS:
        if sys_bin.is_file():
            return str(sys_bin)
    return None


_find_chromium_executable = find_chromium_executable


def _parse_report(report: dict[str, Any] | str | None) -> tuple[dict[str, Any], str | None]:
    if report is None:
        return {}, None
    if isinstance(report, dict):
        return report, None
    if isinstance(report, str):
        raw = report.strip()
        if not raw:
            return {}, None
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            return {}, f"invalid_render_report: {exc}"
        if isinstance(parsed, dict):
            return parsed, None
        return {}, f"invalid_render_report: expected JSON object, got {type(parsed).__name__}"
    return {}, f"invalid_render_report: unsupported type {type(report).__name__}"


def _format_report_error(err: Any) -> str:
    if isinstance(err, dict):
        code = str(err.get("code") or "").strip()
        msg = str(err.get("message") or "").strip()
        if code and msg:
            return f"{code}: {msg}"
        if code:
            return code
        if msg:
            return msg
    return str(err)


def _is_blank_frame(frame: dict[str, Any]) -> bool:
    svgs = int(frame.get("svgs") or 0)
    canvases = int(frame.get("canvases") or 0)
    tables = int(frame.get("tables") or 0)
    h = float(frame.get("h") or 0)
    text = str(frame.get("text") or "")
    return svgs == 0 and canvases == 0 and tables == 0 and h <= 10 and not text.strip()


def _collapsed_bar_layer_errors(frame: dict[str, Any]) -> list[str]:
    errs: list[str] = []
    raw_layers = frame.get("collapsed_bar_layers")
    if isinstance(raw_layers, list):
        for layer in raw_layers:
            if not isinstance(layer, dict):
                continue
            bar_count = int(layer.get("bar_count") or 0)
            collapsed_bars = int(layer.get("collapsed_bars") or 0)
            if bar_count >= 2 and collapsed_bars == bar_count:
                errs.append(
                    f"collapsed_bar_layer: all {bar_count} bar/rect marks "
                    "rendered with zero width or height"
                )
        return errs

    bar_count = int(frame.get("bar_count") or 0)
    collapsed_bars = int(frame.get("collapsed_bars") or 0)
    if bar_count >= 2 and collapsed_bars == bar_count:
        errs.append(
            f"collapsed_bar_layer: all {bar_count} bar/rect marks "
            "rendered with zero width or height"
        )
    return errs


def analyze_axis_geometry(frames: list[dict[str, Any]]) -> dict[str, Any]:
    """Reconstruct screen-space vertical/horizontal axis tick orientation and bar ratios
    from frame geometry.
    """
    ticks: list[dict[str, Any]] = []
    bars: list[dict[str, Any]] = []
    for f in frames:
        if not isinstance(f, dict):
            continue
        for t in f.get("svg_numeric_ticks") or []:
            if isinstance(t, dict) and isinstance(t.get("value"), (int, float)):
                ticks.append(t)
        for b in f.get("svg_bars") or []:
            if (
                isinstance(b, dict)
                and isinstance(b.get("h"), (int, float))
                and isinstance(b.get("w"), (int, float))
            ):
                bars.append(b)

    def _best_axis_cluster(coord_key: str, span_key: str, tol: float) -> list[dict[str, Any]]:
        best: list[dict[str, Any]] = []
        for anchor in ticks:
            ax = float(anchor[coord_key])
            cluster = [t for t in ticks if abs(float(t[coord_key]) - ax) <= tol]
            # Deduplicate near-identical span coordinates
            cluster.sort(key=lambda t: float(t[span_key]))
            distinct_vals = {float(t["value"]) for t in cluster}
            if len(distinct_vals) >= 2 and len(cluster) > len(best):
                best = cluster
        return best

    y_cluster = _best_axis_cluster("x", "y", 28.0)
    x_cluster = _best_axis_cluster("y", "x", 18.0)

    y_vals = [float(t["value"]) for t in y_cluster]
    y_inverted = bool(
        len(y_vals) >= 2
        and y_vals[0] < y_vals[-1]
        and all(y_vals[i] <= y_vals[i + 1] for i in range(len(y_vals) - 1))
    )
    x_vals = [float(t["value"]) for t in x_cluster]
    x_inverted = bool(
        len(x_vals) >= 2
        and x_vals[0] > x_vals[-1]
        and all(x_vals[i] >= x_vals[i + 1] for i in range(len(x_vals) - 1))
    )

    # Filter out tiny legend swatches (<= 14x14 square) when computing data bar ratios.
    data_bars = [
        b
        for b in bars
        if not (
            float(b["w"]) <= 15.0
            and float(b["h"]) <= 15.0
            and abs(float(b["w"]) - float(b["h"])) <= 3.0
        )
    ]
    heights = sorted(float(b["h"]) for b in data_bars if float(b["h"]) > 1.0)
    widths = sorted(float(b["w"]) for b in data_bars if float(b["w"]) > 1.0)
    bar_height_ratio = (
        round(heights[-1] / heights[0], 4) if len(heights) >= 2 and heights[0] > 0 else None
    )
    bar_width_ratio = (
        round(widths[-1] / widths[0], 4) if len(widths) >= 2 and widths[0] > 0 else None
    )

    return {
        "y_axis_ticks": [
            {"value": float(t["value"]), "y": float(t["y"]), "text": str(t.get("text", ""))}
            for t in y_cluster
        ],
        "y_axis_min_tick": min(y_vals) if y_vals else None,
        "y_axis_max_tick": max(y_vals) if y_vals else None,
        "y_axis_inverted": y_inverted,
        "x_axis_ticks": [
            {"value": float(t["value"]), "x": float(t["x"]), "text": str(t.get("text", ""))}
            for t in x_cluster
        ],
        "x_axis_min_tick": min(x_vals) if x_vals else None,
        "x_axis_max_tick": max(x_vals) if x_vals else None,
        "x_axis_inverted": x_inverted,
        "data_bar_count": len(data_bars),
        "bar_height_ratio": bar_height_ratio,
        "bar_width_ratio": bar_width_ratio,
    }


def evaluate_render_probe(
    render_state: str | None,
    report: dict[str, Any] | str | None,
    frames: list[dict[str, Any]] | None,
    page_errors: list[str] | tuple[str, ...] | None,
    console_errors: list[str] | tuple[str, ...] | None,
    view_type: str | None = None,
) -> dict[str, Any]:
    """Evaluate raw browser render-probe telemetry into a structured pass/fail verdict."""
    del view_type  # Reserved for view-type-specific checks.
    parsed_report, parse_error = _parse_report(report)
    frame_list = [dict(f) for f in (frames or []) if isinstance(f, dict)]
    page_err_list = [str(pe) for pe in (page_errors or [])]
    console_err_list = [str(ce) for ce in (console_errors or [])]

    raw_widgets = parsed_report.get("widgets")
    widgets = list(raw_widgets) if isinstance(raw_widgets, list) else []

    errors: list[str] = []
    if render_state != "settled":
        errors.append(f"render_state={render_state!r}")

    if parse_error:
        errors.append(parse_error)

    report_err = parsed_report.get("error")
    if report_err:
        errors.append(_format_report_error(report_err))

    for widget in widgets:
        if not isinstance(widget, dict):
            continue
        if widget.get("state") != "drawn":
            wid = widget.get("id")
            wstate = widget.get("state")
            wmsg = widget.get("message") or "unknown error"
            errors.append(f"widget {wid} {wstate}: {wmsg}")

    for pe in page_err_list:
        errors.append(f"pageerror: {pe}")

    if frame_list and all(_is_blank_frame(f) for f in frame_list):
        errors.append("blank_view: iframe rendered 0 svgs/canvases and <=10px height")

    for frame in frame_list:
        errors.extend(_collapsed_bar_layer_errors(frame))

    if not widgets and not errors:
        errors.append("no_widgets_reported")

    return {
        "ok": len(errors) == 0,
        "render_state": render_state,
        "errors": errors,
        "widgets": widgets,
        "frames": frame_list,
        "page_errors": page_err_list,
        "console_errors": console_err_list,
        "interactive_controls": sum(int(f.get("interactive_controls") or 0) for f in frame_list),
        "svg_primitives": sum(int(f.get("svg_primitives") or 0) for f in frame_list),
        "nonempty_svgs": sum(int(f.get("nonempty_svgs") or 0) for f in frame_list),
        "axis_geometry": analyze_axis_geometry(frame_list),
    }


def _launch_chromium(
    pw: Any,
    *,
    headless: bool = True,
    executable_path: str | None = None,
) -> Any:
    exe = executable_path or find_chromium_executable()
    if exe:
        try:
            return pw.chromium.launch(headless=headless, executable_path=exe)
        except Exception:
            if executable_path:
                raise
    return pw.chromium.launch(headless=headless)


def _inspect_child_frames(page: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for frame in page.frames:
        if frame == page.main_frame or frame.is_detached():
            continue
        try:
            info = frame.evaluate(_INSPECT_FRAME_JS)
            if isinstance(info, dict):
                out.append(info)
        except Exception:
            continue
    return out


_JS_FIND_CLICK_TARGET = """(spec) => {
    const target = String(spec.text || '').trim().toLowerCase();
    const sel = spec.selector || 'button, [role="tab"], [role="radio"], [role="option"], label, a';
    const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
        const st = window.getComputedStyle(el);
        return st && st.display !== 'none' && st.visibility !== 'hidden';
    });
    if (spec.selector && !target) {
        const idx = Number.isInteger(spec.index) ? spec.index : 0;
        return idx >= 0 && idx < els.length ? els[idx] : null;
    }
    const labelOf = (el) =>
        (el.innerText || el.textContent || el.getAttribute('aria-label') || '')
            .trim()
            .toLowerCase();
    let hit = els.find((el) => labelOf(el) === target);
    if (!hit) hit = els.find((el) => labelOf(el).includes(target));
    return hit || null;
}"""


def _click_in_frame(frame: Any, spec: dict[str, Any]) -> bool:
    handle = frame.evaluate_handle(_JS_FIND_CLICK_TARGET, spec)
    try:
        el = handle.as_element()
        if el is None:
            return False
        el.click(timeout=3000)
        return True
    finally:
        with contextlib.suppress(Exception):
            handle.dispose()


_JS_SELECT_OPTION = """(spec) => {
    const target = String(spec.value ?? spec.label ?? '').trim().toLowerCase();
    const selects = Array.from(
        document.querySelectorAll(spec.selector || 'select')
    ).filter((el) => {
        const st = window.getComputedStyle(el);
        return st && st.display !== 'none' && st.visibility !== 'hidden';
    });
    for (const sel of selects) {
        const opts = Array.from(sel.options || []);
        let hit = opts.find(
            (o) =>
                String(o.value || '').trim().toLowerCase() === target
                || String(o.textContent || '').trim().toLowerCase() === target
        );
        if (!hit) {
            hit = opts.find((o) =>
                String(o.textContent || '').trim().toLowerCase().includes(target)
            );
        }
        if (hit) {
            sel.value = hit.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }
    }
    return false;
}"""

_JS_FILL_INPUT = """(spec) => {
    const sel = spec.selector || 'input:not([type="hidden"]), textarea';
    const els = Array.from(document.querySelectorAll(sel)).filter((el) => {
        const st = window.getComputedStyle(el);
        return st && st.display !== 'none' && st.visibility !== 'hidden';
    });
    if (!els.length) return false;
    const el = els[0];
    const proto =
        el.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, String(spec.value ?? ''));
    else el.value = String(spec.value ?? '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
}"""


def _run_frame_action(page: Any, action: dict[str, Any]) -> tuple[bool, str | None]:
    """Execute one declarative UI interaction inside child view iframes."""
    kind = str(action.get("action") or "click").strip().lower()
    child_frames = [f for f in page.frames if f != page.main_frame and not f.is_detached()]
    try:
        if kind == "click":
            for frame in child_frames:
                if _click_in_frame(frame, action):
                    return True, None
            return False, f"click target not found: {action}"
        if kind == "select":
            for frame in child_frames:
                if frame.evaluate(_JS_SELECT_OPTION, action):
                    return True, None
            # Fall back to Radix/shadcn combobox -> option (checking every visible combobox),
            # or toggle/tab/button pointer click.
            target_text = str(action.get("label") or action.get("value") or "").strip()
            for frame in child_frames:
                combo_count = int(
                    frame.evaluate(
                        """() => Array.from(
                            document.querySelectorAll('[role="combobox"]')
                        ).filter((el) => {
                            const st = window.getComputedStyle(el);
                            return st && st.display !== 'none' && st.visibility !== 'hidden';
                        }).length"""
                    )
                    or 0
                )
                for combo_idx in range(combo_count):
                    if not _click_in_frame(
                        frame, {"selector": '[role="combobox"]', "index": combo_idx}
                    ):
                        continue
                    page.wait_for_timeout(120)
                    if _click_in_frame(frame, {"text": target_text, "selector": '[role="option"]'}):
                        return True, None
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(80)
            for frame in child_frames:
                if _click_in_frame(frame, {"text": target_text}):
                    return True, None
            return False, f"select target not found: {action}"
        if kind == "fill":
            for frame in child_frames:
                if frame.evaluate(_JS_FILL_INPUT, action):
                    return True, None
            return False, f"fill target not found: {action}"
        return False, f"unsupported action kind: {kind}"
    except Exception as exc:
        return False, f"action_error: {exc}"


def _probe_browser_url(
    browser: Any,
    url: str,
    *,
    timeout_ms: int = 16000,
    viewport: tuple[int, int] = (960, 720),
    device_scale_factor: float = 1.5,
    screenshot_path: Path | None = None,
    capture_png: bool = False,
    view_type: str | None = None,
    actions: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], bytes | None]:
    t0 = time.monotonic()
    page_errors: list[str] = []
    console_errors: list[str] = []
    render_state: str | None = None
    raw_report: str | None = None
    frames: list[dict[str, Any]] = []
    saved_screenshot: str | None = None
    png_bytes: bytes | None = None

    context = browser.new_context(
        viewport={"width": int(viewport[0]), "height": int(viewport[1])},
        device_scale_factor=device_scale_factor,
    )
    try:
        page = context.new_page()
        page.on("pageerror", lambda exc: page_errors.append(str(exc)))
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
        )

        try:
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        except Exception as exc:
            page_errors.append(f"navigation_error: {exc}")
            result = evaluate_render_probe(
                "navigation_error",
                None,
                [],
                page_errors,
                console_errors,
                view_type=view_type,
            )
            result["report"] = None
            result["elapsed_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
            result["screenshot_path"] = None
            return result, None

        try:
            page.wait_for_function(_WAIT_RENDER_STATE_JS, timeout=timeout_ms)
        except Exception as wait_exc:
            console_errors.append(f"wait_timeout: {wait_exc}")

        try:
            state_val = page.evaluate(_READ_RENDER_STATE_JS)
            render_state = str(state_val) if state_val is not None else None
        except Exception as exc:
            page_errors.append(f"read_state_error: {exc}")

        try:
            rep_val = page.evaluate(_READ_RENDER_REPORT_JS)
            raw_report = str(rep_val) if isinstance(rep_val, str) else None
        except Exception as exc:
            page_errors.append(f"read_report_error: {exc}")

        parsed_report, parse_error = _parse_report(raw_report)
        report_obj = parsed_report if (raw_report is not None and parse_error is None) else None

        # Resize viewport to document height before inspecting/screenshotting so lower frames paint.
        raw_doc = parsed_report.get("document")
        doc_info: dict[str, Any] = raw_doc if isinstance(raw_doc, dict) else {}
        doc_h = doc_info.get("height") or parsed_report.get("height")
        if isinstance(doc_h, (int, float)) and doc_h > viewport[1]:
            clamped_h = min(int(doc_h) + 40, 4000)
            try:
                page.set_viewport_size({"width": int(viewport[0]), "height": clamped_h})
                page.wait_for_timeout(100)
            except Exception:
                pass

        frames = _inspect_child_frames(page)

        action_steps: list[dict[str, Any]] | None = None
        if actions is not None:
            action_steps = [
                {
                    "step": 0,
                    "action": {"action": "initial"},
                    "matched": True,
                    "error": None,
                    "text": "\n".join(
                        str(f.get("full_text") or f.get("text") or "") for f in frames
                    ),
                    "interactive_controls": sum(
                        int(f.get("interactive_controls") or 0) for f in frames
                    ),
                    "svg_primitives": sum(int(f.get("svg_primitives") or 0) for f in frames),
                    "axis_geometry": analyze_axis_geometry(frames),
                    "frames": frames,
                    "page_errors": list(page_errors),
                    "console_errors": list(console_errors),
                }
            ]
            for idx, act in enumerate(actions, start=1):
                matched, act_err = _run_frame_action(page, act)
                page.wait_for_timeout(180)
                step_frames = _inspect_child_frames(page)
                action_steps.append(
                    {
                        "step": idx,
                        "action": dict(act),
                        "matched": matched,
                        "error": act_err,
                        "text": "\n".join(
                            str(f.get("full_text") or f.get("text") or "") for f in step_frames
                        ),
                        "interactive_controls": sum(
                            int(f.get("interactive_controls") or 0) for f in step_frames
                        ),
                        "svg_primitives": sum(
                            int(f.get("svg_primitives") or 0) for f in step_frames
                        ),
                        "axis_geometry": analyze_axis_geometry(step_frames),
                        "frames": step_frames,
                        "page_errors": list(page_errors),
                        "console_errors": list(console_errors),
                    }
                )

        if screenshot_path is not None:
            shot = Path(screenshot_path)
            shot.parent.mkdir(parents=True, exist_ok=True)
            raw_png = page.screenshot(path=str(shot), full_page=True, type="png")
            saved_screenshot = str(shot)
            if capture_png and isinstance(raw_png, bytes):
                png_bytes = raw_png
        elif capture_png:
            raw_png = page.screenshot(full_page=True, type="png")
            if isinstance(raw_png, bytes):
                png_bytes = raw_png
    finally:
        with contextlib.suppress(Exception):
            context.close()

    result = evaluate_render_probe(
        render_state,
        raw_report,
        frames,
        page_errors,
        console_errors,
        view_type=view_type,
    )
    result["report"] = report_obj
    result["elapsed_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
    result["screenshot_path"] = saved_screenshot
    if action_steps is not None:
        result["action_steps"] = action_steps
    return result, png_bytes


@dataclass(frozen=True)
class _VerifyJob:
    url: str
    timeout_ms: int
    viewport: tuple[int, int]
    screenshot_path: Path | None
    capture_png: bool
    view_type: str | None
    future: concurrent.futures.Future[tuple[dict[str, Any], bytes | None]]
    actions: list[dict[str, Any]] | None = None


def _close_weak_verifier(ref: weakref.ReferenceType[Any]) -> None:
    inst = ref()
    if inst is not None:
        with contextlib.suppress(Exception):
            inst.close()


class HeadlessRenderVerifier:
    """Thread-safe pooled headless Chromium verifier backed by one dedicated Playwright thread."""

    def __init__(
        self,
        *,
        executable_path: str | None = None,
        headless: bool = True,
        device_scale_factor: float = 1.5,
    ) -> None:
        self._explicit_executable = executable_path
        self._headless = headless
        self._device_scale_factor = device_scale_factor
        self._lock = threading.Lock()
        self._queue: queue.Queue[_VerifyJob | None] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._ready = threading.Event()
        self._startup_error: BaseException | None = None
        self._closed = False
        self._atexit_cb = self._make_atexit_callback()
        atexit.register(self._atexit_cb)

    def _make_atexit_callback(self) -> Any:
        ref = weakref.ref(self)

        def _cleanup() -> None:
            _close_weak_verifier(ref)

        return _cleanup

    def __enter__(self) -> HeadlessRenderVerifier:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def _ensure_started(self) -> None:
        with self._lock:
            if self._closed:
                raise RuntimeError("HeadlessRenderVerifier is closed")
            if self._thread is None:
                self._ready.clear()
                self._startup_error = None
                self._thread = threading.Thread(
                    target=self._worker_main,
                    name="pages-render-verifier",
                    daemon=True,
                )
                self._thread.start()
        self._ready.wait()
        if self._startup_error is not None:
            raise RuntimeError(
                f"Failed to start headless Chromium verifier: {self._startup_error}"
            ) from self._startup_error

    def _launch_browser(self, pw: Any) -> Any:
        return _launch_chromium(
            pw,
            headless=self._headless,
            executable_path=self._explicit_executable,
        )

    def _worker_main(self) -> None:
        pw = None
        browser = None
        try:
            from playwright.sync_api import sync_playwright

            pw = sync_playwright().start()
            browser = self._launch_browser(pw)
        except BaseException as exc:
            self._startup_error = exc
            self._ready.set()
            if browser is not None:
                with contextlib.suppress(Exception):
                    browser.close()
            if pw is not None:
                with contextlib.suppress(Exception):
                    pw.stop()
            return

        self._ready.set()
        try:
            while True:
                job = self._queue.get()
                if job is None:
                    break
                try:
                    if browser is None or not browser.is_connected():
                        browser = self._launch_browser(pw)
                    result = _probe_browser_url(
                        browser,
                        job.url,
                        timeout_ms=job.timeout_ms,
                        viewport=job.viewport,
                        device_scale_factor=self._device_scale_factor,
                        screenshot_path=job.screenshot_path,
                        capture_png=job.capture_png,
                        view_type=job.view_type,
                        actions=job.actions,
                    )
                    if not job.future.done():
                        job.future.set_result(result)
                except BaseException as exc:
                    if not job.future.done():
                        job.future.set_exception(exc)
        finally:
            if browser is not None:
                with contextlib.suppress(Exception):
                    browser.close()
            if pw is not None:
                with contextlib.suppress(Exception):
                    pw.stop()

    def _submit_job(
        self,
        url: str,
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        screenshot_path: Path | str | None = None,
        capture_png: bool = False,
        view_type: str | None = None,
        actions: list[dict[str, Any]] | None = None,
    ) -> tuple[dict[str, Any], bytes | None]:
        self._ensure_started()
        fut: concurrent.futures.Future[tuple[dict[str, Any], bytes | None]] = (
            concurrent.futures.Future()
        )
        shot = Path(screenshot_path) if screenshot_path is not None else None
        self._queue.put(
            _VerifyJob(
                url=url,
                timeout_ms=int(timeout_ms),
                viewport=(int(viewport[0]), int(viewport[1])),
                screenshot_path=shot,
                capture_png=bool(capture_png),
                view_type=view_type,
                future=fut,
                actions=list(actions) if actions is not None else None,
            )
        )
        return fut.result()

    def inspect_url(
        self,
        url: str,
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        screenshot_path: Path | str | None = None,
        capture_png: bool = False,
        view_type: str | None = None,
    ) -> tuple[dict[str, Any], bytes | None]:
        """Verify a single-use Pages render URL and optionally return raw PNG bytes."""
        return self._submit_job(
            url,
            timeout_ms=timeout_ms,
            viewport=viewport,
            screenshot_path=screenshot_path,
            capture_png=capture_png,
            view_type=view_type,
        )

    def verify_url(
        self,
        url: str,
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        screenshot_path: Path | str | None = None,
        view_type: str | None = None,
    ) -> dict[str, Any]:
        """Verify a single-use Pages render URL in a fresh context on the pooled Chromium
        browser.
        """
        result, _ = self._submit_job(
            url,
            timeout_ms=timeout_ms,
            viewport=viewport,
            screenshot_path=screenshot_path,
            capture_png=False,
            view_type=view_type,
        )
        return result

    def exercise_url(
        self,
        url: str,
        actions: list[dict[str, Any]],
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        view_type: str | None = None,
    ) -> dict[str, Any]:
        """Render a URL, run declarative UI actions inside child frames, and return per-step
        DOM/SVG probes.
        """
        result, _ = self._submit_job(
            url,
            timeout_ms=timeout_ms,
            viewport=viewport,
            screenshot_path=None,
            capture_png=False,
            view_type=view_type,
            actions=actions,
        )
        return result

    def exercise_page_view(
        self,
        mcp: Any,
        page_id: str,
        view_id: str,
        actions: list[dict[str, Any]],
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        view_type: str | None = None,
    ) -> dict[str, Any]:
        """Mint a render link for one saved view and exercise interactive controls inside
        Chromium.
        """
        link_res, link_err, *_ = mcp.call(
            "read_page",
            {"page_id": page_id, "view_id": view_id, "render": "link"},
        )
        url = link_res.get("url") if isinstance(link_res, dict) else None
        if link_err or not isinstance(url, str) or not url:
            return {
                "ok": False,
                "render_state": "link_error",
                "errors": [f"render_link failed: {link_res}"],
                "action_steps": [],
            }
        return self.exercise_url(
            url, actions, timeout_ms=timeout_ms, viewport=viewport, view_type=view_type
        )

    def verify_page_views(
        self,
        mcp: Any,
        page_id: str,
        view_ids: list[str] | None = None,
        *,
        screenshot_dir: Path | str | None = None,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
    ) -> dict[str, Any]:
        """Verify all (or selected) saved views on a Page via `read_page(render="link")`."""
        view_types: dict[str, str | None] = {}
        if view_ids is None:
            res, is_err, *_ = mcp.call("read_page", {"page_id": page_id, "views": True})
            if is_err or not isinstance(res, dict):
                return {
                    "ok": False,
                    "checked": 0,
                    "views": {},
                    "errors": [f"read_page(views=True) failed: {res}"],
                }
            target_ids: list[str] = []
            for item in res.get("views") or []:
                if isinstance(item, dict) and item.get("view_id"):
                    vid = str(item["view_id"])
                    target_ids.append(vid)
                    vtype = item.get("view_type")
                    view_types[vid] = str(vtype) if vtype else None
                elif isinstance(item, str) and item:
                    target_ids.append(item)
        else:
            target_ids = [str(v) for v in view_ids]

        if not target_ids:
            return {"ok": None, "checked": 0, "views": {}, "errors": []}

        shot_dir = Path(screenshot_dir) if screenshot_dir is not None else None
        per_view: dict[str, dict[str, Any]] = {}
        flat_errors: list[str] = []

        for vid in target_ids:
            link_res, link_err, *_ = mcp.call(
                "read_page",
                {"page_id": page_id, "view_id": vid, "render": "link"},
            )
            url = link_res.get("url") if isinstance(link_res, dict) else None
            if link_err or not isinstance(url, str) or not url:
                err_msg = f"render_link failed: {link_res}"
                per_view[vid] = {
                    "ok": False,
                    "render_state": "link_error",
                    "errors": [err_msg],
                    "widgets": [],
                    "frames": [],
                    "page_errors": [],
                    "console_errors": [],
                    "report": None,
                    "elapsed_ms": 0.0,
                    "screenshot_path": None,
                }
                flat_errors.append(f"{vid}: {err_msg}")
                continue

            shot_path: Path | None = None
            if shot_dir is not None:
                safe_vid = _SAFE_NAME_RE.sub("_", vid).strip("_") or "view"
                shot_path = shot_dir / f"{safe_vid}.png"

            probe = self.verify_url(
                url,
                timeout_ms=timeout_ms,
                viewport=viewport,
                screenshot_path=shot_path,
                view_type=view_types.get(vid),
            )
            per_view[vid] = probe
            if not probe["ok"]:
                for err in probe["errors"]:
                    flat_errors.append(f"{vid}: {err}")

        all_ok = all(bool(v.get("ok")) for v in per_view.values())
        return {
            "ok": all_ok,
            "checked": len(per_view),
            "views": per_view,
            "errors": flat_errors,
        }

    def close(self) -> None:
        """Stop the pooled Chromium worker thread cleanly."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            thread = self._thread
        with contextlib.suppress(Exception):
            atexit.unregister(self._atexit_cb)
        if thread is not None:
            self._ready.wait(timeout=10.0)
            self._queue.put(None)
            thread.join(timeout=15.0)
            # Drain any unserviced futures if close raced with a submission.
            while True:
                try:
                    leftover = self._queue.get_nowait()
                except queue.Empty:
                    break
                if leftover is not None and not leftover.future.done():
                    leftover.future.set_exception(RuntimeError("HeadlessRenderVerifier closed"))


def _error_payload(error: str) -> dict[str, Any]:
    return {
        "ok": False,
        "error": error,
        "errors": [error],
        "render_state": None,
        "report": None,
        "frames": [],
        "page_errors": [],
        "console_errors": [],
        "screenshot_attached": False,
    }


def inspect_render_link(
    url: str,
    *,
    allowed_origin: str | None = None,
    screenshot: bool = True,
    theme: str | None = None,
    timeout_ms: int = 25_000,
    viewport: tuple[int, int] = (1100, 800),
    verifier: HeadlessRenderVerifier | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Visit `url` in headless Chromium, evaluate render probe telemetry, and optionally
    capture PNG.
    """
    parsed = urlparse(url)
    origin = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
    if allowed_origin and origin.lower().rstrip("/") != allowed_origin.lower().rstrip("/"):
        return _error_payload(
            f"URL origin {origin!r} does not match allowed origin {allowed_origin!r}"
        ), []

    target_url = url
    if theme in ("light", "dark"):
        qs = dict(parse_qsl(parsed.query, keep_blank_values=True))
        if "theme" not in qs:
            qs["theme"] = theme
            target_url = urlunparse(parsed._replace(query=urlencode(qs)))

    png_bytes: bytes | None = None
    if verifier is not None:
        if screenshot and hasattr(verifier, "inspect_url"):
            probe, png_bytes = verifier.inspect_url(
                target_url,
                timeout_ms=timeout_ms,
                viewport=viewport,
                capture_png=True,
            )
        else:
            probe = verifier.verify_url(
                target_url,
                timeout_ms=timeout_ms,
                viewport=viewport,
            )
    else:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError as exc:
            return _error_payload(f"playwright is not installed: {exc}"), []

        with sync_playwright() as p:
            browser = _launch_chromium(p, headless=True)
            try:
                probe, png_bytes = _probe_browser_url(
                    browser,
                    target_url,
                    timeout_ms=timeout_ms,
                    viewport=viewport,
                    capture_png=screenshot,
                )
            finally:
                browser.close()

    images: list[dict[str, Any]] = []
    if screenshot and png_bytes:
        b64 = base64.b64encode(png_bytes).decode("ascii")
        images.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:image/png;base64,{b64}"},
            }
        )

    payload: dict[str, Any] = {
        "ok": bool(probe.get("ok")),
        "render_state": probe.get("render_state"),
        "report": probe.get("report"),
        "errors": list(probe.get("errors") or []),
        "frames": list(probe.get("frames") or []),
        "page_errors": list(probe.get("page_errors") or [])[:10],
        "console_errors": list(probe.get("console_errors") or [])[:10],
        "screenshot_attached": bool(images),
    }
    if "elapsed_ms" in probe:
        payload["elapsed_ms"] = probe["elapsed_ms"]
    return payload, images
