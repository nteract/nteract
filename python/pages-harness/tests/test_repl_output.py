"""The agent sees a preview. Publishing still sees the complete execution record."""

import base64
import copy
import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any, cast

import pytest

from pages_harness import (
    FullPythonRepl,
    MontyRepl,
    PagesToolDispatcher,
    build_tool_batch_messages,
    extract_json_result,
    extract_repl_images,
    format_repl_output,
    publish_result_source,
)


def test_table_preview_leaves_published_payload_intact():
    class Publisher:
        def call(self, name, args):
            assert name == "edit_page"
            [source] = args["operations"]
            assert source["op"] == "set_source"
            assert json.loads(source["text"]) == rows
            return {"ok": True}, False, []

    with MontyRepl({}) as repl:
        dispatcher = PagesToolDispatcher(None, "", "", set(), repl, preview_repl_output=True)
        code = """fees = sql("SELECT i AS id, i * 2 AS fee FROM range(1000) t(i)")
fees"""
        out, error, images = dispatcher.dispatch("run_python", {"code": code})
        assert not error and not images
        assert "Rows returned: 1000" in out and "preview: 8 × 2" in out
        assert "'id'\t'fee'\n0\t0\n1\t2" in out
        assert "Filter" in out and "1998" not in out
        assert "application/json" not in out and "text/plain" not in out
        record = repl.history[-1]
        assert out == format_repl_output(record)
        rows = extract_json_result(record)
        assert len(rows) == 1000 and rows[-1]["fee"] == 1998
        assert publish_result_source(Publisher(), "pg", "rev", "fees", record) == {"ok": True}
        assert extract_json_result(repl.execute("fees[-1]")) == rows[-1]


def test_default_dispatcher_still_returns_json_and_preview_respects_tool_limit():
    with MontyRepl({}) as repl:
        legacy = PagesToolDispatcher(None, "", "", set(), repl)
        out, error, _ = legacy.dispatch("run_python", {"code": "42"})
        assert not error
        assert json.loads(out) == {
            "status": "done",
            "outputs": repl.history[-1]["outputs"],
            "source_revisions": {},
        }

        preview = PagesToolDispatcher(
            None, "", "", set(), repl, max_tool_output_chars=160, preview_repl_output=True
        )
        out, error, _ = preview.dispatch("run_python", {"code": "print('a' * 10000)\n1/0"})
        assert len(out) <= 160 and "omitted" in out and "ZeroDivisionError" in out
        assert error and preview.stats.tool_errors == preview.stats.python_calls == 1
        assert len(repl.history[-1]["outputs"][0]["text"]["inline"]) == 10001


def test_streams_images_and_final_value_share_one_budget():
    record = {
        "outputs": [
            {
                "output_type": "stream",
                "name": "stdout",
                "text": {"inline": "first" + "🌿" * 10000 + "last"},
            },
            {"output_type": "stream", "name": "stderr", "text": {"inline": "warning\n"}},
            {"output_type": "display_data", "data": {"image/png": {"inline": "BASE64" * 10000}}},
            {
                "output_type": "execute_result",
                "execution_count": 3,
                "data": {"application/json": {"inline": 42}, "text/plain": {"inline": "42"}},
            },
        ]
    }
    original = copy.deepcopy(record)
    out = format_repl_output(record)
    assert len(out) <= 8192 and "omitted" in out
    assert "first" in out and "last" in out and "stderr:\nwarning" in out
    assert "PNG" in out and "BASE64" not in out
    assert out.endswith("Out[3]:\n42")
    for limit in (0, 1, 2, 8, 13, 30, 64, 100):
        assert len(format_repl_output(record, max_chars=limit)) <= limit
    assert record == original


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, "None"),
        (False, "False"),
        (0, "0"),
        ([], "[]"),
        ({"a": 1}, "{'a': 1}"),
        ([{"a": 1}, {"b": 2}], "[{'a': 1}, {'b': 2}]"),
    ],
)
def test_json_only_and_non_rectangular_results(value, expected):
    data = {"application/json": {"inline": value}}
    assert (
        format_repl_output({"outputs": [{"output_type": "execute_result", "data": data}]})
        == "Output:\n" + expected
    )


def test_mime_preference_and_quiet_success():
    data = {
        "text/llm+plain": {"inline": "human"},
        "text/plain": {"inline": "duplicate"},
        "application/json": {"inline": [{"col": 0}]},
    }
    record = {"outputs": [{"output_type": "execute_result", "data": data}]}
    assert format_repl_output(record) == "Output:\nhuman"
    assert format_repl_output({"status": "done", "outputs": []}) == "Done (no output)"


def test_large_values_and_wide_tables_only_inspect_a_sample():
    class NoRepr(str):
        def __repr__(self):
            raise AssertionError("Should not stringify the entire payload")

    row = {str(i): NoRepr("x" * 1_000_000) for i in range(13)}
    data = {"application/json": {"inline": [row] * 1000}, "text/plain": {"inline": "duplicate"}}
    record = {"outputs": [{"output_type": "execute_result", "data": data}]}
    out = format_repl_output(record)
    assert "columns in first row: 13" in out and "preview: 8 × 12" in out
    assert "…" in out and "duplicate" not in out and len(out) <= 8192


def test_small_table_budgets_preserve_column_alignment():
    rows = [{"key": i, "value": "example data " * 3} for i in range(15)]
    data = {"application/json": {"inline": rows}}
    record = {"outputs": [{"output_type": "execute_result", "data": data}]}
    out = format_repl_output(record, max_chars=240)
    assert "preview: 2 × 2" in out and "Filter rows" in out
    assert len(out) <= 240
    assert out.splitlines()[2:5] == [
        "'key'\t'value'",
        "0\t" + repr(rows[0]["value"]),
        "1\t" + repr(rows[1]["value"]),
    ]
    small = format_repl_output(record, max_chars=100)
    assert "Rows returned: 15" in small and "Select fewer columns" in small
    assert "\t" not in small


def test_small_tables_keep_all_columns_rows_and_long_cells():
    names = [f"field_{i}" for i in range(20)] + ["last_column"]
    cases = [
        [dict(zip(names, range(21), strict=True))],
        [{"column_name": name} for name in names],
        [{"columns": ", ".join(names)}],
        [{"month": f"2026-{i:02}", "amount": i} for i in range(1, 13)],
        [{"nested": {"values": list(range(20)), "label": "full\tlabel\n" * 12}}],
        [{"left": 1, "right": 2}, {"right": 3, "left": 4}],
    ]
    for rows in cases:
        data = {"application/json": {"inline": rows}, "text/plain": {"inline": "duplicate"}}
        record = {"outputs": [{"output_type": "execute_result", "data": data}]}
        keys = list(rows[0])
        expected = [
            "\t".join(map(repr, keys)),
            *["\t".join(repr(row[k]) for k in keys) for row in rows],
        ]
        text = format_repl_output(record)
        assert text.splitlines()[2:] == expected
        assert format_repl_output(record, max_chars=len(text)) == text
        assert len(format_repl_output(record, max_chars=len(text) - 1)) < len(text)


def test_single_huge_cell_avoids_unbounded_repr_even_in_nested_data():
    class NoRepr(str):
        def __repr__(self):
            raise AssertionError("Oversized cell should never be stringified in full")

    for value in (NoRepr("x" * 100_000), {"items": [NoRepr("y" * 100_000)]}):
        data = {"application/json": {"inline": [{"field": value}]}}
        out = format_repl_output({"outputs": [{"output_type": "execute_result", "data": data}]})
        assert "preview: 1 × 1" in out and len(out) < 200
        assert "…" in out or "<list of length 1>" in out


def test_no_full_table_scan_when_shape_alone_exceeds_budget():
    class SampleOnly(list):
        def __iter__(self):
            raise AssertionError("Avoid iterating the entire table")

    rows = SampleOnly([{"id": 1}] * 10_000)
    data = {"application/json": {"inline": rows}}
    out = format_repl_output({"outputs": [{"output_type": "execute_result", "data": data}]})
    assert "preview: 8 × 1" in out and "Rows returned: 10000" in out


# Real Pillow-verified 1x1 RGB fixtures (PNG 69B, JPEG 633B, WebP 66B).
ONE_BY_ONE_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQajgBAAJKAXODyNllAAAAAElFTkSuQmCC"
)
ONE_BY_ONE_JPEG_B64 = (
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/"
    "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/"
    "wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/"
    "8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/"
    "8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/"
    "8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/"
    "9oADAMBAAIRAxEAPwDNooor60+TP//Z"
)
ONE_BY_ONE_WEBP_B64 = (
    "UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+6Wkf+emfBJ+CT8zP/n5nduL+cwAA"
)


def test_extract_repl_images_validation_caps_mimes_and_immutability():
    nine_byte_png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n\x00").decode("ascii")
    truncated_jpeg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01").decode("ascii")
    truncated_webp_b64 = base64.b64encode(b"RIFF\xff\x00\x00\x00WEBPVP8 ").decode("ascii")

    record = {
        "outputs": [
            {"output_type": "display_data", "data": {"image/svg+xml": {"inline": "<svg/>"}}},
            {
                "output_type": "display_data",
                "data": {"image/png": {"inline": "not-valid-base64!!!"}},
            },
            {
                "output_type": "display_data",
                "data": {"image/png": {"inline": base64.b64encode(b"plain text").decode()}},
            },
            # Truncated / structurally invalid images are skipped without dropping
            # valid sibling outputs
            {"output_type": "display_data", "data": {"image/png": {"inline": nine_byte_png_b64}}},
            {"output_type": "display_data", "data": {"image/jpeg": {"inline": truncated_jpeg_b64}}},
            {"output_type": "display_data", "data": {"image/webp": {"inline": truncated_webp_b64}}},
            # Data URL prefix stripped + whitespace stripped
            {
                "output_type": "display_data",
                "data": {
                    "image/png": {
                        "inline": (
                            f"data:image/png;base64,{ONE_BY_ONE_PNG_B64[:20]}\n"
                            f"{ONE_BY_ONE_PNG_B64[20:]}"
                        )
                    }
                },
            },
            # Valid JPEG mislabeled as image/png gets relabeled to true verified MIME image/jpeg
            {
                "output_type": "execute_result",
                "data": {
                    "image/png": {"inline": ONE_BY_ONE_JPEG_B64},
                    "text/plain": {"inline": "<Img>"},
                },
            },
            {
                "output_type": "display_data",
                "data": {"image/webp": {"inline": ONE_BY_ONE_WEBP_B64}},
            },
            {"output_type": "display_data", "data": {"image/png": {"inline": ONE_BY_ONE_PNG_B64}}},
        ]
    }
    snap = copy.deepcopy(record)
    imgs = extract_repl_images(record, max_images=3)
    assert len(imgs) == 3
    assert imgs[0] == {
        "type": "image_url",
        "image_url": {"url": f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"},
    }
    assert imgs[1] == {
        "type": "image_url",
        "image_url": {"url": f"data:image/jpeg;base64,{ONE_BY_ONE_JPEG_B64}"},
    }
    assert imgs[2] == {
        "type": "image_url",
        "image_url": {"url": f"data:image/webp;base64,{ONE_BY_ONE_WEBP_B64}"},
    }
    assert record == snap

    # Cumulative byte cap skips oversized JPEG (633B) while attaching smaller WebP (66B)
    # in same bundle
    capped_rec = {
        "outputs": [
            {
                "output_type": "display_data",
                "data": {
                    "image/jpeg": {"inline": ONE_BY_ONE_JPEG_B64},
                    "image/webp": {"inline": ONE_BY_ONE_WEBP_B64},
                },
            },
        ]
    }
    capped = extract_repl_images(capped_rec, max_total_bytes=100)
    assert capped == [
        {"type": "image_url", "image_url": {"url": f"data:image/webp;base64,{ONE_BY_ONE_WEBP_B64}"}}
    ]
    assert extract_repl_images(capped_rec, max_images=0) == []
    assert extract_repl_images(capped_rec, max_total_bytes=0) == []

    # Non-PNG image-only display_data and blob-ref streams format without raising
    blob_rec = {
        "outputs": [
            {"output_type": "stream", "name": "stdout", "text": {"blob_ref": "sha256:abc"}},
            {
                "output_type": "display_data",
                "data": {"image/webp": {"inline": ONE_BY_ONE_WEBP_B64}},
            },
        ]
    }
    formatted = format_repl_output(blob_rec)
    assert "Images in execution record: 1" in formatted
    assert "[stream payload omitted]" in formatted


def test_dispatcher_opt_in_attachments_unconditional_text_strip_and_history():
    class _FakeRepl:
        def __init__(self, count: int = 1, b64: str = ONE_BY_ONE_PNG_B64) -> None:
            self.history: list[dict] = []
            self.count = count
            self.b64 = b64

        def execute(self, code: str) -> dict:
            del code
            outputs: list[dict] = [
                {"output_type": "stream", "name": "stdout", "text": {"inline": "plotted\n"}}
            ]
            for _ in range(self.count):
                outputs.append(
                    {
                        "output_type": "display_data",
                        "data": {"image/png": {"inline": self.b64}},
                        "metadata": {},
                    }
                )
            rec = {"status": "done", "outputs": outputs, "source_revisions": {}}
            self.history.append(rec)
            return rec

    # Default (attach_repl_images=False): never leaks base64 into model-facing JSON text
    # even with 14k limit
    repl_default = _FakeRepl(count=1, b64=ONE_BY_ONE_JPEG_B64)
    disp_default = PagesToolDispatcher(
        None, "", "", set(), repl_default, preview_repl_output=False, max_tool_output_chars=14000
    )
    out_def, is_err_def, imgs_def = disp_default.dispatch("run_python", {"code": "plot()"})
    assert not is_err_def
    assert imgs_def == []
    assert ONE_BY_ONE_JPEG_B64 not in out_def
    assert json.loads(out_def)["outputs"][1]["data"]["image/png"]["inline"] == "[image omitted]"
    assert (
        repl_default.history[-1]["outputs"][1]["data"]["image/png"]["inline"] == ONE_BY_ONE_JPEG_B64
    )

    # Opt-in preview mode attaches validated image_url blocks without putting base64 in text
    repl = _FakeRepl(count=1)
    disp_preview = PagesToolDispatcher(
        None,
        "",
        "",
        set(),
        repl,
        preview_repl_output=True,
        attach_repl_images=True,
        max_tool_output_chars=-1,
    )
    out, is_err, imgs = disp_preview.dispatch("run_python", {"code": "plot()"})
    assert not is_err
    assert "PNG images in execution record: 1" in out
    assert ONE_BY_ONE_PNG_B64 not in out
    assert imgs == [
        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"}}
    ]

    # Opt-in legacy JSON mode with 6 produced / 4 attached marks 4 attached and 2 omitted
    repl6 = _FakeRepl(count=6)
    disp_legacy = PagesToolDispatcher(
        None,
        "",
        "",
        set(),
        repl6,
        preview_repl_output=False,
        attach_repl_images=True,
        max_tool_output_chars=-1,
    )
    out_j, is_err_j, imgs_j = disp_legacy.dispatch("run_python", {"code": "plot6()"})
    assert not is_err_j
    assert len(imgs_j) == 4
    parsed = json.loads(out_j)
    placeholders = [o["data"]["image/png"]["inline"] for o in parsed["outputs"][1:]]
    assert placeholders == ["[image attached]"] * 4 + ["[image omitted]"] * 2
    assert repl6.history[-1]["outputs"][1]["data"]["image/png"]["inline"] == ONE_BY_ONE_PNG_B64

    # Single over-budget image produces imgs == [] AND strips base64 from legacy JSON
    # as [image omitted]
    repl_big = _FakeRepl(count=1, b64=ONE_BY_ONE_JPEG_B64)
    disp_cap = PagesToolDispatcher(
        None,
        "",
        "",
        set(),
        repl_big,
        preview_repl_output=False,
        attach_repl_images=True,
        max_repl_image_bytes=100,
    )
    out_big, _, imgs_big = disp_cap.dispatch("run_python", {"code": "plot_big()"})
    assert imgs_big == []
    assert json.loads(out_big)["outputs"][1]["data"]["image/png"]["inline"] == "[image omitted]"
    assert ONE_BY_ONE_JPEG_B64 not in out_big
    assert repl_big.history[-1]["outputs"][1]["data"]["image/png"]["inline"] == ONE_BY_ONE_JPEG_B64


def test_build_tool_batch_messages_modes_and_attribution():
    img1 = {
        "type": "image_url",
        "image_url": {"url": f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"},
    }
    img2 = {
        "type": "image_url",
        "image_url": {"url": f"data:image/webp;base64,{ONE_BY_ONE_WEBP_B64}"},
    }
    batch = [
        ("tc_1", '{"inline": "[image attached]"}', [img1]),
        ("tc_2", "second result", [img2]),
    ]

    # user_followup keeps all role:tool messages contiguous before a single multimodal
    # user message with call attribution
    msgs = build_tool_batch_messages(batch, image_mode="user_followup")
    assert [m["role"] for m in msgs] == ["tool", "tool", "user"]
    assert msgs[0] == {
        "role": "tool",
        "tool_call_id": "tc_1",
        "content": '{"inline": "[image attached]"}',
    }
    assert msgs[1] == {"role": "tool", "tool_call_id": "tc_2", "content": "second result"}
    assert msgs[2]["content"] == [
        {"type": "text", "text": "Attached images from tool output:"},
        {"type": "text", "text": "From tc_1:"},
        img1,
        {"type": "text", "text": "From tc_2:"},
        img2,
    ]

    # tool_content embeds images inside each tool message
    msgs_tc = build_tool_batch_messages(
        [("tc_1", "first", [img1]), ("tc_2", "second", [])], image_mode="tool_content"
    )
    assert [m["role"] for m in msgs_tc] == ["tool", "tool"]
    assert msgs_tc[0]["content"] == [{"type": "text", "text": "first"}, img1]
    assert msgs_tc[1]["content"] == "second"

    # drop omits images AND rewrites any stale "[image attached]" placeholder to "[image omitted]"
    msgs_drop = build_tool_batch_messages(batch, image_mode="drop")
    assert msgs_drop == [
        {"role": "tool", "tool_call_id": "tc_1", "content": '{"inline": "[image omitted]"}'},
        {"role": "tool", "tool_call_id": "tc_2", "content": "second result"},
    ]

    with pytest.raises(ValueError, match="Unknown image_mode"):
        build_tool_batch_messages(batch, image_mode=cast(Any, "invalid"))


def test_full_python_repl_display_ordering_snapshot_and_image_flow():
    with FullPythonRepl({}, page_id="p_img") as repl:
        # 1. Exact stream/display interleaving order + adjacent stream coalescing
        #    (matches nteract ipython.test.mjs)
        rec_order = repl.execute(
            "import sys\nprint('a')\nprint('a2')\nprint('b', file=sys.stderr)\n"
            "print('c')\ndisplay('d')\nprint('e')"
        )
        assert rec_order["status"] == "done"
        assert [
            f"{o['name']}:{o['text']['inline']}"
            if o["output_type"] == "stream"
            else o["output_type"]
            for o in rec_order["outputs"]
        ] == ["stdout:a\na2\n", "stderr:b\n", "stdout:c\n", "display_data", "stdout:e\n"]

        # 2. Mutable object is snapshotted at display() call site (text and JSON both keep [1])
        rec_mut = repl.execute("x = [1]\ndisplay(x)\nx.append(2)\nprint(x)")
        assert rec_mut["status"] == "done"
        assert rec_mut["outputs"][0]["output_type"] == "display_data"
        assert rec_mut["outputs"][0]["data"]["text/plain"]["inline"] == "[1]"
        assert rec_mut["outputs"][0]["data"]["application/json"]["inline"] == [1]
        assert rec_mut["outputs"][1]["text"]["inline"] == "[1, 2]\n"

        # 3. Opt-in image flow through PagesToolDispatcher
        disp = PagesToolDispatcher(
            None, "", "", set(), repl, preview_repl_output=True, attach_repl_images=True
        )
        code = f"""
import base64

png_bytes = base64.b64decode({ONE_BY_ONE_PNG_B64!r})
jpeg_bytes = base64.b64decode({ONE_BY_ONE_JPEG_B64!r})

class RichChart:
    def _repr_png_(self):
        return png_bytes

class BundleObj:
    def _repr_mimebundle_(self):
        return {{"image/jpeg": jpeg_bytes, "text/plain": "chart caption"}}

display(png_bytes)
display(RichChart())
display(BundleObj())
print("rendered three")
"""
        out, is_err, imgs = disp.dispatch("run_python", {"code": code})
        assert not is_err
        assert "rendered three" in out
        assert "chart caption" in out
        assert len(imgs) == 3
        assert imgs[0]["image_url"]["url"] == f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"
        assert imgs[1]["image_url"]["url"] == f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"
        assert imgs[2]["image_url"]["url"] == f"data:image/jpeg;base64,{ONE_BY_ONE_JPEG_B64}"

        # 4. Real __main__ supports pickle, hides runner internals, sys.exit(0) flushes
        #    display(), and cwd stays clean
        rec_main = repl.execute(
            f"import __main__, base64, os, pickle, sys\n"
            f"assert not hasattr(__main__, '_events')\n"
            f"class Box:\n    def __init__(self, x): self.x = x\n"
            f"assert pickle.loads(pickle.dumps(Box(7))).x == 7\n"
            f"print(sorted(os.listdir('.')))\n"
            f"display(base64.b64decode({ONE_BY_ONE_PNG_B64!r}), 'surrogate\\udcc3')\n"
            f"sys.exit(0)"
        )
        assert rec_main["status"] == "done"
        assert "['data']" in rec_main["outputs"][0]["text"]["inline"]
        assert len(extract_repl_images(rec_main)) == 1

        # 5. Uncaught error keeps clean <cell> traceback without runner frame and retains
        #    prior display()
        rec_err = repl.execute(
            f"import base64\ndisplay(base64.b64decode({ONE_BY_ONE_PNG_B64!r}))\n"
            "raise RuntimeError('boom')"
        )
        assert rec_err["status"] == "error"
        err_out = [o for o in rec_err["outputs"] if o["output_type"] == "error"][0]
        assert 'File "<string>"' not in err_out["evalue"]
        assert "raise RuntimeError('boom')" in err_out["evalue"]
        assert len(extract_repl_images(rec_err)) == 1


def test_full_python_repl_matplotlib_auto_flush_and_display_no_duplicate():
    pytest.importorskip("matplotlib")
    with FullPythonRepl({}, page_id="p_mpl") as repl:
        disp = PagesToolDispatcher(
            None, "", "", set(), repl, preview_repl_output=True, attach_repl_images=True
        )
        code = """
import matplotlib.pyplot as plt

fig, ax = plt.subplots(figsize=(2, 1))
ax.plot([1, 2, 3], [2, 4, 3])
display(ax)  # Passing Axes captures once and closes figure

plt.figure(figsize=(2, 1))
plt.bar(["a", "b"], [3, 5])
plt.show()  # Open figure auto-flushed on exit
"""
        out, is_err, imgs = disp.dispatch("run_python", {"code": code})
        assert not is_err
        assert "PNG images in execution record: 2" in out
        assert len(imgs) == 2
        for img in imgs:
            assert img["image_url"]["url"].startswith("data:image/png;base64,")
            raw = base64.b64decode(img["image_url"]["url"].split(",", 1)[1])
            assert raw.startswith(b"\x89PNG\r\n\x1a\n")


def _pyodide_available() -> bool:
    if not shutil.which("node"):
        return False
    env_path = os.environ.get("PYODIDE_MODULE_PATH", "").strip()
    if env_path and Path(env_path).expanduser().is_file():
        return True
    home = Path.home()
    cwd = Path.cwd()
    here = Path(__file__).resolve()
    mono = here.parents[3] if len(here.parents) >= 4 else None
    cands: list[Path] = []
    if mono is not None and (mono / "packages" / "pyodide-runtime").is_dir():
        cands.append(
            mono / "packages" / "pyodide-runtime" / "node_modules" / "pyodide" / "pyodide.mjs"
        )
    cands.extend(
        [
            cwd / "packages" / "pyodide-runtime" / "node_modules" / "pyodide" / "pyodide.mjs",
            cwd / "node_modules" / "pyodide" / "pyodide.mjs",
            cwd.parent
            / "nteract"
            / "packages"
            / "pyodide-runtime"
            / "node_modules"
            / "pyodide"
            / "pyodide.mjs",
            cwd.parent / "nteract" / "node_modules" / "pyodide" / "pyodide.mjs",
            home
            / "projects"
            / "nteract"
            / "packages"
            / "pyodide-runtime"
            / "node_modules"
            / "pyodide"
            / "pyodide.mjs",
            home / "projects" / "nteract" / "node_modules" / "pyodide" / "pyodide.mjs",
        ]
    )
    for cand in cands:
        if cand.is_file():
            return True
    probe = subprocess.run(
        [
            "node",
            "-e",
            "import('pyodide').then(() => process.exit(0)).catch(() => process.exit(1))",
        ],
        capture_output=True,
        check=False,
    )
    return probe.returncode == 0


def test_pyodide_repl_display_ordering_snapshot_and_image_attachment(tmp_path: Path):
    if not _pyodide_available():
        pytest.skip("pyodide npm package not installed")
    from pages_harness import PyodideRepl

    with PyodideRepl(
        {}, page_id="p_wasm_img", cache_dir=str(tmp_path / "pyodide-cache"), preload=()
    ) as repl:
        # Ordering + stream coalescing + mutation snapshot
        rec_order = repl.execute(
            "import sys\nprint('A')\nprint('B', file=sys.stderr)\n"
            "x = [1]\ndisplay(x)\nx.append(2)\nprint('C')"
        )
        assert rec_order["status"] == "done"
        assert [
            f"{o['name']}:{o['text']['inline']}"
            if o["output_type"] == "stream"
            else o["output_type"]
            for o in rec_order["outputs"]
        ] == ["stdout:A\n", "stderr:B\n", "display_data", "stdout:C\n"]
        assert rec_order["outputs"][2]["data"]["text/plain"]["inline"] == "[1]"
        assert rec_order["outputs"][2]["data"]["application/json"]["inline"] == [1]

        # Opt-in image attachment
        disp = PagesToolDispatcher(
            None, "", "", set(), repl, preview_repl_output=True, attach_repl_images=True
        )
        code = f"""
import base64
png = base64.b64decode({ONE_BY_ONE_PNG_B64!r})
display(png)
"ok"
"""
        out, is_err, imgs = disp.dispatch("run_python", {"code": code})
        assert not is_err
        assert "PNG images in execution record: 1" in out
        assert imgs == [
            {
                "type": "image_url",
                "image_url": {"url": f"data:image/png;base64,{ONE_BY_ONE_PNG_B64}"},
            }
        ]


def test_png_inflate_budget_is_per_image_across_idat_chunks(monkeypatch):
    import struct
    import zlib

    import pages_harness.repl_output as repl_output

    def chunk(tag, data):
        crc = zlib.crc32(tag + data)
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    def gray_png(width, *, truncate=False):
        header = struct.pack(">IIBBBBB", width, 1, 8, 0, 0, 0, 0)
        compressed = zlib.compress(bytes(1 + width))  # filter byte and one row
        if truncate:
            compressed = compressed[:-1]
        raw = (
            b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", header)
            + chunk(b"IDAT", compressed[:-4])
            + chunk(b"IDAT", compressed[-4:])
            + chunk(b"IEND", b"")
        )
        return base64.b64encode(raw).decode()

    monkeypatch.setattr(repl_output, "_MAX_PNG_SCANLINE_BYTES", 16)
    monkeypatch.setattr(repl_output, "_PNG_BLOCK_BYTES", 4)
    exact = gray_png(15)
    small = gray_png(1)
    record = {
        "outputs": [
            {"output_type": "display_data", "data": {"image/png": {"inline": b64}}}
            for b64 in (gray_png(16), gray_png(3, truncate=True), exact, small)
        ]
    }
    before = copy.deepcopy(record)
    images = extract_repl_images(record, max_images=2)
    assert [i["image_url"]["url"] for i in images] == [
        f"data:image/png;base64,{v}" for v in (exact, small)
    ]
    assert record == before


def test_preview_replays_ipython_display_events_and_keeps_raw_indices():
    from pages_harness.repl_output import (
        _extract_repl_images_indexed,
        _strip_inline_images_for_json,
    )

    def event(kind, text, image=None):
        data = {"text/plain": {"inline": text}}
        if image:
            data["image/png"] = {"inline": image}
        return {"output_type": kind, "data": data, "transient": {"display_id": "chart"}}

    outputs = [
        event("display_data", "obsolete", ONE_BY_ONE_PNG_B64),
        {"output_type": "clear_output", "wait": False},
        event("display_data", "draft"),
        event("update_display_data", "final", ONE_BY_ONE_PNG_B64),
        {"output_type": "clear_output", "wait": True},
    ]
    record = {"outputs": outputs}
    before = copy.deepcopy(record)
    text = format_repl_output(record)
    assert "final" in text and "draft" not in text and "obsolete" not in text
    images, keys = _extract_repl_images_indexed(record)
    assert len(images) == 1 and keys == {(3, "image/png")}
    stripped = _strip_inline_images_for_json(outputs, keys)
    assert ONE_BY_ONE_PNG_B64 not in json.dumps(stripped)
    assert stripped[3]["data"]["image/png"]["inline"] == "[image attached]"
    assert stripped[0]["data"]["image/png"]["inline"] == "[image omitted]"
    assert record == before
    outputs.append(event("display_data", "next"))
    assert "final" not in format_repl_output(record)
    assert "next" in format_repl_output(record)
    assert extract_repl_images(record) == []


def test_preview_handles_display_updates_across_cells_and_multiple_targets():
    def event(kind, text):
        return {
            "output_type": kind,
            "data": {"text/plain": {"inline": text}},
            "transient": {"display_id": "same"},
        }

    initial = event("display_data", "draft")
    updated = event("update_display_data", "final")
    assert "final" in format_repl_output({"outputs": [updated]})
    preview = format_repl_output({"outputs": [initial, initial, updated]})
    assert preview.count("final") == 2 and "draft" not in preview
