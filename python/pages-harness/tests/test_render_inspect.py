"""Unit tests for headless render inspection, probe evaluation, and tool-loop dispatch."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any, cast

import pytest

import pages_harness
from pages_harness import (
    INSPECT_RENDER_LINK_TOOL_SCHEMA,
    HeadlessRenderVerifier,
    PagesToolDispatcher,
    build_pageling_tools,
    evaluate_render_probe,
    find_chromium_executable,
    inspect_render_link,
    playwright_available,
)
from pages_harness import render_inspect as ri


def test_public_exports() -> None:
    for sym in (
        "HeadlessRenderVerifier",
        "INSPECT_RENDER_LINK_TOOL_SCHEMA",
        "evaluate_render_probe",
        "find_chromium_executable",
        "inspect_render_link",
        "playwright_available",
    ):
        assert hasattr(pages_harness, sym)
        assert sym in pages_harness.__all__
    assert isinstance(playwright_available(), bool)


def test_find_chromium_executable_env_cache_and_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PAGES_RENDER_BROWSER", "/custom/bin/chromium-test")
    assert find_chromium_executable() == "/custom/bin/chromium-test"

    monkeypatch.delenv("PAGES_RENDER_BROWSER", raising=False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(ri, "_SYSTEM_CHROME_FALLBACKS", (tmp_path / "missing-chrome",))

    assert find_chromium_executable() is None

    cache = tmp_path / "Library" / "Caches" / "ms-playwright"
    old_shell = (
        cache
        / "chromium_headless_shell-999"
        / "chrome-headless-shell-mac-arm64"
        / "chrome-headless-shell"
    )
    new_shell = (
        cache
        / "chromium_headless_shell-1255"
        / "chrome-headless-shell-mac-arm64"
        / "chrome-headless-shell"
    )
    full_chrome = (
        cache
        / "chromium-1300"
        / "chrome-mac-arm64"
        / "Google Chrome for Testing.app"
        / "Contents"
        / "MacOS"
        / "Google Chrome for Testing"
    )
    for p in (old_shell, new_shell, full_chrome):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("#!/bin/sh\n", encoding="utf-8")

    # Numeric revision sort must rank 1255 above 999.
    assert find_chromium_executable() == str(new_shell)

    old_shell.unlink()
    new_shell.unlink()
    assert find_chromium_executable() == str(full_chrome)

    full_chrome.unlink()
    linux_bin = tmp_path / ".cache" / "ms-playwright" / "chromium-1255" / "chrome-linux" / "chrome"
    linux_bin.parent.mkdir(parents=True, exist_ok=True)
    linux_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    assert find_chromium_executable() == str(linux_bin)

    linux_bin.unlink()
    sys_chrome = tmp_path / "system-chrome"
    sys_chrome.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(ri, "_SYSTEM_CHROME_FALLBACKS", (sys_chrome,))
    assert find_chromium_executable() == str(sys_chrome)


def test_evaluate_render_probe_m17_pageerror_and_blank_iframe() -> None:
    report = {
        "version": 1,
        "state": "settled",
        "view_id": "mix-explorer",
        "error": None,
        "widgets": [
            {"kind": "view", "id": "mix-explorer", "state": "drawn", "message": "", "height": 1}
        ],
    }
    frames = [{"svgs": 0, "canvases": 0, "tables": 0, "text": "", "h": 1}]
    page_errors = ["Error: unknown offset: none"]
    console_errors = ["Error: unknown offset: none"]

    res = evaluate_render_probe(
        "settled",
        report,
        frames,
        page_errors,
        console_errors,
        view_type="module",
    )
    assert res["ok"] is False
    assert res["render_state"] == "settled"
    assert any("unknown offset: none" in e for e in res["errors"])
    assert any("blank_view" in e for e in res["errors"])
    assert res["page_errors"] == page_errors
    assert res["console_errors"] == console_errors


def test_evaluate_render_probe_d05_widget_failed() -> None:
    report_json = json.dumps(
        {
            "version": 1,
            "state": "settled",
            "view_id": "alameda-scatter",
            "error": None,
            "widgets": [
                {
                    "kind": "view",
                    "id": "alameda-scatter",
                    "state": "failed",
                    "message": "CSV parse error on line 231: expected 6 fields, found 5",
                    "height": 48,
                }
            ],
        }
    )
    res = evaluate_render_probe(
        "settled",
        report_json,
        [{"svgs": 0, "canvases": 0, "tables": 0, "text": "CSV parse error on line 231", "h": 48}],
        [],
        [],
        view_type="vega-lite",
    )
    assert res["ok"] is False
    assert any("alameda-scatter" in e and "failed" in e and "231" in e for e in res["errors"])


def test_evaluate_render_probe_m15_clean_svg_and_edge_cases() -> None:
    report = {
        "version": 1,
        "state": "settled",
        "view_id": "eifd-trajectory",
        "error": None,
        "widgets": [
            {
                "kind": "view",
                "id": "eifd-trajectory",
                "state": "drawn",
                "message": "",
                "height": 280,
            }
        ],
        "document": {"width": 960, "height": 320},
    }
    frames = [
        {
            "svgs": 2,
            "canvases": 0,
            "tables": 0,
            "text": "Assessed value ($B) Buildout Baseline",
            "h": 272,
        }
    ]
    res = evaluate_render_probe("settled", report, frames, [], [], view_type="vega-lite")
    assert res["ok"] is True
    assert res["errors"] == []
    assert len(res["widgets"]) == 1
    assert res["frames"] == frames

    # HTML/table-only module view is not misclassified as blank.
    html_report = {
        "version": 1,
        "state": "settled",
        "error": None,
        "widgets": [
            {"kind": "view", "id": "kpi-cards", "state": "drawn", "message": "", "height": 140}
        ],
    }
    html_frames = [{"svgs": 0, "canvases": 0, "tables": 1, "text": "Total 3,406 units", "h": 136}]
    html_res = evaluate_render_probe(
        "settled", html_report, html_frames, [], [], view_type="module"
    )
    assert html_res["ok"] is True

    # Empty widgets on a settled page fails explicitly.
    empty_res = evaluate_render_probe(
        "settled", {"version": 1, "state": "settled", "widgets": []}, [], [], []
    )
    assert empty_res["ok"] is False
    assert empty_res["errors"] == ["no_widgets_reported"]

    # Failed state + report error surfaces both without spurious no_widgets_reported.
    failed_res = evaluate_render_probe(
        "failed",
        {
            "version": 1,
            "state": "failed",
            "error": {
                "code": "render_link_used",
                "message": "This render link was already opened.",
            },
            "widgets": [],
        },
        [],
        [],
        [],
    )
    assert failed_res["ok"] is False
    assert "render_state='failed'" in failed_res["errors"]
    assert any("render_link_used" in e for e in failed_res["errors"])
    assert "no_widgets_reported" not in failed_res["errors"]


def test_evaluate_render_probe_collapsed_bar_layers() -> None:
    report = {
        "version": 1,
        "state": "settled",
        "view_id": "latency",
        "error": None,
        "widgets": [
            {"kind": "view", "id": "latency", "state": "drawn", "message": "", "height": 286}
        ],
    }

    # NB03 regression: all 23 bar marks rendered with zero width (silent Vega-Lite bug).
    collapsed_frames = [
        {
            "svgs": 1,
            "canvases": 0,
            "tables": 0,
            "text": "Response time (ms) Requests",
            "h": 286,
            "bar_count": 23,
            "collapsed_bars": 23,
            "collapsed_bar_layers": [
                {
                    "layer": "mark-rect role-mark layer_0_marks",
                    "bar_count": 23,
                    "collapsed_bars": 23,
                }
            ],
        }
    ]
    res_collapsed = evaluate_render_probe(
        "settled", report, collapsed_frames, [], [], view_type="vega-lite"
    )
    assert res_collapsed["ok"] is False
    assert res_collapsed["errors"] == [
        "collapsed_bar_layer: all 23 bar/rect marks rendered with zero width or height"
    ]

    # Direct frame-level bar_count/collapsed_bars without collapsed_bar_layers also fails cleanly.
    res_direct = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "Latency",
                "h": 286,
                "bar_count": 23,
                "collapsed_bars": 23,
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_direct["ok"] is False
    assert any("collapsed_bar_layer" in e and "23" in e for e in res_direct["errors"])

    # Multi-layer chart: one collapsed 23-bar layer alongside a healthy 10-bar layer still fails.
    res_multilayer = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "Layered bars",
                "h": 286,
                "bar_count": 33,
                "collapsed_bars": 23,
                "collapsed_bar_layers": [
                    {
                        "layer": "mark-rect role-mark layer_0_marks",
                        "bar_count": 23,
                        "collapsed_bars": 23,
                    }
                ],
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_multilayer["ok"] is False
    assert res_multilayer["errors"] == [
        "collapsed_bar_layer: all 23 bar/rect marks rendered with zero width or height"
    ]

    # Legitimate single zero-value bar among 5 bars must pass.
    res_one_zero = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "Requests",
                "h": 286,
                "bar_count": 5,
                "collapsed_bars": 1,
                "collapsed_bar_layers": [],
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_one_zero["ok"] is True
    assert res_one_zero["errors"] == []

    # Direct frame-level partial collapse (5 bars, 1 zero) also passes.
    res_one_zero_direct = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "Requests",
                "h": 286,
                "bar_count": 5,
                "collapsed_bars": 1,
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_one_zero_direct["ok"] is True
    assert res_one_zero_direct["errors"] == []

    # Empty filtered view (bar_count=0, collapsed_bars=0) must pass.
    res_empty_filter = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "No matching records",
                "h": 286,
                "bar_count": 0,
                "collapsed_bars": 0,
                "collapsed_bar_layers": [],
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_empty_filter["ok"] is True
    assert res_empty_filter["errors"] == []

    # Single zero-value bar (bar_count=1, collapsed_bars=1) must pass (requires bar_count >= 2).
    res_single_zero = evaluate_render_probe(
        "settled",
        report,
        [
            {
                "svgs": 1,
                "canvases": 0,
                "tables": 0,
                "text": "Metric",
                "h": 200,
                "bar_count": 1,
                "collapsed_bars": 1,
            }
        ],
        [],
        [],
        view_type="vega-lite",
    )
    assert res_single_zero["ok"] is True
    assert res_single_zero["errors"] == []

    # Inspect probe JS includes the expected SVG mark selectors and telemetry keys.
    for token in (
        "mark-rect",
        'aria-roledescription="bar"',
        "collapsed_bar_layers",
        "bar_count",
        "collapsed_bars",
    ):
        assert token in ri._INSPECT_FRAME_JS


def test_headless_render_verifier_lazy_startup_and_close() -> None:
    class _EmptyMCP:
        def call(
            self, name: str, args: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
            assert name == "read_page"
            assert args == {"page_id": "pg_empty", "views": True}
            return {"page_id": "pg_empty", "views": []}, False, []

    class _BrokenLinkMCP:
        def call(
            self, name: str, args: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
            if args.get("views") is True:
                return (
                    {"page_id": "pg_1", "views": [{"view_id": "v1", "view_type": "vega-lite"}]},
                    False,
                    [],
                )
            return {"error": "render_links_disabled"}, True, []

    with HeadlessRenderVerifier() as verifier:
        assert verifier.verify_page_views(_EmptyMCP(), "pg_empty") == {
            "ok": None,
            "checked": 0,
            "views": {},
            "errors": [],
        }
        broken = verifier.verify_page_views(_BrokenLinkMCP(), "pg_1")
        assert broken["ok"] is False
        assert broken["checked"] == 1
        assert broken["views"]["v1"]["render_state"] == "link_error"
        assert any("render_links_disabled" in e for e in broken["errors"])
        assert verifier._thread is None

    with pytest.raises(RuntimeError, match="closed"):
        verifier.verify_url("http://localhost:1/render/unused")


class _StubVerifier:
    def __init__(self, probe: dict[str, Any], png_bytes: bytes | None = None) -> None:
        self.probe = probe
        self.png_bytes = png_bytes
        self.calls: list[dict[str, Any]] = []

    def verify_url(
        self,
        url: str,
        *,
        timeout_ms: int = 16000,
        viewport: tuple[int, int] = (960, 720),
        screenshot_path: Path | str | None = None,
        view_type: str | None = None,
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "method": "verify_url",
                "url": url,
                "timeout_ms": timeout_ms,
                "viewport": viewport,
                "screenshot_path": screenshot_path,
                "view_type": view_type,
            }
        )
        return dict(self.probe)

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
        self.calls.append(
            {
                "method": "inspect_url",
                "url": url,
                "timeout_ms": timeout_ms,
                "viewport": viewport,
                "screenshot_path": screenshot_path,
                "capture_png": capture_png,
                "view_type": view_type,
            }
        )
        return dict(self.probe), (self.png_bytes if capture_png else None)


def test_inspect_render_link_with_pooled_verifier_and_origin_check() -> None:
    report = {
        "version": 1,
        "state": "settled",
        "view_id": "eifd-trajectory",
        "error": None,
        "widgets": [
            {
                "kind": "view",
                "id": "eifd-trajectory",
                "state": "drawn",
                "message": "",
                "height": 280,
            }
        ],
    }
    frames = [{"svgs": 2, "canvases": 0, "tables": 0, "text": "Assessed value", "h": 272}]
    good_probe = evaluate_render_probe("settled", report, frames, [], [])
    good_probe["report"] = report
    good_probe["elapsed_ms"] = 42.5

    fake_png = b"\x89PNG\r\n\x1a\nfake-png"
    verifier = _StubVerifier(good_probe, png_bytes=fake_png)

    # Origin mismatch is rejected without invoking the verifier.
    err_payload, err_imgs = inspect_render_link(
        "http://evil.example/render/pg_1",
        allowed_origin="http://localhost:9999",
        verifier=cast(Any, verifier),
    )
    assert err_payload["ok"] is False
    assert "allowed origin" in err_payload["error"]
    assert err_imgs == []
    assert verifier.calls == []

    # Allowed origin with screenshot=False uses verify_url and injects theme query param.
    payload_no_shot, imgs_no_shot = inspect_render_link(
        "http://localhost:9999/render/pg_1?token=abc",
        allowed_origin="http://localhost:9999",
        screenshot=False,
        theme="dark",
        verifier=cast(Any, verifier),
    )
    assert payload_no_shot["ok"] is True
    assert payload_no_shot["render_state"] == "settled"
    assert payload_no_shot["report"] == report
    assert payload_no_shot["errors"] == []
    assert payload_no_shot["frames"] == frames
    assert payload_no_shot["page_errors"] == []
    assert payload_no_shot["console_errors"] == []
    assert payload_no_shot["screenshot_attached"] is False
    assert imgs_no_shot == []
    assert verifier.calls[-1]["method"] == "verify_url"
    assert "theme=dark" in verifier.calls[-1]["url"]

    # screenshot=True uses inspect_url and returns base64 image_url block.
    payload_shot, imgs_shot = inspect_render_link(
        "http://localhost:9999/render/pg_1?token=def&theme=light",
        allowed_origin="http://localhost:9999",
        screenshot=True,
        theme="dark",
        verifier=cast(Any, verifier),
    )
    assert payload_shot["ok"] is True
    assert payload_shot["screenshot_attached"] is True
    assert len(imgs_shot) == 1
    assert imgs_shot[0]["type"] == "image_url"
    expected_b64 = base64.b64encode(fake_png).decode("ascii")
    assert imgs_shot[0]["image_url"]["url"] == f"data:image/png;base64,{expected_b64}"
    # Existing theme query param is preserved rather than overwritten.
    assert "theme=light" in verifier.calls[-1]["url"]
    assert "theme=dark" not in verifier.calls[-1]["url"]


def test_build_pageling_tools_and_dispatcher_render_inspect() -> None:
    mcp_schemas = {"read_page": {"type": "function", "function": {"name": "read_page"}}}

    tools_default = build_pageling_tools(mcp_schemas, "http://localhost:9999")
    assert "inspect_render_link" not in [t["function"]["name"] for t in tools_default]

    tools_with_render = build_pageling_tools(
        mcp_schemas, "http://localhost:9999", include_render_inspect=True
    )
    assert [t["function"]["name"] for t in tools_with_render] == [
        "read_pages_docs",
        "run_python",
        "read_page",
        "inspect_render_link",
    ]
    assert tools_with_render[-1] == INSPECT_RENDER_LINK_TOOL_SCHEMA

    class _StubMCP:
        def call(
            self, name: str, args: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
            return {"ok": True, "tool": name, "args": args}, False, []

    # Disabled by default.
    disabled_disp = PagesToolDispatcher(
        mcp=_StubMCP(),
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
    )
    out_dis, is_err_dis, imgs_dis = disabled_disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1"},
    )
    assert is_err_dis is True
    assert "not enabled" in out_dis
    assert imgs_dis == []
    assert disabled_disp.stats.render_inspect_calls == 0
    assert disabled_disp.stats.tool_errors == 1

    # Enabled with default render_inspect_screenshots=False (text-only safe).
    clean_report = {
        "version": 1,
        "state": "settled",
        "widgets": [
            {"kind": "view", "id": "chart-1", "state": "drawn", "message": "", "height": 260}
        ],
    }
    clean_probe = evaluate_render_probe(
        "settled",
        clean_report,
        [{"svgs": 1, "canvases": 0, "tables": 0, "text": "Chart", "h": 250}],
        [],
        [],
    )
    clean_probe["report"] = clean_report
    fake_png = b"\x89PNG\r\n\x1a\nshot"
    ok_verifier = _StubVerifier(clean_probe, png_bytes=fake_png)

    text_disp = PagesToolDispatcher(
        mcp=_StubMCP(),
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
        enable_render_inspect=True,
        render_verifier=cast(Any, ok_verifier),
    )

    # Origin enforcement rejects off-origin URLs without invoking verifier.
    bad_out, bad_err, bad_imgs = text_disp.dispatch(
        "inspect_render_link",
        {"url": "https://attacker.example/render/pg_1"},
    )
    assert bad_err is True
    assert json.loads(bad_out)["ok"] is False
    assert "allowed origin" in bad_out
    assert bad_imgs == []
    assert ok_verifier.calls == []
    assert text_disp.stats.render_inspect_calls == 1
    assert text_disp.stats.tool_errors == 1

    # Allowed URL succeeds and suppresses PNG even if model asks for screenshot=True.
    ok_out, ok_err, ok_imgs = text_disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1?token=1", "screenshot": True, "theme": "dark"},
    )
    parsed_ok = json.loads(ok_out)
    assert ok_err is False
    assert parsed_ok["ok"] is True
    assert parsed_ok["screenshot_attached"] is False
    assert ok_imgs == []
    assert ok_verifier.calls[-1]["method"] == "verify_url"
    assert "theme=dark" in ok_verifier.calls[-1]["url"]
    assert text_disp.stats.render_inspect_calls == 2
    assert text_disp.stats.tool_errors == 1

    # Failing probe (settled page with failed widget) marks tool call as error.
    failed_report = {
        "version": 1,
        "state": "settled",
        "widgets": [
            {
                "kind": "view",
                "id": "bad-view",
                "state": "failed",
                "message": "CSV parse error",
                "height": 40,
            }
        ],
    }
    failed_probe = evaluate_render_probe(
        "settled",
        failed_report,
        [{"svgs": 0, "canvases": 0, "tables": 0, "text": "CSV parse error", "h": 40}],
        [],
        [],
    )
    failed_probe["report"] = failed_report
    fail_disp = PagesToolDispatcher(
        mcp=_StubMCP(),
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
        enable_render_inspect=True,
        render_verifier=_StubVerifier(failed_probe),  # type: ignore[arg-type]
    )
    fail_out, fail_err, fail_imgs = fail_disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1?token=2"},
    )
    parsed_fail = json.loads(fail_out)
    assert fail_err is True
    assert parsed_fail["ok"] is False
    assert any("CSV parse error" in e for e in parsed_fail["errors"])
    assert fail_imgs == []
    assert fail_disp.stats.render_inspect_calls == 1
    assert fail_disp.stats.tool_errors == 1

    # Multimodal opt-in attaches PNG when requested, respects screenshot=False.
    mm_verifier = _StubVerifier(clean_probe, png_bytes=fake_png)
    mm_disp = PagesToolDispatcher(
        mcp=_StubMCP(),
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
        enable_render_inspect=True,
        render_verifier=mm_verifier,  # type: ignore[arg-type]
        render_inspect_screenshots=True,
    )
    mm_out, mm_err, mm_imgs = mm_disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1?token=3"},
    )
    assert mm_err is False
    assert json.loads(mm_out)["screenshot_attached"] is True
    assert len(mm_imgs) == 1
    assert mm_imgs[0]["type"] == "image_url"

    mm_out2, mm_err2, mm_imgs2 = mm_disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1?token=4", "screenshot": False},
    )
    assert mm_err2 is False
    assert json.loads(mm_out2)["screenshot_attached"] is False
    assert mm_imgs2 == []


def test_inspect_render_link_schema_and_page_id_minting() -> None:
    params = INSPECT_RENDER_LINK_TOOL_SCHEMA["function"]["parameters"]
    assert "required" not in params
    assert {"page_id", "view_id", "url", "screenshot", "theme"}.issubset(params["properties"])
    desc = INSPECT_RENDER_LINK_TOOL_SCHEMA["function"]["description"]
    assert "page_id" in desc
    assert "view_id" in desc

    clean_report = {
        "version": 1,
        "state": "settled",
        "widgets": [
            {"kind": "view", "id": "chart-1", "state": "drawn", "message": "", "height": 260}
        ],
    }
    clean_probe = evaluate_render_probe(
        "settled",
        clean_report,
        [{"svgs": 1, "canvases": 0, "tables": 0, "text": "Chart", "h": 250}],
        [],
        [],
    )
    clean_probe["report"] = clean_report

    class _MintingMCP:
        def __init__(self, responses: list[tuple[Any, bool, list[dict[str, Any]]]]) -> None:
            self.responses = list(responses)
            self.calls: list[tuple[str, dict[str, Any]]] = []

        def call(self, name: str, args: dict[str, Any]) -> tuple[Any, bool, list[dict[str, Any]]]:
            self.calls.append((name, dict(args)))
            return self.responses.pop(0)

    minted_view_url = "http://localhost:9999/render/pg_1?token=long-jwt-view-token"
    minted_page_url = "http://localhost:9999/render/pg_1?token=long-jwt-page-token"
    mcp = _MintingMCP(
        [
            ({"url": minted_view_url}, False, []),
            ({"url": minted_page_url}, False, []),
            ({"error": "render_links_disabled"}, True, []),
            ({"page_id": "pg_1"}, False, []),
        ]
    )
    verifier = _StubVerifier(clean_probe)
    disp = PagesToolDispatcher(
        mcp=mcp,
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
        enable_render_inspect=True,
        render_verifier=cast(Any, verifier),
    )

    # 1. Server-side minting with page_id + view_id + theme.
    out, is_err, imgs = disp.dispatch(
        "inspect_render_link",
        {"page_id": "pg_1", "view_id": "chart-1", "theme": "dark"},
    )
    assert is_err is False
    assert json.loads(out)["ok"] is True
    assert imgs == []
    assert mcp.calls[-1] == (
        "read_page",
        {"page_id": "pg_1", "render": "link", "view_id": "chart-1"},
    )
    assert verifier.calls[-1]["url"].startswith("http://localhost:9999/render/pg_1?")
    assert "token=long-jwt-view-token" in verifier.calls[-1]["url"]
    assert "theme=dark" in verifier.calls[-1]["url"]
    assert disp.stats.render_inspect_calls == 1
    assert disp.stats.tool_errors == 0

    # 2. Server-side minting with page_id only (no view_id).
    out2, is_err2, _ = disp.dispatch("inspect_render_link", {"page_id": "pg_1"})
    assert is_err2 is False
    assert json.loads(out2)["ok"] is True
    assert mcp.calls[-1] == ("read_page", {"page_id": "pg_1", "render": "link"})
    assert verifier.calls[-1]["url"] == minted_page_url
    assert disp.stats.render_inspect_calls == 2
    assert disp.stats.tool_errors == 0

    # 3. Out-of-scope page_id is rejected before calling MCP or verifier.
    calls_before = len(mcp.calls)
    vcalls_before = len(verifier.calls)
    oob_out, oob_err, oob_imgs = disp.dispatch(
        "inspect_render_link",
        {"page_id": "pg_outside", "view_id": "chart-1"},
    )
    assert oob_err is True
    assert json.loads(oob_out)["ok"] is False
    assert "not in this workspace" in oob_out
    assert oob_imgs == []
    assert len(mcp.calls) == calls_before
    assert len(verifier.calls) == vcalls_before
    assert disp.stats.render_inspect_calls == 2
    assert disp.stats.tool_errors == 1

    # 4. Missing both page_id and url (even if view_id is given) fails cleanly.
    miss_out, miss_err, _ = disp.dispatch("inspect_render_link", {"view_id": "chart-1"})
    assert miss_err is True
    assert json.loads(miss_out)["ok"] is False
    assert "page_id or url is required" in miss_out
    assert len(mcp.calls) == calls_before
    assert len(verifier.calls) == vcalls_before
    assert disp.stats.render_inspect_calls == 2
    assert disp.stats.tool_errors == 2

    # 5. MCP error during minting returns a clean error without invoking verifier.
    err_out, err_flag, _ = disp.dispatch(
        "inspect_render_link", {"page_id": "pg_1", "view_id": "chart-1"}
    )
    assert err_flag is True
    assert json.loads(err_out)["ok"] is False
    assert "render_links_disabled" in err_out
    assert len(verifier.calls) == vcalls_before
    assert disp.stats.render_inspect_calls == 3
    assert disp.stats.tool_errors == 3

    # 6. MCP response without url returns a clean error without invoking verifier.
    nourl_out, nourl_flag, _ = disp.dispatch("inspect_render_link", {"page_id": "pg_1"})
    assert nourl_flag is True
    assert json.loads(nourl_out)["ok"] is False
    assert "no url" in nourl_out
    assert len(verifier.calls) == vcalls_before
    assert disp.stats.render_inspect_calls == 4
    assert disp.stats.tool_errors == 4

    # 7. Direct url remains supported without invoking MCP.
    mcp_calls_now = len(mcp.calls)
    url_out, url_err, _ = disp.dispatch(
        "inspect_render_link",
        {"url": "http://localhost:9999/render/pg_1?token=direct"},
    )
    assert url_err is False
    assert json.loads(url_out)["ok"] is True
    assert len(mcp.calls) == mcp_calls_now
    assert verifier.calls[-1]["url"] == "http://localhost:9999/render/pg_1?token=direct"
    assert disp.stats.render_inspect_calls == 5
    assert disp.stats.tool_errors == 4


def test_evaluate_render_probe_aggregates_capability_telemetry() -> None:
    report = {
        "version": 1,
        "state": "settled",
        "widgets": [
            {"kind": "view", "id": "d3-chart", "state": "drawn", "message": "", "height": 220},
            {"kind": "view", "id": "vl-ctrl", "state": "drawn", "message": "", "height": 180},
        ],
    }
    frames = [
        {
            "svgs": 1,
            "canvases": 0,
            "tables": 0,
            "text": "Alpha 42",
            "h": 220,
            "interactive_controls": 2,
            "svg_primitives": 14,
            "nonempty_svgs": 1,
        },
        {
            "svgs": 1,
            "canvases": 0,
            "tables": 0,
            "text": "Filter",
            "h": 180,
            "interactive_controls": 3,
            "svg_primitives": 8,
            "nonempty_svgs": 1,
        },
    ]
    res = evaluate_render_probe("settled", report, frames, [], [])
    assert res["ok"] is True
    assert res["interactive_controls"] == 5
    assert res["svg_primitives"] == 22
    assert res["nonempty_svgs"] == 2

    # Frames from older probes lacking the new fields default cleanly to 0.
    legacy = evaluate_render_probe("settled", report, [{"svgs": 1, "h": 120, "text": "ok"}], [], [])
    assert legacy["ok"] is True
    assert legacy["interactive_controls"] == 0
    assert legacy["svg_primitives"] == 0
    assert legacy["nonempty_svgs"] == 0


def test_analyze_axis_geometry_detects_inverted_and_truncated_axes() -> None:
    from pages_harness.render_inspect import analyze_axis_geometry

    # Normal vertical Y-axis (higher value at smaller screen y) with 0 baseline
    normal_frame = {
        "svg_numeric_ticks": [
            {"text": "100", "value": 100.0, "x": 30.0, "y": 20.0},
            {"text": "50", "value": 50.0, "x": 30.0, "y": 110.0},
            {"text": "0", "value": 0.0, "x": 30.0, "y": 200.0},
        ],
        "svg_bars": [
            {"x": 60.0, "y": 21.8, "w": 40.0, "h": 178.2},  # 99.0%
            {"x": 120.0, "y": 29.4, "w": 40.0, "h": 170.6},  # 94.8%
        ],
    }
    norm = analyze_axis_geometry([normal_frame])
    assert norm["y_axis_inverted"] is False
    assert norm["y_axis_min_tick"] == 0.0
    assert norm["y_axis_max_tick"] == 100.0
    assert abs(norm["bar_height_ratio"] - (178.2 / 170.6)) < 1e-3

    # Truncated Y-axis [92, 100] exaggerating 99.0 vs 94.8 by 2.5x
    trunc_frame = {
        "svg_numeric_ticks": [
            {"text": "100", "value": 100.0, "x": 30.0, "y": 20.0},
            {"text": "96", "value": 96.0, "x": 30.0, "y": 110.0},
            {"text": "92", "value": 92.0, "x": 30.0, "y": 200.0},
        ],
        "svg_bars": [
            {"x": 60.0, "y": 42.5, "w": 40.0, "h": 157.5},
            {"x": 120.0, "y": 137.0, "w": 40.0, "h": 63.0},
        ],
    }
    trunc = analyze_axis_geometry([trunc_frame])
    assert trunc["y_axis_inverted"] is False
    assert trunc["y_axis_min_tick"] == 92.0
    assert trunc["bar_height_ratio"] == 2.5

    # Inverted vertical Y-axis (0 at top y=20, 100 at bottom y=200)
    inv_frame = {
        "svg_numeric_ticks": [
            {"text": "0", "value": 0.0, "x": 30.0, "y": 20.0},
            {"text": "50", "value": 50.0, "x": 30.0, "y": 110.0},
            {"text": "100", "value": 100.0, "x": 30.0, "y": 200.0},
        ],
        "svg_bars": [],
    }
    inv = analyze_axis_geometry([inv_frame])
    assert inv["y_axis_inverted"] is True
