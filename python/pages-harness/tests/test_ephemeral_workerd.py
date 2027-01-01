"""Unit tests for ephemeral_workerd, Cap'n Proto append_services, and workerd binary discovery."""

from __future__ import annotations

import json
import os
import struct
import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from pages_harness.ephemeral_workerd import (
    _COMPOSITE,
    _WORD,
    _frame_segments,
    _read_segments,
    _services_of,
    append_services,
    ephemeral_workerd,
    find_workerd_bin,
)


def _make_minimal_config_msg(service_tags: list[int]) -> bytes:
    """Build a valid minimal single-segment Cap'n Proto Workerd Config with N dummy services."""
    # Word 0: root struct pointer -> offset 0 (word 1), dataWords=0, pointerWords=1
    # Word 1: Config struct pointer 0 (`services`) -> composite list at word 2
    # Word 2: composite list tag: count=N, dataWords=1, pointerWords=0
    # Words 3..3+N: N service elements (each 1 data word holding its tag)
    n = len(service_tags)
    seg = bytearray((3 + n) * _WORD)
    struct.pack_into("<IHH", seg, 0, 0, 0, 1)  # struct ptr: kind=0, off=0, d=0, p=1
    struct.pack_into("<II", seg, 8, 1, ((n * 1) << 3) | _COMPOSITE)  # list ptr at word 1 -> word 2
    struct.pack_into("<IHH", seg, 16, n << 2, 1, 0)  # composite tag at word 2
    for i, tag in enumerate(service_tags):
        struct.pack_into("<Q", seg, (3 + i) * _WORD, tag)
    return _frame_segments([seg])


def test_append_services_merges_capnp_service_lists() -> None:
    base = _make_minimal_config_msg([0x1111, 0x2222])
    extra = _make_minimal_config_msg([0x9999])
    merged = append_services(base, extra)
    segs = _read_segments(merged)
    info = _services_of(segs)
    assert info["count"] == 3
    assert info["data_words"] == 1
    assert info["pointer_words"] == 0
    vals = [
        struct.unpack_from("<Q", segs[info["segment"]], (info["first"] + i) * _WORD)[0]
        for i in range(info["count"])
    ]
    assert vals == [0x1111, 0x2222, 0x9999]


def test_find_workerd_bin_respects_env_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = tmp_path / "my-workerd"
    fake.write_text("#!/bin/sh\necho 'workerd 2026-12-17'\n", encoding="utf-8")
    os.chmod(fake, 0o755)
    monkeypatch.setenv("WORKERD_BIN", str(fake))
    assert find_workerd_bin() == str(fake)

    monkeypatch.setenv("WORKERD_BIN", str(tmp_path / "missing-workerd"))
    with pytest.raises(FileNotFoundError, match="WORKERD_BIN"):
        find_workerd_bin()


def test_workerd_native_pnpm_resolution_broken_fallback_and_shared_dist(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import importlib

    import pages_harness

    ec = importlib.import_module("pages_harness.ephemeral_celld")
    ew = importlib.import_module("pages_harness.ephemeral_workerd")
    from pages_harness.ephemeral_workerd import _workerd_candidates_from_node_modules

    # Shared dist resolver across ephemeral_celld, ephemeral_workerd, and pages_harness export
    assert ec.find_dist_dir is ew.find_dist_dir
    assert pages_harness.find_dist_dir is ew.find_dist_dir

    # pnpm virtual store native binary is found WITHOUT returning a .bin/workerd Node wrapper shim
    bin_shim = tmp_path / "node_modules" / ".bin" / "workerd"
    bin_shim.parent.mkdir(parents=True)
    bin_shim.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
    os.chmod(bin_shim, 0o755)

    pnpm_bin = (
        tmp_path
        / "node_modules"
        / ".pnpm"
        / "@cloudflare+workerd-darwin-arm64@1.20261217.1"
        / "node_modules"
        / "@cloudflare"
        / "workerd-darwin-arm64"
        / "bin"
        / "workerd"
    )
    pnpm_bin.parent.mkdir(parents=True)
    pnpm_bin.write_text("#!/bin/sh\necho 'workerd 2026-12-17'\n", encoding="utf-8")
    os.chmod(pnpm_bin, 0o755)

    # Broken hoisted candidate does not mask working pnpm native binary
    broken_bin = (
        tmp_path / "node_modules" / "@cloudflare" / "workerd-darwin-arm64" / "bin" / "workerd"
    )
    broken_bin.parent.mkdir(parents=True)
    broken_bin.write_text("#!/bin/sh\necho 'workerd 2026-12-17'; exit 1\n", encoding="utf-8")
    os.chmod(broken_bin, 0o755)

    cands = _workerd_candidates_from_node_modules(tmp_path)
    assert bin_shim not in cands
    assert broken_bin in cands and pnpm_bin in cands

    monkeypatch.delenv("WORKERD_BIN", raising=False)
    monkeypatch.delenv("PAGES_SDK_PACKAGE", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    monkeypatch.setattr(ew.shutil, "which", lambda name: None)
    monkeypatch.chdir(tmp_path)
    assert find_workerd_bin(src_dist=tmp_path / "dist") == str(pnpm_bin.resolve())


def test_ephemeral_workerd_compiles_merges_serves_and_cleans_up(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    (dist_dir / "index.js").write_text("export default {};\n", encoding="utf-8")
    (dist_dir / "wrangler.json").write_text(
        json.dumps({"name": "pages-test", "main": "index.js", "observability": {"enabled": True}}),
        encoding="utf-8",
    )
    fake_bin = tmp_path / "workerd"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    os.chmod(fake_bin, 0o755)
    monkeypatch.setenv("WORKERD_BIN", str(fake_bin))

    base_bin = _make_minimal_config_msg([0x1001])
    net_bin = _make_minimal_config_msg([0x2002])
    compile_calls: list[list[str]] = []
    seen_wrangler_vars: dict[str, str] = {}

    def fake_run(argv: list[str], **_kwargs):
        compile_calls.append(list(argv))
        cfg_path = Path(argv[2])
        if cfg_path.suffix == ".json":
            parsed = json.loads(cfg_path.read_text("utf-8"))
            assert "observability" not in parsed
            seen_wrangler_vars.update(parsed.get("vars") or {})
            return subprocess.CompletedProcess(argv, 0, stdout=base_bin, stderr=b"")
        return subprocess.CompletedProcess(argv, 0, stdout=net_bin, stderr=b"")

    import signal

    popen_calls: list[tuple[list[str], dict]] = []
    fake_proc = MagicMock()
    fake_proc.pid = 12345
    fake_proc.poll.return_value = None

    def fake_popen(argv: list[str], **kwargs):
        popen_calls.append((list(argv), dict(kwargs)))
        return fake_proc

    fake_resp = MagicMock()
    fake_resp.status = 200
    fake_resp.__enter__.return_value = fake_resp
    fake_resp.__exit__.return_value = None

    killpg = MagicMock()
    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    if os.name != "nt":
        monkeypatch.setattr(os, "killpg", killpg)
    monkeypatch.setattr("urllib.request.urlopen", lambda _u, timeout=1.5: fake_resp)

    persisted_state = tmp_path / "saved-state"
    persisted_state.mkdir()

    with ephemeral_workerd(
        dist_dir=dist_dir, port=44123, startup_timeout_s=5.0, state_dir=persisted_state
    ) as srv:
        assert srv.origin == "http://localhost:44123"
        assert srv.runtime == "workerd"
        assert (srv.workdir / "dist" / "workerd.local.bin").is_file()
        assert not (srv.workdir / "dist" / "wrangler.local.json").exists()
        assert (srv.workdir / "dist" / ".cloudflare" / "state").is_symlink()
        workdir = srv.workdir

    assert len(compile_calls) == 2
    assert seen_wrangler_vars["NOTEBOOK_CLOUD_PUBLIC_ORIGIN"] == "http://localhost:44123"
    assert seen_wrangler_vars["PAGES_E2E_ONLY"] == "true"
    assert popen_calls[0][0][0] == str(fake_bin)
    assert popen_calls[0][0][1:4] == ["serve", "--experimental", "-b"]
    assert popen_calls[0][0][-2:] == ["-s", "http=127.0.0.1:44123"]
    if os.name != "nt":
        assert popen_calls[0][1].get("start_new_session") is True
        killpg.assert_called_once_with(12345, signal.SIGTERM)
    assert not workdir.exists()
