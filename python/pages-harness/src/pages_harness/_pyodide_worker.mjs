#!/usr/bin/env node
/**
 * Persistent Pyodide Node worker for `pages_harness.pyodide_repl`.
 *
 * When `@nteract/pyodide-runtime` (`packages/pyodide-runtime`) is built in the
 * workspace, this worker boots the exact same pinned IPython runtime
 * (`runtime/session.py` + hash-verified `.scratch/packages` + `dist/bootstrap.json`
 * + `src/execution-result.ts` `validateExecutionResult`) used by nteract cloud
 * and `workerd`, while bridging Page dataset mounts and synchronous host RPC
 * (`MontyExtension`) into `shell.user_ns`.
 *
 * When installed standalone outside the `nteract` monorepo without built
 * `@nteract/pyodide-runtime` assets, it falls back to a self-contained Pyodide
 * REPL over line-delimited JSON on stdin/stdout.
 *
 * All Pyodide/loader chatter is routed to stderr so stdout remains strict NDJSON.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const RPC_IN_FD = process.env.PYODIDE_RPC_IN_FD ? Number(process.env.PYODIDE_RPC_IN_FD) : null;
const RPC_OUT_FD = process.env.PYODIDE_RPC_OUT_FD ? Number(process.env.PYODIDE_RPC_OUT_FD) : null;

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error("Short write on Pyodide host RPC pipe");
    offset += written;
  }
}

let rpcRemainder = Buffer.alloc(0);

function readLineSync(fd) {
  const scratch = Buffer.allocUnsafe(65536);
  while (true) {
    const nl = rpcRemainder.indexOf(0x0a);
    if (nl !== -1) {
      const line = rpcRemainder.subarray(0, nl).toString("utf8");
      rpcRemainder = rpcRemainder.subarray(nl + 1);
      return line;
    }
    const n = readSync(fd, scratch, 0, scratch.length, null);
    if (n <= 0) {
      throw new Error("Host RPC pipe closed unexpectedly");
    }
    rpcRemainder = Buffer.concat([rpcRemainder, scratch.subarray(0, n)]);
  }
}

function hostRpcSync(fnName, argsJson, kwargsJson) {
  if (RPC_IN_FD === null || RPC_OUT_FD === null) {
    throw new Error("Host RPC bridge is not configured for this Pyodide worker");
  }
  const req = JSON.stringify({
    fn: String(fnName),
    args: JSON.parse(String(argsJson || "[]")),
    kwargs: JSON.parse(String(kwargsJson || "{}")),
  });
  writeAllSync(RPC_OUT_FD, Buffer.from(req + "\n", "utf8"));
  return readLineSync(RPC_IN_FD);
}

// Route console.log to stderr so stdout is strictly protocol NDJSON.
const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};
console.log = (...args) => {
  process.stderr.write(args.map(String).join(" ") + "\n");
};
console.info = console.log;
console.warn = (...args) => {
  process.stderr.write(args.map(String).join(" ") + "\n");
};

function findPyodideRuntimeDir(explicitDir) {
  const candidates = [];
  if (explicitDir) candidates.push(explicitDir);
  if (process.env.PYODIDE_RUNTIME_DIR) candidates.push(process.env.PYODIDE_RUNTIME_DIR);
  const home = homedir();
  const cwd = process.cwd();
  const workerDir = dirname(fileURLToPath(import.meta.url));
  const ancestorRoot = resolve(workerDir, "..", "..", "..", "..");
  candidates.push(
    join(ancestorRoot, "packages/pyodide-runtime"),
    join(cwd, "packages/pyodide-runtime"),
    join(cwd, "../nteract/packages/pyodide-runtime"),
    join(home, "projects/nteract/packages/pyodide-runtime"),
  );
  for (const cand of candidates) {
    const abs = resolve(cand);
    if (
      existsSync(join(abs, "runtime/session.py")) &&
      existsSync(join(abs, "dist/packages.json")) &&
      existsSync(join(abs, "dist/bootstrap.json")) &&
      existsSync(join(abs, ".scratch/packages"))
    ) {
      return abs;
    }
  }
  return null;
}

async function importPyodide(runtimeDir) {
  const candidates = [];
  if (process.env.PYODIDE_MODULE_PATH) {
    candidates.push(process.env.PYODIDE_MODULE_PATH);
  }
  if (runtimeDir) {
    candidates.push(join(runtimeDir, "node_modules/pyodide/pyodide.mjs"));
  }
  const home = homedir();
  const cwd = process.cwd();
  const workerDir = dirname(fileURLToPath(import.meta.url));
  const ancestorRoot = resolve(workerDir, "..", "..", "..", "..");
  if (
    existsSync(join(ancestorRoot, "packages/pyodide-runtime")) &&
    existsSync(join(ancestorRoot, "pyproject.toml"))
  ) {
    candidates.push(
      join(ancestorRoot, "packages/pyodide-runtime/node_modules/pyodide/pyodide.mjs"),
      join(ancestorRoot, "node_modules/pyodide/pyodide.mjs"),
    );
  }
  candidates.push(
    join(cwd, "packages/pyodide-runtime/node_modules/pyodide/pyodide.mjs"),
    join(cwd, "node_modules/pyodide/pyodide.mjs"),
    join(cwd, "../nteract/packages/pyodide-runtime/node_modules/pyodide/pyodide.mjs"),
    join(cwd, "../nteract/node_modules/pyodide/pyodide.mjs"),
    join(home, "projects/nteract/packages/pyodide-runtime/node_modules/pyodide/pyodide.mjs"),
    join(home, "projects/nteract/node_modules/pyodide/pyodide.mjs"),
  );
  for (const cand of candidates) {
    const abs = resolve(cand);
    if (existsSync(abs)) {
      const mod = await import(pathToFileURL(abs).href);
      return { loadPyodide: mod.loadPyodide, indexURL: dirname(abs) + "/" };
    }
  }
  const mod = await import("pyodide");
  return { loadPyodide: mod.loadPyodide, indexURL: undefined };
}

/**
 * Harness helper setup injected into `@nteract/pyodide-runtime`'s `NotebookShell`
 * (`shell.user_ns` + `shell.display_formatter`). Runs outside `evaluate()` so
 * `shell.execution_count` stays at 1 for the first user cell.
 */
const IPYTHON_HARNESS_SETUP_PY = `
def _pages_harness_install(sources_json, host_fns_json, host_rpc_fn=None):
    import base64
    import csv
    import json
    import math
    import os
    from pathlib import Path
    from IPython.core.formatters import BaseFormatter
    from IPython.display import display as ipython_display

    os.makedirs("/home/pyodide/data", exist_ok=True)
    os.chdir("/home/pyodide")

    sources = json.loads(sources_json)

    def list_sources():
        return sorted(sources.keys())

    def source_schema(source_id):
        info = sources.get(source_id)
        if info is None:
            raise KeyError(
                f"Unknown source_id {source_id!r}. Available: {sorted(sources.keys())}"
            )
        path = info["guest_path"]
        ext = info["ext"]
        if ext == ".parquet":
            import pyarrow.parquet as pq
            pf = pq.ParquetFile(path)
            schema = pf.schema_arrow
            return {
                "source_id": source_id,
                "path": path,
                "format": "parquet",
                "rows": int(pf.metadata.num_rows),
                "columns": [{"name": f.name, "type": str(f.type)} for f in schema],
            }
        if ext == ".csv":
            with open(path, newline="", encoding="utf-8") as fh:
                reader = csv.reader(fh)
                header = next(reader, [])
                nrows = sum(1 for _ in reader)
            return {
                "source_id": source_id,
                "path": path,
                "format": "csv",
                "rows": nrows,
                "columns": [{"name": c, "type": "string"} for c in header],
            }
        return {
            "source_id": source_id,
            "path": path,
            "format": ext.lstrip("."),
            "bytes": Path(path).stat().st_size,
        }

    def _to_jsonable(val, depth=0):
        if depth > 6:
            return None
        if val is None or isinstance(val, (bool, int, str)):
            return val
        if isinstance(val, float):
            return val if math.isfinite(val) else None
        if hasattr(val, "item") and callable(val.item):
            try:
                return _to_jsonable(val.item(), depth + 1)
            except Exception:
                return None
        if isinstance(val, (list, tuple)):
            if len(val) > 500:
                return None
            out = []
            for item in val:
                conv = _to_jsonable(item, depth + 1)
                if conv is None and item is not None:
                    return None
                out.append(conv)
            return out
        if isinstance(val, dict):
            if len(val) > 500:
                return None
            out = {}
            for k, v in val.items():
                if not isinstance(k, (str, int, float, bool)):
                    return None
                conv = _to_jsonable(v, depth + 1)
                if conv is None and v is not None:
                    return None
                out[str(k)] = conv
            return out
        return None

    def _sniff_raster(raw, target_mime):
        if not isinstance(raw, (bytes, bytearray)):
            return None
        b = bytes(raw)
        if target_mime == "image/png" and b.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
            return base64.b64encode(b).decode("ascii")
        if target_mime == "image/jpeg" and b.startswith(b"\\xff\\xd8"):
            return base64.b64encode(b).decode("ascii")
        if target_mime == "image/webp" and len(b) >= 12 and b[:4] == b"RIFF" and b[8:12] == b"WEBP":
            return base64.b64encode(b).decode("ascii")
        return None

    from traitlets import Unicode as _Unicode

    class _JsonValueFormatter(BaseFormatter):
        format_type = _Unicode("application/json")
        _return_type = (dict, list, int, float, bool)

        def __call__(self, obj):
            if not self.enabled or isinstance(obj, (str, bytes, bytearray)):
                return None
            if isinstance(obj, (dict, list, tuple, int, float, bool)):
                return _to_jsonable(obj)
            if hasattr(obj, "_repr_json_") and callable(obj._repr_json_):
                return obj._repr_json_()
            return None

    class _RasterBytesFormatter(BaseFormatter):
        _return_type = (bytes, str)

        def __init__(self, mime, base_formatter=None, **kwargs):
            super().__init__(**kwargs)
            self.format_type = mime
            self._base_formatter = base_formatter

        def __call__(self, obj):
            if not self.enabled:
                return None
            if isinstance(obj, (bytes, bytearray)):
                return _sniff_raster(obj, self.format_type)
            if self._base_formatter is not None:
                return self._base_formatter(obj)
            return None

    df = shell.display_formatter
    df.formatters["application/json"] = _JsonValueFormatter(parent=df)
    for mime in ("image/png", "image/jpeg", "image/webp"):
        df.formatters[mime] = _RasterBytesFormatter(
            mime, base_formatter=df.formatters.get(mime), parent=df
        )

    shell.user_ns["list_sources"] = list_sources
    shell.user_ns["source_schema"] = source_schema
    shell.user_ns["DATA_DIR"] = "/home/pyodide/data"
    shell.user_ns["display"] = ipython_display

    host_fns = json.loads(host_fns_json)
    if host_fns and host_rpc_fn is not None:
        def _make_proxy(fn_name):
            def _proxy(*args, **kwargs):
                raw = host_rpc_fn(
                    fn_name,
                    json.dumps(list(args), default=str),
                    json.dumps(kwargs, default=str),
                )
                resp = json.loads(raw)
                if not resp.get("ok"):
                    raise RuntimeError(resp.get("error") or f"Host function {fn_name} failed")
                return resp.get("result")
            _proxy.__name__ = fn_name
            return _proxy

        for fn_name in host_fns:
            shell.user_ns[fn_name] = _make_proxy(fn_name)
`;

/**
 * Standalone fallback Python bootstrap used only when `@nteract/pyodide-runtime`
 * is absent (out-of-repo wheel installs).
 */
const FALLBACK_BOOTSTRAP_PY = `
import ast
import base64
import io
import json
import os
import sys
import traceback
from pathlib import Path

os.makedirs("/home/pyodide/data", exist_ok=True)
os.chdir("/home/pyodide")

_PAGES_SOURCES = {}
_MAX_DISPLAYS = 32
_MAX_IMAGE_BYTES = 16 * 1024 * 1024
_MAX_TEXT_CHARS = 65536
_MAX_HTML_CHARS = 256 * 1024
_MAX_SVG_CHARS = 256 * 1024
_active_events = None
_active_display_count = 0
_active_image_bytes = 0


def list_sources():
    return sorted(_PAGES_SOURCES.keys())


def source_schema(source_id):
    info = _PAGES_SOURCES.get(source_id)
    if info is None:
        raise KeyError(
            f"Unknown source_id {source_id!r}. Available: {sorted(_PAGES_SOURCES.keys())}"
        )
    path = info["guest_path"]
    ext = info["ext"]
    if ext == ".parquet":
        import pyarrow.parquet as pq
        pf = pq.ParquetFile(path)
        schema = pf.schema_arrow
        return {
            "source_id": source_id,
            "path": path,
            "format": "parquet",
            "rows": int(pf.metadata.num_rows),
            "columns": [{"name": f.name, "type": str(f.type)} for f in schema],
        }
    if ext == ".csv":
        import csv
        with open(path, newline="", encoding="utf-8") as fh:
            reader = csv.reader(fh)
            header = next(reader, [])
            nrows = sum(1 for _ in reader)
        return {
            "source_id": source_id,
            "path": path,
            "format": "csv",
            "rows": nrows,
            "columns": [{"name": c, "type": "string"} for c in header],
        }
    return {
        "source_id": source_id,
        "path": path,
        "format": ext.lstrip("."),
        "bytes": Path(path).stat().st_size,
    }


def _is_jsonable(obj, depth=0):
    if depth > 6:
        return False
    if obj is None or isinstance(obj, (bool, int, float, str)):
        return True
    if isinstance(obj, list):
        return len(obj) <= 500 and all(_is_jsonable(x, depth + 1) for x in obj)
    if isinstance(obj, dict):
        return len(obj) <= 500 and all(
            isinstance(k, str) and _is_jsonable(v, depth + 1) for k, v in obj.items()
        )
    return False


def _sniff_raster_mime(raw):
    if raw.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
        return "image/png"
    if raw.startswith(b"\\xff\\xd8"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def _encode_image(val, mime=None):
    global _active_image_bytes
    if isinstance(val, (bytes, bytearray)):
        raw = bytes(val)
        detected = _sniff_raster_mime(raw)
        if detected is None:
            return None
        if mime is not None and detected != mime:
            return None
        if _active_image_bytes + len(raw) > _MAX_IMAGE_BYTES:
            return None
        _active_image_bytes += len(raw)
        return detected, base64.b64encode(raw).decode("ascii")
    if isinstance(val, str) and mime is not None:
        raw_str = val.strip()
        if raw_str.startswith("data:") and ";base64," in raw_str[:64]:
            raw_str = raw_str.split(";base64,", 1)[1]
        clean = "".join(raw_str.split())
        try:
            raw = base64.b64decode(clean, validate=True)
        except Exception:
            return None
        if _sniff_raster_mime(raw) != mime:
            return None
        if _active_image_bytes + len(raw) > _MAX_IMAGE_BYTES:
            return None
        _active_image_bytes += len(raw)
        return mime, clean
    return None


def _serialize_display(obj):
    data = {}
    if isinstance(obj, (bytes, bytearray)):
        encoded = _encode_image(bytes(obj))
        if encoded is not None:
            mime, b64 = encoded
            data[mime] = b64
            return data
    if hasattr(obj, "_repr_mimebundle_") and callable(obj._repr_mimebundle_):
        try:
            bundle = obj._repr_mimebundle_()
            if isinstance(bundle, tuple) and bundle:
                bundle = bundle[0]
            if isinstance(bundle, dict):
                for mime, val in bundle.items():
                    if not isinstance(mime, str):
                        continue
                    if mime in ("image/png", "image/jpeg", "image/webp"):
                        encoded = _encode_image(val, mime)
                        if encoded is not None:
                            data[encoded[0]] = encoded[1]
                    elif mime == "text/plain" and isinstance(val, str):
                        data[mime] = val[:_MAX_TEXT_CHARS]
                    elif mime == "text/html" and isinstance(val, str):
                        data[mime] = val[:_MAX_HTML_CHARS]
                    elif mime == "image/svg+xml" and isinstance(val, str):
                        data[mime] = val[:_MAX_SVG_CHARS]
                    elif mime == "application/json" and _is_jsonable(val):
                        data[mime] = json.loads(json.dumps(val))
        except Exception:
            pass
    for attr, mime in (
        ("_repr_png_", "image/png"),
        ("_repr_jpeg_", "image/jpeg"),
        ("_repr_svg_", "image/svg+xml"),
        ("_repr_html_", "text/html"),
    ):
        if mime in data:
            continue
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                val = fn()
            except Exception:
                continue
            if val is None:
                continue
            if mime in ("image/png", "image/jpeg"):
                encoded = _encode_image(val, mime)
                if encoded is not None:
                    data[encoded[0]] = encoded[1]
            elif isinstance(val, str):
                cap = _MAX_SVG_CHARS if mime == "image/svg+xml" else _MAX_HTML_CHARS
                data[mime] = val[:cap]
    if "text/plain" not in data:
        try:
            data["text/plain"] = repr(obj)[:_MAX_TEXT_CHARS]
        except Exception:
            data["text/plain"] = f"<{type(obj).__name__}>"
    if "application/json" not in data and _is_jsonable(obj):
        data["application/json"] = json.loads(json.dumps(obj))
    return data


def _display(*objs):
    global _active_display_count
    if _active_events is None:
        return
    for obj in objs:
        if _active_display_count >= _MAX_DISPLAYS:
            return
        data = _serialize_display(obj)
        if data:
            _active_display_count += 1
            _active_events.append({"type": "display_data", "data": data})


class _OrderedStream(io.TextIOBase):
    def __init__(self, name, events):
        self._name = name
        self._events = events

    @property
    def encoding(self):
        return "utf-8"

    @property
    def errors(self):
        return "replace"

    def writable(self):
        return True

    def write(self, s):
        if not s:
            return 0
        text = str(s)
        if (
            self._events
            and self._events[-1]["type"] == "stream"
            and self._events[-1]["name"] == self._name
        ):
            self._events[-1]["text"] += text
        else:
            self._events.append({"type": "stream", "name": self._name, "text": text})
        return len(text)

    def flush(self):
        return None


_USER_NS = {
    "__name__": "__main__",
    "__builtins__": __builtins__,
    "list_sources": list_sources,
    "source_schema": source_schema,
    "DATA_DIR": "/home/pyodide/data",
    "display": _display,
}


def _register_host_functions(names):
    for fn_name in names:
        def _make_proxy(_name):
            def _proxy(*args, **kwargs):
                raw = _HOST_RPC_SYNC(
                    _name,
                    json.dumps(list(args), default=str),
                    json.dumps(kwargs, default=str),
                )
                resp = json.loads(raw)
                if not resp.get("ok"):
                    raise RuntimeError(resp.get("error") or f"Host function {_name} failed")
                return resp.get("result")
            _proxy.__name__ = _name
            return _proxy
        _USER_NS[fn_name] = _make_proxy(fn_name)


def _exec_cell(code):
    global _active_events, _active_display_count, _active_image_bytes
    events = []
    _active_events = events
    _active_display_count = 0
    _active_image_bytes = 0
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout = _OrderedStream("stdout", events)
    sys.stderr = _OrderedStream("stderr", events)
    status = "done"
    result_repr = None
    result_json = None
    ename = None
    evalue = None
    tb_lines = None
    try:
        tree = ast.parse(code, "<pyodide-cell>", "exec")
        suppress = code.rstrip().endswith(";")
        last_expr = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not suppress:
            last_expr = tree.body.pop()
        if tree.body:
            exec(compile(tree, "<pyodide-cell>", "exec"), _USER_NS)
        if last_expr is not None:
            val = eval(compile(ast.Expression(last_expr.value), "<pyodide-cell>", "eval"), _USER_NS)
            if val is not None:
                result_repr = repr(val)[:_MAX_TEXT_CHARS]
                if _is_jsonable(val):
                    result_json = json.loads(json.dumps(val))
    except BaseException as exc:
        status = "error"
        ename = type(exc).__name__
        evalue = str(exc)
        tb_lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
    finally:
        sys.stdout, sys.stderr = old_out, old_err
        if "matplotlib.pyplot" in sys.modules:
            try:
                import matplotlib.pyplot as plt
                for num in list(plt.get_fignums()):
                    fig = plt.figure(num)
                    try:
                        if _active_display_count >= _MAX_DISPLAYS:
                            continue
                        buf = io.BytesIO()
                        fig.savefig(buf, format="png", bbox_inches="tight", dpi=110)
                        encoded = _encode_image(buf.getvalue(), "image/png")
                        if encoded is not None:
                            _active_display_count += 1
                            events.append({"type": "display_data", "data": {encoded[0]: encoded[1]}})
                    finally:
                        plt.close(fig)
            except Exception:
                pass
        _active_events = None
        _active_display_count = 0
        _active_image_bytes = 0

    return json.dumps({
        "status": status,
        "events": events,
        "result_repr": result_repr,
        "result_json": result_json,
        "ename": ename,
        "evalue": evalue,
        "traceback": tb_lines,
    })
`;

let pyodide = null;
let pyodideVersion = "unknown";
let engine = "fallback";
let evaluateFn = null;
let validateExecutionResultFn = null;
let cellCounter = 0;

async function handleInit(msg) {
  const runtimeDir = msg.use_fallback ? null : findPyodideRuntimeDir(msg.pyodide_runtime_dir);
  const { loadPyodide, indexURL } = await importPyodide(runtimeDir);
  const cacheDir =
    msg.cache_dir ||
    process.env.PYODIDE_CACHE_DIR ||
    join(homedir(), ".cache/pages-harness/pyodide");
  mkdirSync(cacheDir, { recursive: true });

  const opts = {
    packageCacheDir: cacheDir,
    stdout: () => {},
    stderr: () => {},
  };
  if (indexURL) opts.indexURL = indexURL;
  pyodide = await loadPyodide(opts);
  pyodideVersion = pyodide.version || "unknown";

  const sourceMeta = {};
  pyodide.FS.mkdirTree("/home/pyodide/data");
  for (const src of msg.sources || []) {
    const guestPath = `/home/pyodide/data/${src.source_id}${src.ext}`;
    const raw = readFileSync(src.path);
    pyodide.FS.writeFile(guestPath, new Uint8Array(raw));
    sourceMeta[src.source_id] = {
      guest_path: guestPath,
      ext: src.ext,
      media_type: src.media_type,
    };
  }
  const hostFunctions = Array.isArray(msg.host_functions) ? msg.host_functions : [];

  if (runtimeDir) {
    // Boot `@nteract/pyodide-runtime`'s exact pinned IPython session.
    const packages = JSON.parse(readFileSync(join(runtimeDir, "dist/packages.json"), "utf8"));
    for (const pkg of packages) {
      const bytes = readFileSync(join(runtimeDir, ".scratch/packages", pkg.filename));
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (pkg.sha256 && hash !== pkg.sha256) {
        throw new Error(`Pinned package hash mismatch: ${pkg.name || pkg.filename}`);
      }
      pyodide.unpackArchive(new Uint8Array(bytes), "zip", {
        extractDir: "/packages/site-packages",
      });
    }
    pyodide.FS.mkdirTree("/packages/site-packages/nteract_kernel_launcher");
    const bootstrap = JSON.parse(readFileSync(join(runtimeDir, "dist/bootstrap.json"), "utf8"));
    for (const [name, contents] of Object.entries(bootstrap)) {
      pyodide.FS.writeFile(`/packages/site-packages/nteract_kernel_launcher/${name}`, contents);
    }
    pyodide.runPython(
      "import sys, os; sys.path.insert(0, '/packages/site-packages'); " +
        "os.environ['LD_LIBRARY_PATH'] = '/packages/site-packages'; os.environ['MPLBACKEND'] = 'Agg'",
    );
    pyodide.runPython(readFileSync(join(runtimeDir, "runtime/session.py"), "utf8"));
    pyodide.runPython(IPYTHON_HARNESS_SETUP_PY);
    const installFn = pyodide.globals.get("_pages_harness_install");
    try {
      installFn(
        JSON.stringify(sourceMeta),
        JSON.stringify(hostFunctions),
        hostFunctions.length > 0 ? hostRpcSync : null,
      );
    } finally {
      installFn.destroy();
    }
    evaluateFn = pyodide.globals.get("evaluate");
    try {
      const validatorMod = await import(
        pathToFileURL(join(runtimeDir, "src/execution-result.ts")).href
      );
      validateExecutionResultFn = validatorMod.validateExecutionResult;
    } catch {
      validateExecutionResultFn = null;
    }
    engine = "ipython";
  } else {
    const preload = Array.isArray(msg.preload) ? msg.preload : ["numpy", "pandas", "pyarrow"];
    if (preload.length > 0) {
      await pyodide.loadPackage(preload);
    }
    pyodide.runPython(FALLBACK_BOOTSTRAP_PY);
    pyodide.globals.set("_INIT_SOURCES_JSON", JSON.stringify(sourceMeta));
    pyodide.runPython("_PAGES_SOURCES.update(json.loads(_INIT_SOURCES_JSON))");
    if (hostFunctions.length > 0) {
      pyodide.globals.set("_HOST_RPC_SYNC", hostRpcSync);
      pyodide.globals.set("_INIT_HOST_FNS_JSON", JSON.stringify(hostFunctions));
      pyodide.runPython("_register_host_functions(json.loads(_INIT_HOST_FNS_JSON))");
    }
    engine = "fallback";
  }

  const pyVer = pyodide.runPython("import sys; sys.version.split()[0]");
  send({
    ok: true,
    engine,
    pyodide_version: pyodideVersion,
    python_version: pyVer,
  });
}

async function handleExec(msg) {
  if (!pyodide) {
    send({ ok: false, error: "Worker not initialized" });
    return;
  }
  const code = String(msg.code ?? "");
  if (engine === "ipython" && evaluateFn) {
    const seq = ++cellCounter;
    const executionId = String(msg.execution_id || `exec-${seq}`);
    const cellId = String(msg.cell_id || `cell-${seq}`);
    const sourceHash = "sha256:" + createHash("sha256").update(code).digest("hex");
    const pending = evaluateFn(code, executionId, cellId);
    let rawJson;
    try {
      rawJson = await pending;
    } finally {
      pending.destroy();
    }
    const parsed = JSON.parse(rawJson);
    const validated = validateExecutionResultFn
      ? validateExecutionResultFn(parsed, executionId, { cellId, sourceHash })
      : parsed;
    send({ ok: true, engine: "ipython", result: validated });
    return;
  }

  try {
    await pyodide.loadPackagesFromImports(code);
  } catch {
    // Let Python raise ModuleNotFoundError naturally if a package is absent.
  }
  pyodide.globals.set("_CELL_CODE", code);
  const rawJson = pyodide.runPython("_exec_cell(_CELL_CODE)");
  send({ ok: true, engine: "fallback", result: JSON.parse(rawJson) });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    if (msg.op === "init") {
      await handleInit(msg);
    } else if (msg.op === "exec") {
      await handleExec(msg);
    } else if (msg.op === "quit") {
      process.exit(0);
    } else {
      send({ ok: false, error: `Unknown op: ${msg.op}` });
    }
  } catch (err) {
    send({ ok: false, error: String(err?.stack || err) });
  }
});
