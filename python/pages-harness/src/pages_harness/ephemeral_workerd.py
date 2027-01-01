"""Isolated ephemeral `workerd` launcher for local Pages evals and parallel runs.

Mirrors `nteract/nteract#5840` (`apps/pages/scripts/local-workerd.mjs` + `workerd-services.mjs`):
  - Copies immutable build artifacts from an `apps/pages/dist` directory into a temp dir.
  - Merges ephemeral loopback OIDC + optional `PAGES_RENDER_LINKS` / `PAGES_OUTPUT_FRAME_URL`
    vars directly into `wrangler.local.json`.
  - Compiles `wrangler.local.json` and an embedded loopback-allowing `local-internet.capnp`
    with `workerd compile --config-only`, appends the `internet` service on the Cap'n Proto
    binary encoding (`append_services`), and serves `workerd serve --experimental -b ...`.
  - Waits for `GET /health` (`{"ok": true}`), yields `EphemeralPagesServer`, and tears down cleanly.

Leaves persistent local Pages instances (e.g. ports 9894, 9896, 9897, 9898) untouched.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

_WORD = 8
_STRUCT = 0
_FAR = 2
_COMPOSITE = 7

LOCAL_INTERNET_CAPNP = """# Loopback-enabled outbound network for local Pages workerd harnesses.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "internet",
      network = (
        allow = ["public", "private"],
        tlsOptions = (trustBrowserCas = true)
      )
    ),
  ],
);
"""

DEFAULT_FRAME_HTML = (
    '<!doctype html><html><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    '<body><script>"use strict";\n'
    'addEventListener("message", function boot(event) {\n'
    "  var data = event.data;\n"
    '  if (event.source !== parent || !data || data.type !== "nteract-output-boot" '
    '|| typeof data.runtime !== "string") return;\n'
    '  removeEventListener("message", boot);\n'
    "  try {\n"
    '    var script = document.createElement("script");\n'
    "    script.textContent = data.runtime;\n"
    "    document.body.appendChild(script);\n"
    "    var start = window.nteractOutputRuntime;\n"
    "    try { delete window.nteractOutputRuntime; } catch {}\n"
    "    start(event);\n"
    "  } catch {\n"
    '    parent.postMessage({ type: "nteract-output-boot-failed" }, "*");\n'
    "  }\n"
    "});\n"
    "</script></body></html>"
)

# Inherit only minimal OS environment variables so caller credentials stay out of workerd.
_WORKERD_ENV_KEYS = ("PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT")


# ── Pure-Python Cap'n Proto service appender (1:1 port of workerd-services.mjs) ──


def _read_segments(message: bytes) -> list[bytearray]:
    if len(message) < 8:
        raise ValueError("Not a single encoded workerd config")
    count = struct.unpack_from("<I", message, 0)[0] + 1
    offset = ((4 + 4 * count + (_WORD - 1)) // _WORD) * _WORD
    if offset > len(message):
        raise ValueError("Not a single encoded workerd config")
    segments: list[bytearray] = []
    for i in range(count):
        length = struct.unpack_from("<I", message, 4 + 4 * i)[0] * _WORD
        if offset + length > len(message):
            raise ValueError("Not a single encoded workerd config")
        segments.append(bytearray(message[offset : offset + length]))
        offset += length
    if offset != len(message):
        raise ValueError("Not a single encoded workerd config")
    return segments


def _frame_segments(segments: list[bytearray]) -> bytes:
    header_len = ((4 + 4 * len(segments) + (_WORD - 1)) // _WORD) * _WORD
    header = bytearray(header_len)
    struct.pack_into("<I", header, 0, len(segments) - 1)
    for i, seg in enumerate(segments):
        struct.pack_into("<I", header, 4 + 4 * i, len(seg) // _WORD)
    return bytes(header) + b"".join(segments)


def _far_pointer(segment: int, word: int) -> tuple[int, int]:
    return (((word << 3) | _FAR) & 0xFFFFFFFF, segment & 0xFFFFFFFF)


def _follow(segments: list[bytearray], segment: int, word: int) -> dict[str, int]:
    low, high = struct.unpack_from("<II", segments[segment], word * _WORD)
    if (low & 3) != _FAR:
        signed_low = struct.unpack_from("<i", segments[segment], word * _WORD)[0]
        return {"segment": segment, "word": word + 1 + (signed_low >> 2), "low": low, "high": high}
    pad = low >> 3
    if not (low & 4):
        return _follow(segments, high, pad)
    pad_low, pad_high = struct.unpack_from("<II", segments[high], pad * _WORD)
    desc_low, desc_high = struct.unpack_from("<II", segments[high], (pad + 1) * _WORD)
    return {
        "segment": pad_high,
        "word": pad_low >> 3,
        "low": desc_low,
        "high": desc_high,
    }


def _services_of(segments: list[bytearray]) -> dict[str, int]:
    config = _follow(segments, 0, 0)
    if (config["low"] & 3) != _STRUCT or (config["high"] >> 16) == 0:
        raise ValueError("The encoded workerd config has no services")
    ptr_seg = config["segment"]
    ptr_word = config["word"] + (config["high"] & 0xFFFF)
    lst = _follow(segments, ptr_seg, ptr_word)
    if (lst["low"] & 3) != 1 or (lst["high"] & 7) != _COMPOSITE:
        raise ValueError("The encoded workerd config has no services")
    seg = segments[lst["segment"]]
    at = lst["word"] * _WORD
    count = struct.unpack_from("<I", seg, at)[0] >> 2
    data_words, pointer_words = struct.unpack_from("<HH", seg, at + 4)
    return {
        "pointer_segment": ptr_seg,
        "pointer_word": ptr_word,
        "segment": lst["segment"],
        "first": lst["word"] + 1,
        "count": count,
        "data_words": data_words,
        "pointer_words": pointer_words,
    }


def append_services(base: bytes, extra: bytes) -> bytes:
    """Return `base` encoded workerd config with every service of `extra` appended."""
    segments = _read_segments(base)
    added = _read_segments(extra)
    if len(added) != 1:
        raise ValueError("The added workerd config must be a single segment")
    into = _services_of(segments)
    frm = _services_of(added)
    if into["data_words"] != frm["data_words"] or into["pointer_words"] != frm["pointer_words"]:
        raise ValueError("Both configs must come from the same workerd")
    segments.append(added[0])
    frm["segment"] = len(segments) - 1

    size = into["data_words"] + into["pointer_words"]
    total = into["count"] + frm["count"]
    list_buf = bytearray((2 + total * size) * _WORD)
    struct.pack_into("<II", list_buf, 0, 1, ((total * size) << 3) | _COMPOSITE)
    struct.pack_into("<IHH", list_buf, 8, total << 2, into["data_words"], into["pointer_words"])

    out_word = 2
    for source in (into, frm):
        src_seg = segments[source["segment"]]
        for i in range(source["count"] * size):
            word = source["first"] + i
            low, high = struct.unpack_from("<II", src_seg, word * _WORD)
            if i % size >= into["data_words"] and (low or high) and (low & 3) != _FAR:
                low, high = _far_pointer(source["segment"], word)
            struct.pack_into("<II", list_buf, out_word * _WORD, low, high)
            out_word += 1

    segments.append(list_buf)
    new_seg = len(segments) - 1
    p_low, p_high = _far_pointer(new_seg, 0)
    struct.pack_into(
        "<II",
        segments[into["pointer_segment"]],
        into["pointer_word"] * _WORD,
        p_low,
        p_high,
    )
    return _frame_segments(segments)


# ── Local output-frame server + dist & workerd binary discovery ──


def _extract_frame_html(src_dist: Path) -> str:
    worker_js = src_dist / "output" / "worker.js"
    if worker_js.is_file():
        text = worker_js.read_text("utf-8", errors="replace")
        m = re.search(r"var FRAME_HTML = '((?:\\'|[^'])*)';", text)
        if m:
            return m.group(1).replace("\\n", "\n").replace("\\'", "'")
    return DEFAULT_FRAME_HTML


def _local_frame_csp(page_origin: str) -> str:
    return "; ".join(
        [
            "sandbox allow-scripts",
            "default-src 'none'",
            f"script-src 'unsafe-inline' 'wasm-unsafe-eval' https: blob: {page_origin}",
            f"style-src 'unsafe-inline' https: {page_origin}",
            "connect-src *",
            "img-src * data: blob:",
            "media-src * data: blob:",
            f"font-src https: data: {page_origin}",
            "worker-src blob:",
            "object-src 'none'",
            "frame-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ]
    )


def _start_local_output_frame(
    src_dist: Path, page_origin: str
) -> tuple[ThreadingHTTPServer, threading.Thread, str]:
    frame_html = _extract_frame_html(src_dist).encode("utf-8")
    csp = _local_frame_csp(page_origin)

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/frame/v2/":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Security-Policy", csp)
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
                self.send_header("Cache-Control", "no-store, no-transform")
                self.end_headers()
                self.wfile.write(frame_html)
            elif path == "/health":
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.end_headers()
                self.wfile.write(b"pages-output-v2 local")
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    frame_port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread, f"http://127.0.0.1:{frame_port}/frame/v2/"


def _monorepo_root() -> Path | None:
    """Return `<nteract>` root when installed in-tree.

    Checks for the `python/pages-harness/src/pages_harness/` layout.
    """
    here = Path(__file__).resolve()
    if len(here.parents) >= 5:
        cand = here.parents[4]
        if (cand / "apps" / "pages").is_dir() and (cand / "pyproject.toml").is_file():
            return cand
    return None


def _default_dist_candidates() -> tuple[Path, ...]:
    home = Path.home()
    xdg_data = Path(os.environ.get("XDG_DATA_HOME") or (home / ".local" / "share"))
    cwd = Path.cwd()
    cands: list[Path] = []
    mono = _monorepo_root()
    if mono is not None:
        cands.append(mono / "apps" / "pages" / "dist")
    cands.extend(
        [
            cwd / "apps" / "pages" / "dist",
            cwd.parent / "nteract" / "apps" / "pages" / "dist",
            home / "projects" / "nteract" / "apps" / "pages" / "dist",
            home / "Library" / "Application Support" / "nteract-pages" / "apps" / "pages" / "dist",
            xdg_data / "nteract-pages" / "apps" / "pages" / "dist",
        ]
    )
    return tuple(cands)


DEFAULT_DIST_CANDIDATES = _default_dist_candidates()


def _is_valid_dist(p: Path) -> bool:
    return (p / "wrangler.json").is_file() and (
        (p / "index.js").is_file() or (p / "worker" / "index.js").is_file()
    )


def find_dist_dir(explicit: str | Path | None = None) -> Path:
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if _is_valid_dist(p):
            return p
        raise FileNotFoundError(
            "Invalid Pages dist directory "
            f"(missing wrangler.json + index.js or worker/index.js): {p}"
        )
    env_dist = os.environ.get("PAGES_DIST_DIR")
    if env_dist:
        return find_dist_dir(env_dist)
    for cand in _default_dist_candidates():
        if _is_valid_dist(cand):
            return cand.resolve()
    raise FileNotFoundError(
        "Could not locate a built apps/pages/dist directory. "
        "Set PAGES_DIST_DIR or build apps/pages."
    )


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _resolve_workerd_via_node(base_dir: Path) -> Path | None:
    """Resolve the native `workerd` binary via Node's `require('workerd').default`.

    Matches `local-workerd.mjs`.
    """
    pkg_dir = base_dir / "node_modules" / "workerd"
    if not pkg_dir.exists():
        return None
    node_bin = shutil.which("node")
    if not node_bin:
        return None
    pkg_json = base_dir / "package.json"
    anchor = str(pkg_json if pkg_json.is_file() else (pkg_dir / "package.json"))
    script = (
        "const { createRequire } = require('node:module');"
        "const req = createRequire(process.argv[1]);"
        "const w = req('workerd');"
        "const p = typeof w === 'string' ? w : (w && w.default);"
        "if (typeof p === 'string' && p) process.stdout.write(p);"
    )
    try:
        res = subprocess.run(
            [node_bin, "-e", script, anchor],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
            env=_workerd_env(),
        )
    except Exception:
        return None
    if res.returncode != 0:
        return None
    resolved = res.stdout.strip()
    if resolved:
        cand = Path(resolved)
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _workerd_candidates_from_node_modules(base_dir: Path) -> list[Path]:
    """Enumerate native `workerd` binaries inside `base_dir/node_modules`.

    Never returns Node wrapper shims.
    """
    found: list[Path] = []
    nm = base_dir / "node_modules"
    if not nm.is_dir():
        return found

    via_node = _resolve_workerd_via_node(base_dir)
    if via_node is not None:
        found.append(via_node)

    # Direct @cloudflare/workerd-* installs (npm/yarn or hoisted pnpm)
    cf = nm / "@cloudflare"
    if cf.is_dir():
        for entry in sorted(cf.iterdir(), reverse=True):
            if entry.name.startswith("workerd-"):
                for rel in ("bin/workerd", "bin/workerd.exe"):
                    cand = entry / rel
                    if cand.is_file() and os.access(cand, os.X_OK):
                        found.append(cand)

    # pnpm virtual store (@cloudflare+workerd-* inside node_modules/.pnpm)
    pnpm_dir = nm / ".pnpm"
    if pnpm_dir.is_dir():
        for entry in sorted(pnpm_dir.iterdir(), reverse=True):
            if entry.name.startswith("@cloudflare+workerd-"):
                cf_inner = entry / "node_modules" / "@cloudflare"
                if cf_inner.is_dir():
                    for pkg in sorted(cf_inner.iterdir(), reverse=True):
                        if pkg.name.startswith("workerd-"):
                            for rel in ("bin/workerd", "bin/workerd.exe"):
                                cand = pkg / rel
                                if cand.is_file() and os.access(cand, os.X_OK):
                                    found.append(cand)
    return found


def _workerd_from_node_modules(base_dir: Path) -> Path | None:
    """Locate the first native `workerd` binary inside `base_dir/node_modules`."""
    cands = _workerd_candidates_from_node_modules(base_dir)
    return cands[0] if cands else None


def _workerd_version_date(binary: str) -> str:
    """Return YYYY-MM-DD version date from `workerd --version`.

    Returns '' on non-zero exit or failure.
    """
    try:
        res = subprocess.run(
            [binary, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
            env=_workerd_env(),
        )
        if res.returncode != 0:
            return ""
        m = re.search(r"(\d{4}-\d{2}-\d{2})", res.stdout)
        return m.group(1) if m else ""
    except Exception:
        return ""


def find_workerd_bin(src_dist: Path | None = None) -> str:
    """Locate the `workerd` binary from WORKERD_BIN, PATH, ~/.local/bin, or nearby node_modules."""
    env_bin = os.environ.get("WORKERD_BIN", "").strip()
    if env_bin:
        p = Path(env_bin).expanduser()
        if p.is_file():
            return str(p)
        raise FileNotFoundError(f"WORKERD_BIN points to missing file: {p}")

    candidates: list[str] = []
    which = shutil.which("workerd")
    if which:
        candidates.append(which)

    home = Path.home()
    fallback = home / ".local" / "bin" / "workerd"
    if fallback.is_file():
        candidates.append(str(fallback))

    search_roots: list[Path] = []
    if src_dist is not None:
        search_roots.extend(
            [src_dist.parent, src_dist.parent.parent, src_dist.parent.parent.parent]
        )
    sdk_pkg = os.environ.get("PAGES_SDK_PACKAGE", "").strip()
    if sdk_pkg:
        sp = Path(sdk_pkg).expanduser()
        sp_dir = sp.parent if sp.is_file() else sp
        search_roots.extend([sp_dir, sp_dir.parent, sp_dir.parent.parent])
    mono = _monorepo_root()
    if mono is not None:
        search_roots.extend([mono / "apps" / "pages", mono])
    search_roots.extend(
        [
            home / ".local" / "share" / "pageling" / "workerd",
            Path.cwd(),
            Path.cwd() / "apps" / "pages",
            home / "projects" / "nteract" / "apps" / "pages",
            home / "projects" / "nteract",
        ]
    )
    seen: set[Path] = set()
    for root in search_roots:
        try:
            r = root.resolve()
        except OSError:
            continue
        if r in seen:
            continue
        seen.add(r)
        for found in _workerd_candidates_from_node_modules(r):
            candidates.append(str(found))

    # Deduplicate preserving order, preferring a working workerd >= 2026-12-01
    # (native wrangler.json support), then any working binary before unverified fallbacks.
    deduped = list(dict.fromkeys(candidates))
    working: list[str] = []
    for cand in deduped:
        vdate = _workerd_version_date(cand)
        if vdate >= "2026-12-01":
            return cand
        if vdate:
            working.append(cand)
    if working:
        return working[0]
    if deduped:
        return deduped[0]

    raise FileNotFoundError(
        "workerd binary not found on PATH, in ~/.local/bin/workerd, or in node_modules. "
        "Install workerd >= 1.20261217.1 or set WORKERD_BIN."
    )


def _local_vars(
    origin: str,
    *,
    render_links: bool = False,
    output_frame_url: str | None = None,
) -> dict[str, str]:
    out = {
        "NOTEBOOK_CLOUD_APP_SESSION_SECRET": secrets.token_hex(32),
        "NOTEBOOK_CLOUD_LOCAL_OIDC": "true",
        "PAGES_E2E_ONLY": "true",
        "PAGES_CATALOG_INDEX": "1",
        "NOTEBOOK_CLOUD_OIDC_FLOW": "server",
        "NOTEBOOK_CLOUD_PUBLIC_ORIGIN": origin,
        "NOTEBOOK_CLOUD_OIDC_ISSUER": f"{origin}/dev/oidc",
        "NOTEBOOK_CLOUD_OIDC_CLIENT_ID": "pages-next-local",
        "NOTEBOOK_CLOUD_OIDC_AUDIENCE": "pages-next-local",
        "NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE": "pages-next-local",
    }
    if render_links or os.environ.get("PAGES_RENDER_LINKS", "").lower() in ("1", "true", "yes"):
        out["PAGES_RENDER_LINKS"] = "true"
    if output_frame_url:
        out["PAGES_OUTPUT_FRAME_URL"] = output_frame_url
    return out


def _workerd_env() -> dict[str, str]:
    return {k: os.environ[k] for k in _WORKERD_ENV_KEYS if k in os.environ}


def _compile_workerd_config(workerd_bin: str, config_path: Path, env: dict[str, str]) -> bytes:
    proc = subprocess.run(
        [workerd_bin, "compile", str(config_path), "--config-only"],
        capture_output=True,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace")[-1500:]
        hint = (
            " (wrangler.json compilation requires workerd >= 1.20261217.1; set WORKERD_BIN)"
            if config_path.suffix == ".json" and "Parse error" in err
            else ""
        )
        raise RuntimeError(
            f"workerd compile failed for {config_path.name} (code {proc.returncode}){hint}:\n{err}"
        )
    return proc.stdout


@dataclass
class EphemeralPagesServer:
    origin: str
    port: int
    workdir: Path
    log_path: Path
    proc: subprocess.Popen
    runtime: str = "workerd"


@contextmanager
def ephemeral_workerd(
    dist_dir: str | Path | None = None,
    port: int | None = None,
    startup_timeout_s: float = 25.0,
    keep_dir: bool = False,
    render_links: bool = False,
    state_dir: str | Path | None = None,
) -> Generator[EphemeralPagesServer, None, None]:
    """Start an isolated `workerd` Pages server on an ephemeral loopback port.

    Cleans up processes and temporary directories on exit.
    """
    src_dist = find_dist_dir(dist_dir)
    workerd_bin = find_workerd_bin(src_dist)

    chosen_port = port or _pick_free_port()
    origin = f"http://localhost:{chosen_port}"
    tmp_root = Path(tempfile.mkdtemp(prefix=f"pages-workerd-{chosen_port}-"))
    dist_copy = tmp_root / "dist"
    dist_copy.mkdir(parents=True, exist_ok=True)
    log_path = tmp_root / "workerd.log"

    want_render_links = render_links or os.environ.get("PAGES_RENDER_LINKS", "").lower() in (
        "1",
        "true",
        "yes",
    )
    frame_srv: ThreadingHTTPServer | None = None
    output_frame_url: str | None = None
    if want_render_links:
        frame_srv, _, output_frame_url = _start_local_output_frame(src_dist, origin)

    base_wrangler: dict = {}
    for entry in src_dist.iterdir():
        if entry.name in (
            ".celld",
            ".cloudflare",
            ".dev.vars",
            "wrangler.local.json",
            "workerd.local.bin",
        ):
            continue
        dst = dist_copy / entry.name
        if entry.is_dir():
            shutil.copytree(entry, dst)
        elif entry.name == "wrangler.json":
            base_wrangler = json.loads(entry.read_text("utf-8"))
        else:
            shutil.copy2(entry, dst)

    if state_dir is not None:
        cf_dir = dist_copy / ".cloudflare"
        cf_dir.mkdir(parents=True, exist_ok=True)
        os.symlink(Path(state_dir).expanduser().resolve(), cf_dir / "state")

    cfg = dict(base_wrangler)
    cfg.setdefault("name", "nteract-pages-next")
    for unsupported in ("observability", "preview_urls"):
        cfg.pop(unsupported, None)
    cfg.setdefault(
        "d1_databases",
        [
            {"binding": "DB", "database_name": "pages-next-auth", "database_id": "pages-next-auth"},
            {
                "binding": "PAGES_USAGE",
                "database_name": "pages-usage",
                "database_id": "pages-usage",
            },
        ],
    )
    cfg.setdefault(
        "r2_buckets",
        [{"binding": "PAGES_ASSETS", "bucket_name": "pages-images"}],
    )
    merged_vars = dict(cfg.get("vars") or {})
    merged_vars.update(
        _local_vars(origin, render_links=want_render_links, output_frame_url=output_frame_url)
    )
    cfg["vars"] = merged_vars

    with_vars = dist_copy / "wrangler.local.json"
    internet_capnp = tmp_root / "local-internet.capnp"
    encoded_bin = dist_copy / "workerd.local.bin"
    env = _workerd_env()
    try:
        with_vars.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        os.chmod(with_vars, 0o600)
        internet_capnp.write_text(LOCAL_INTERNET_CAPNP, encoding="utf-8")
        base_cfg = _compile_workerd_config(workerd_bin, with_vars, env)
        net_cfg = _compile_workerd_config(workerd_bin, internet_capnp, env)
        encoded_bin.write_bytes(append_services(base_cfg, net_cfg))
        os.chmod(encoded_bin, 0o600)
    finally:
        with_vars.unlink(missing_ok=True)
        internet_capnp.unlink(missing_ok=True)

    log_file = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            workerd_bin,
            "serve",
            "--experimental",
            "-b",
            str(encoded_bin),
            "-s",
            f"http=127.0.0.1:{chosen_port}",
        ],
        stdout=log_file,
        stderr=subprocess.STDOUT,
        env=env,
        start_new_session=(os.name != "nt"),
    )

    try:
        deadline = time.monotonic() + startup_timeout_s
        health_url = f"{origin}/health"
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                log_file.flush()
                tail = log_path.read_text("utf-8", errors="replace")[-1500:]
                raise RuntimeError(f"workerd exited early (code {proc.returncode}):\n{tail}")
            try:
                with urllib.request.urlopen(health_url, timeout=1.5) as resp:
                    if resp.status == 200:
                        break
            except (urllib.error.URLError, TimeoutError, OSError):
                time.sleep(0.15)
        else:
            log_file.flush()
            tail = log_path.read_text("utf-8", errors="replace")[-1500:]
            raise TimeoutError(
                f"workerd did not become healthy at {health_url} "
                f"within {startup_timeout_s}s:\n{tail}"
            )

        yield EphemeralPagesServer(
            origin=origin,
            port=chosen_port,
            workdir=tmp_root,
            log_path=log_path,
            proc=proc,
            runtime="workerd",
        )
    finally:
        if frame_srv is not None:
            frame_srv.shutdown()
            frame_srv.server_close()
        if proc.poll() is None:
            pgid = proc.pid if isinstance(proc.pid, int) and proc.pid > 1 else None
            if os.name != "nt" and pgid is not None:
                try:
                    os.killpg(pgid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                except OSError:
                    proc.terminate()
            else:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                if os.name != "nt" and pgid is not None:
                    try:
                        os.killpg(pgid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except OSError:
                        proc.kill()
                else:
                    proc.kill()
                proc.wait(timeout=5)
        log_file.close()
        if not keep_dir:
            shutil.rmtree(tmp_root, ignore_errors=True)


def create_sandbox_project(mcp, title: str = "Workspace") -> str:
    """Create a fresh Project inside the ephemeral Pages instance and return its project_id."""
    res, err, _ = mcp.call(
        "manage_project",
        {"action": "create", "title": title, "nonce": f"proj-{uuid.uuid4().hex[:12]}"},
    )
    if err or not isinstance(res, dict) or not res.get("project_id"):
        raise RuntimeError(f"Failed to create sandbox project: {res}")
    return str(res["project_id"])
