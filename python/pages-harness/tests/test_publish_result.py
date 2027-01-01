"""Preserve the full JSON result and edit preconditions across the inline limit."""

import email.message
import io
import json
import urllib.error
from unittest.mock import Mock

import pytest

from pages_harness.mcp_sources import publish_result_source


def _record(value):
    return {
        "outputs": [
            {
                "output_type": "execute_result",
                "data": {
                    "application/json": {"inline": value},
                    "text/plain": {"inline": "preview"},
                },
            }
        ]
    }


def test_publish_exact_utf8_limit_inline():
    mcp = Mock()
    mcp.call.return_value = ({"revision": "r2"}, False, [])
    value = "é" * 131071  # two bytes each plus two JSON quotes
    assert publish_result_source(mcp, "p", "r1", "rows", _record(value)) == {"revision": "r2"}
    mcp.call.assert_called_once()
    assert mcp.call.call_args.args[0] == "edit_page"
    assert mcp.call.call_args.args[1]["operations"] == [
        {
            "op": "set_source",
            "name": "rows",
            "source_id": "rows",
            "source_revision": None,
            "media_type": "application/json",
            "text": json.dumps(value, ensure_ascii=False, indent=2),
        }
    ]


def test_publish_large_result_uses_unbound_upload_and_preserves_edit(monkeypatch):
    mcp = Mock()
    upload = {
        "upload_url": "https://example.test/upload",
        "headers": {"Content-Type": "application/json"},
    }
    mcp.call.side_effect = [(upload, False, []), ({"revision": "r3"}, False, [])]
    asset_id = "a" * 64
    post = Mock(return_value=io.BytesIO(json.dumps({"asset_id": asset_id}).encode()))
    monkeypatch.setattr("urllib.request.urlopen", post)
    value = "é" * 131071 + "!"
    record = _record(value)
    result = publish_result_source(
        mcp, "p", "r2", "rows", record, name="Fees", source_revision="4", nonce="n"
    )
    assert result == {"revision": "r3"}
    assert record == _record(value)
    assert mcp.call.call_args_list[0].args == (
        "create_page_asset_upload",
        {
            "page_id": "p",
            "content_type": "application/json",
            "size": 262145,
        },
    )
    post.assert_called_once()
    request = post.call_args.args[0]
    assert request.full_url == upload["upload_url"]
    assert request.get_method() == "POST"
    assert request.get_header("Content-type") == "application/json"
    assert json.loads(request.data) == value
    assert mcp.call.call_args_list[1].args == (
        "edit_page",
        {
            "page_id": "p",
            "revision": "r2",
            "nonce": "n",
            "operations": [
                {
                    "op": "set_source",
                    "name": "Fees",
                    "source_id": "rows",
                    "source_revision": "4",
                    "asset_id": asset_id,
                }
            ],
        },
    )


@pytest.mark.parametrize("failed_init", [True, False])
def test_failed_upload_does_not_edit_page(monkeypatch, failed_init):
    mcp = Mock()
    mcp.call.return_value = ({"upload_url": "https://example.test/upload"}, failed_init, [])
    post = Mock(return_value=io.BytesIO(b'{"asset_id": "invalid"}'))
    monkeypatch.setattr("urllib.request.urlopen", post)
    with pytest.raises(RuntimeError, match="upload"):
        publish_result_source(mcp, "p", "r1", "rows", _record("x" * 262144))
    mcp.call.assert_called_once()
    assert mcp.call.call_args.args[0] == "create_page_asset_upload"
    assert post.call_count == int(not failed_init)


@pytest.mark.parametrize("failure", ["timeout", "http", "receipt", "url", "headers", "denied"])
def test_upload_errors_are_safe_and_do_not_bind(monkeypatch, failure):
    url = "https://example.test/upload?signature=private"
    mcp = Mock()
    init = {"upload_url": url, "code": "permission_denied"}
    if failure == "url":
        init["upload_url"] = "file:///private"
    if failure == "headers":
        init["headers"] = "private"
    mcp.call.return_value = (init, failure == "denied", [])

    def post(request, timeout):
        assert request.get_header("Content-type") == "application/json"
        if failure == "timeout":
            raise TimeoutError(url)
        if failure == "http":
            raise urllib.error.HTTPError(url, 503, "private", email.message.Message(), io.BytesIO())
        assert failure == "receipt"
        return io.BytesIO(b"invalid JSON")

    monkeypatch.setattr("urllib.request.urlopen", post)
    with pytest.raises(RuntimeError, match="upload") as exc:
        publish_result_source(mcp, "p", "r1", "rows", _record("x" * 262144))
    assert "private" not in str(exc.value)
    if failure == "http":
        assert "503" in str(exc.value)
    if failure == "denied":
        assert "permission_denied" in str(exc.value)
    mcp.call.assert_called_once()
