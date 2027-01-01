"""Isolated ephemeral `celld` launcher for local Pages evals and parallel runs.

Creates a temporary project directory that symlinks immutable build artifacts from
an existing `apps/pages/dist` directory, writes a fresh `.dev.vars` bound to an
ephemeral loopback port, starts `celld dev --no-watch --clean`, waits for
`/health`, and tears everything down cleanly on exit.

Leaves persistent local Pages instances (e.g. ports 9894 and 9896) untouched.
"""

from __future__ import annotations

import os
import re
import secrets
import shutil
import socket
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

from pages_harness.ephemeral_workerd import (
    DEFAULT_DIST_CANDIDATES as DEFAULT_DIST_CANDIDATES,
)
from pages_harness.ephemeral_workerd import (
    _default_dist_candidates as _default_dist_candidates,
)
from pages_harness.ephemeral_workerd import (
    _is_valid_dist as _is_valid_dist,
)
from pages_harness.ephemeral_workerd import (
    _monorepo_root as _monorepo_root,
)
from pages_harness.ephemeral_workerd import (
    find_dist_dir as find_dist_dir,
)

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
    "    document.body.append(script);\n"
    "    var start = window.nteractOutputRuntime;\n"
    "    try { delete window.nteractOutputRuntime; } catch {}\n"
    "    start(event);\n"
    "  } catch {\n"
    '    parent.postMessage({ type: "nteract-output-boot-failed" }, "*");\n'
    "  }\n"
    "});\n"
    "</script></body></html>"
)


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


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _write_dev_vars(
    target_dir: Path,
    origin: str,
    *,
    render_links: bool = False,
    output_frame_url: str | None = None,
) -> None:
    secret = secrets.token_hex(32)
    lines = [
        f"NOTEBOOK_CLOUD_APP_SESSION_SECRET={secret}",
        "NOTEBOOK_CLOUD_LOCAL_OIDC=true",
        "PAGES_E2E_ONLY=true",
        "PAGES_CATALOG_INDEX=1",
        "NOTEBOOK_CLOUD_OIDC_FLOW=server",
        f"NOTEBOOK_CLOUD_PUBLIC_ORIGIN={origin}",
        f"NOTEBOOK_CLOUD_OIDC_ISSUER={origin}/dev/oidc",
        "NOTEBOOK_CLOUD_OIDC_CLIENT_ID=pages-next-local",
        "NOTEBOOK_CLOUD_OIDC_AUDIENCE=pages-next-local",
        "NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE=pages-next-local",
    ]
    if render_links or os.environ.get("PAGES_RENDER_LINKS", "").lower() in ("1", "true", "yes"):
        lines.append("PAGES_RENDER_LINKS=true")
    if output_frame_url:
        lines.append(f"PAGES_OUTPUT_FRAME_URL={output_frame_url}")
    dev_vars = target_dir / ".dev.vars"
    dev_vars.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(dev_vars, 0o600)


@dataclass
class EphemeralCelld:
    origin: str
    port: int
    workdir: Path
    log_path: Path
    proc: subprocess.Popen


def _find_celld_bin() -> str:
    env_bin = os.environ.get("CELLD_BIN", "").strip()
    if env_bin:
        p = Path(env_bin).expanduser()
        if p.is_file():
            return str(p)
        raise FileNotFoundError(f"CELLD_BIN points to missing file: {p}")
    which = shutil.which("celld")
    if which:
        return which
    fallback = Path.home() / ".local" / "bin" / "celld"
    if fallback.is_file():
        return str(fallback)
    raise FileNotFoundError(
        f"celld binary not found on PATH or at {fallback}. Install celld or set CELLD_BIN."
    )


@contextmanager
def ephemeral_celld(
    dist_dir: str | Path | None = None,
    port: int | None = None,
    startup_timeout_s: float = 25.0,
    keep_dir: bool = False,
    render_links: bool = False,
) -> Generator[EphemeralCelld, None, None]:
    """Start an isolated Pages server on a fresh loopback port and clean up on exit.

    Defaults to `ephemeral_workerd` (matching nteract/nteract#5840). Set `PAGES_RUNTIME=celld`
    (or `CELLD_BIN` when `workerd` is unavailable) only for legacy `.celld` reproduction.
    """
    runtime_pref = os.environ.get("PAGES_RUNTIME", "").strip().lower()
    if runtime_pref != "celld":
        from pages_harness.ephemeral_workerd import (
            _workerd_version_date,
            ephemeral_workerd,
            find_workerd_bin,
        )  # noqa: PLC0415

        use_workerd = runtime_pref == "workerd"
        if not use_workerd:
            try:
                wbin = find_workerd_bin(find_dist_dir(dist_dir))
                use_workerd = _workerd_version_date(wbin) >= "2026-12-01"
            except FileNotFoundError:
                use_workerd = False
        if use_workerd:
            with ephemeral_workerd(
                dist_dir=dist_dir,
                port=port,
                startup_timeout_s=startup_timeout_s,
                keep_dir=keep_dir,
                render_links=render_links,
            ) as srv:
                yield EphemeralCelld(
                    origin=srv.origin,
                    port=srv.port,
                    workdir=srv.workdir,
                    log_path=srv.log_path,
                    proc=srv.proc,
                )
            return

    src_dist = find_dist_dir(dist_dir)
    celld_bin = _find_celld_bin()

    chosen_port = port or _pick_free_port()
    origin = f"http://localhost:{chosen_port}"
    tmp_root = Path(tempfile.mkdtemp(prefix=f"pages-celld-{chosen_port}-"))
    dist_copy = tmp_root / "dist"
    dist_copy.mkdir(parents=True, exist_ok=True)
    log_path = tmp_root / "celld.log"

    want_render_links = render_links or os.environ.get("PAGES_RENDER_LINKS", "").lower() in (
        "1",
        "true",
        "yes",
    )
    frame_srv: ThreadingHTTPServer | None = None
    output_frame_url: str | None = None
    if want_render_links:
        frame_srv, _, output_frame_url = _start_local_output_frame(src_dist, origin)

    for entry in src_dist.iterdir():
        if entry.name in (".celld", ".dev.vars"):
            continue
        dst = dist_copy / entry.name
        if entry.is_dir():
            shutil.copytree(entry, dst)
        elif entry.name == "wrangler.json":
            # Strip Cloudflare-deploy-only keys unsupported by local `celld dev`
            # (present in official GitHub Release tarballs like pages-<build_id>.tar.gz).
            import json as _json

            cfg = _json.loads(entry.read_text("utf-8"))
            cfg.setdefault("name", "nteract-pages-next")
            for unsupported in ("observability", "preview_urls"):
                cfg.pop(unsupported, None)
            if want_render_links:
                cfg.setdefault("vars", {})["PAGES_RENDER_LINKS"] = "true"
            if output_frame_url:
                cfg.setdefault("vars", {})["PAGES_OUTPUT_FRAME_URL"] = output_frame_url
            cfg.setdefault(
                "d1_databases",
                [
                    {
                        "binding": "DB",
                        "database_name": "pages-next-auth",
                        "database_id": "pages-next-auth",
                    },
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
            dst.write_text(_json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        else:
            shutil.copy2(entry, dst)
    _write_dev_vars(
        dist_copy, origin, render_links=want_render_links, output_frame_url=output_frame_url
    )

    env = dict(os.environ)
    env.setdefault("RUST_LOG", "warn")
    log_file = log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            celld_bin,
            "dev",
            str(dist_copy),
            "--host",
            "127.0.0.1",
            "--port",
            str(chosen_port),
            "--no-watch",
            "--clean",
        ],
        stdout=log_file,
        stderr=subprocess.STDOUT,
        env=env,
    )

    try:
        deadline = time.monotonic() + startup_timeout_s
        health_url = f"{origin}/health"
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                log_file.flush()
                tail = log_path.read_text("utf-8", errors="replace")[-1500:]
                raise RuntimeError(f"celld exited early (code {proc.returncode}):\n{tail}")
            try:
                with urllib.request.urlopen(health_url, timeout=1.5) as resp:
                    if resp.status == 200:
                        break
            except (urllib.error.URLError, TimeoutError, OSError):
                time.sleep(0.2)
        else:
            log_file.flush()
            tail = log_path.read_text("utf-8", errors="replace")[-1500:]
            raise TimeoutError(
                f"celld did not become healthy at {health_url} within {startup_timeout_s}s:\n{tail}"
            )

        yield EphemeralCelld(
            origin=origin,
            port=chosen_port,
            workdir=tmp_root,
            log_path=log_path,
            proc=proc,
        )
    finally:
        if frame_srv is not None:
            frame_srv.shutdown()
            frame_srv.server_close()
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        log_file.close()
        if not keep_dir:
            shutil.rmtree(tmp_root, ignore_errors=True)


def create_sandbox_project(mcp, title: str = "Workspace") -> str:
    """Create a fresh Project inside the ephemeral celld instance and return its project_id."""
    res, err, _ = mcp.call(
        "manage_project",
        {"action": "create", "title": title, "nonce": f"proj-{uuid.uuid4().hex[:12]}"},
    )
    if err or not isinstance(res, dict) or not res.get("project_id"):
        raise RuntimeError(f"Failed to create sandbox project: {res}")
    return str(res["project_id"])
