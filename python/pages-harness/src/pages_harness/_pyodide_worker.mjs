#!/usr/bin/env node
/**
 * Persistent jailed Pyodide worker for `pages_harness.pyodide_repl`.
 *
 * Mirrors nteract's `@nteract/pyodide-runtime` execution semantics (Emscripten
 * MEMFS-only dataset mounting, persistent namespace, trailing-expression
 * execute_result, automatic Matplotlib PNG capture, structured tracebacks)
 * over line-delimited JSON on stdin/stdout.
 *
 * All Pyodide/loader chatter is routed to stderr so stdout remains strict NDJSON.
 */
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

async function importPyodide() {
  const candidates = [];
  if (process.env.PYODIDE_MODULE_PATH) {
    candidates.push(process.env.PYODIDE_MODULE_PATH);
  }
  const home = homedir();
  const cwd = process.cwd();
  const workerDir = dirname(fileURLToPath(import.meta.url));
  const ancestorRoot = resolve(workerDir, "..", "..", "..", "..");
  if (existsSync(join(ancestorRoot, "packages/pyodide-runtime")) && existsSync(join(ancestorRoot, "pyproject.toml"))) {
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

const BOOTSTRAP_PY = `
import ast
import base64
import io
import json
import os
import sys
import traceback
from contextlib import redirect_stdout, redirect_stderr

os.makedirs("/home/pyodide/data", exist_ok=True)
os.chdir("/home/pyodide")
os.environ["MPLBACKEND"] = "Agg"
os.environ["DATA_DIR"] = "/home/pyodide/data"

_PAGES_SOURCES = {}
_PAGES_NS = {}

def list_sources():
    return sorted(_PAGES_SOURCES.keys())

def source_schema(source_id):
    info = _PAGES_SOURCES.get(source_id)
    if info is None:
        raise KeyError(f"Unknown source_id {source_id!r}. Available: {list_sources()}")
    path = info["guest_path"]
    ext = info["ext"]
    if ext == ".parquet":
        import pyarrow.parquet as pq
        pf = pq.ParquetFile(path)
        return {
            "source_id": source_id,
            "media_type": info["media_type"],
            "rows": int(pf.metadata.num_rows),
            "columns": [f.name for f in pf.schema_arrow],
            "path": path,
        }
    if ext == ".csv":
        import csv
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            reader = csv.reader(f)
            header = next(reader, [])
            nrows = sum(1 for _ in reader)
        return {
            "source_id": source_id,
            "media_type": info["media_type"],
            "rows": nrows,
            "columns": header,
            "path": path,
        }
    return {
        "source_id": source_id,
        "media_type": info["media_type"],
        "path": path,
    }

_PAGES_NS["list_sources"] = list_sources
_PAGES_NS["source_schema"] = source_schema

def _register_host_functions(names):
    for _fn_name in names:
        def _make_wrapper(_name=_fn_name):
            def _wrapped(*args, **kwargs):
                raw = _HOST_RPC_SYNC(_name, json.dumps(list(args)), json.dumps(kwargs))
                resp = json.loads(raw)
                if not resp.get("ok"):
                    ename = resp.get("ename") or "HostRpcError"
                    evalue = resp.get("evalue") or "Unknown host RPC error"
                    raise RuntimeError(f"{ename}: {evalue}")
                return resp.get("result")
            _wrapped.__name__ = _name
            return _wrapped
        _PAGES_NS[_fn_name] = _make_wrapper()

def _try_json(val):
    if val is None:
        return None
    if isinstance(val, (bool, int, float, str, list, dict)):
        try:
            # Deep-snapshot at call time so later mutations cannot alter emitted displays.
            return json.loads(json.dumps(val, allow_nan=False))
        except Exception:
            return None
    return None

_MAX_DISPLAYS = 16
_MAX_IMAGE_BYTES = 8 * 1024 * 1024
_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
_MAX_STREAM_CHARS = 16000
_IMAGE_MIMES = ("image/png", "image/jpeg", "image/webp")
_TEXT_MIMES = ("text/llm+plain", "text/markdown", "text/plain")
_active_events = None
_active_display_count = 0
_active_image_bytes = 0

class _OrderedStream:
    def __init__(self, name, events):
        self._name = name
        self._events = events
        self._written = 0
        self._truncated = False

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        if not s:
            return 0
        if self._truncated:
            return len(s)
        room = _MAX_STREAM_CHARS - self._written
        if len(s) > room:
            chunk = s[: max(0, room)] + "\\n...[truncated]"
            self._truncated = True
        else:
            chunk = s
        self._written += len(s)
        if self._events and self._events[-1]["type"] == "stream" and self._events[-1]["name"] == self._name:
            self._events[-1]["text"] += chunk
        else:
            self._events.append({"type": "stream", "name": self._name, "text": chunk})
        return len(s)

    def flush(self):
        pass

    def isatty(self):
        return False

def _sniff_image_mime(raw):
    if raw.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
        return "image/png"
    if raw.startswith(b"\\xff\\xd8\\xff"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None

def _encode_image(raw, fallback_mime):
    global _active_image_bytes
    if isinstance(raw, (bytes, bytearray, memoryview)):
        data = bytes(raw)
        if not data:
            return None
        if len(data) > _MAX_IMAGE_BYTES or _active_image_bytes + len(data) > _MAX_TOTAL_IMAGE_BYTES:
            return ("text/plain", f"[image omitted: {len(data)} bytes exceeds capture cap]")
        mime = _sniff_image_mime(data) or fallback_mime
        _active_image_bytes += len(data)
        return (mime, base64.b64encode(data).decode("ascii"))
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("data:") and ";base64," in text[:64]:
            text = text.split(";base64,", 1)[1]
        clean = "".join(text.split())
        if not clean:
            return None
        try:
            decoded = base64.b64decode(clean, validate=True)
        except Exception:
            return None
        if len(decoded) > _MAX_IMAGE_BYTES or _active_image_bytes + len(decoded) > _MAX_TOTAL_IMAGE_BYTES:
            return ("text/plain", f"[image omitted: {len(decoded)} bytes exceeds capture cap]")
        mime = _sniff_image_mime(decoded)
        if mime is None:
            return None
        _active_image_bytes += len(decoded)
        return (mime, clean)
    return None

def _resolve_mpl_figure(obj):
    if callable(getattr(obj, "get_figure", None)):
        try:
            cand = obj.get_figure(root=True)
        except TypeError:
            cand = obj.get_figure()
        if cand is not None and callable(getattr(cand, "savefig", None)):
            return cand
    inner = getattr(obj, "figure", None)
    if inner is not None and callable(getattr(inner, "savefig", None)):
        return inner
    if callable(getattr(obj, "savefig", None)):
        return obj
    return None

def _figure_to_display(fig):
    buf = io.BytesIO()
    fig.savefig(buf, format="png", bbox_inches="tight")
    raw = buf.getvalue()
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is not None:
        try:
            plt.close(fig)
        except Exception:
            pass
    encoded = _encode_image(raw, "image/png")
    if encoded is None:
        return None
    return {encoded[0]: {"inline": encoded[1]}}

def _serialize_display(obj):
    if isinstance(obj, (bytes, bytearray, memoryview)):
        raw = bytes(obj)
        mime = _sniff_image_mime(raw)
        if mime is not None:
            encoded = _encode_image(raw, mime)
            if encoded is not None:
                return {encoded[0]: {"inline": encoded[1]}}

    fig = _resolve_mpl_figure(obj)
    if fig is not None:
        out = _figure_to_display(fig)
        if out is not None:
            return out

    if callable(getattr(obj, "_repr_mimebundle_", None)):
        try:
            bundle = obj._repr_mimebundle_()
            if isinstance(bundle, tuple) and bundle:
                bundle = bundle[0]
            if isinstance(bundle, dict):
                data = {}
                for mime in _IMAGE_MIMES:
                    if mime in bundle and bundle[mime] is not None:
                        encoded = _encode_image(bundle[mime], mime)
                        if encoded is not None:
                            data[encoded[0]] = {"inline": encoded[1]}
                for mime in _TEXT_MIMES:
                    if isinstance(bundle.get(mime), str):
                        data[mime] = {"inline": bundle[mime][:16000]}
                if "application/json" in bundle:
                    j = _try_json(bundle["application/json"])
                    if j is not None:
                        data["application/json"] = {"inline": j}
                if data:
                    return data
        except Exception:
            pass

    for attr, mime in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg")):
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                encoded = _encode_image(fn(), mime)
                if encoded is not None:
                    return {encoded[0]: {"inline": encoded[1]}}
            except Exception:
                pass

    data = {"text/plain": {"inline": repr(obj)[:16000]}}
    j = _try_json(obj)
    if j is not None:
        data["application/json"] = {"inline": j}
    return data

def display(*objs):
    global _active_display_count
    if _active_events is None:
        return
    for obj in objs:
        if _active_display_count >= _MAX_DISPLAYS:
            return
        _active_display_count += 1
        _active_events.append({"type": "display_data", "data": _serialize_display(obj)})

_PAGES_NS["display"] = display

def _exec_cell(code):
    global _active_events, _active_display_count, _active_image_bytes
    events = []
    out_stream = _OrderedStream("stdout", events)
    err_stream = _OrderedStream("stderr", events)
    status = "done"
    result_repr = None
    result_json = None
    ename = None
    evalue = None
    tb_lines = None
    _active_events = events
    _active_display_count = 0
    _active_image_bytes = 0

    try:
        tree = ast.parse(code, "<cell>", "exec")
        suppress = code.rstrip().endswith(";")
        last_expr = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not suppress:
            last_expr = ast.Expression(tree.body.pop().value)
            ast.fix_missing_locations(last_expr)

        with redirect_stdout(out_stream), redirect_stderr(err_stream):
            if tree.body:
                exec(compile(tree, "<cell>", "exec"), _PAGES_NS)
            if last_expr is not None:
                val = eval(compile(last_expr, "<cell>", "eval"), _PAGES_NS)
                if val is not None:
                    _PAGES_NS["_"] = val
                    result_repr = repr(val)
                    result_json = _try_json(val)
    except Exception as exc:
        status = "error"
        ename = type(exc).__name__
        evalue = str(exc)
        tb_lines = traceback.format_exception(type(exc), exc, exc.__traceback__)
    finally:
        # Automatic inline Matplotlib flush (matches nteract pyodide-runtime session.py)
        if "matplotlib.pyplot" in sys.modules:
            try:
                plt = sys.modules["matplotlib.pyplot"]
                for num in list(plt.get_fignums()):
                    if _active_display_count >= _MAX_DISPLAYS:
                        break
                    fig = plt.figure(num)
                    out = _figure_to_display(fig)
                    if out is not None:
                        _active_display_count += 1
                        events.append({"type": "display_data", "data": out})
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

async function handleInit(msg) {
  const { loadPyodide, indexURL } = await importPyodide();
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

  const preload = Array.isArray(msg.preload) ? msg.preload : ["numpy", "pandas", "pyarrow"];
  if (preload.length > 0) {
    await pyodide.loadPackage(preload);
  }

  pyodide.FS.mkdirTree("/home/pyodide/data");
  pyodide.runPython(BOOTSTRAP_PY);

  const sourceMeta = {};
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
  pyodide.globals.set("_INIT_SOURCES_JSON", JSON.stringify(sourceMeta));
  pyodide.runPython("_PAGES_SOURCES.update(json.loads(_INIT_SOURCES_JSON))");

  const hostFunctions = Array.isArray(msg.host_functions) ? msg.host_functions : [];
  if (hostFunctions.length > 0) {
    pyodide.globals.set("_HOST_RPC_SYNC", hostRpcSync);
    pyodide.globals.set("_INIT_HOST_FNS_JSON", JSON.stringify(hostFunctions));
    pyodide.runPython("_register_host_functions(json.loads(_INIT_HOST_FNS_JSON))");
  }

  const pyVer = pyodide.runPython("sys.version.split()[0]");
  send({ ok: true, pyodide_version: pyodideVersion, python_version: pyVer });
}

async function handleExec(msg) {
  if (!pyodide) {
    send({ ok: false, error: "Worker not initialized" });
    return;
  }
  const code = String(msg.code ?? "");
  try {
    await pyodide.loadPackagesFromImports(code);
  } catch {
    // Let Python raise ModuleNotFoundError naturally if a package is absent.
  }
  pyodide.globals.set("_CELL_CODE", code);
  const rawJson = pyodide.runPython("_exec_cell(_CELL_CODE)");
  send({ ok: true, result: JSON.parse(rawJson) });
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
