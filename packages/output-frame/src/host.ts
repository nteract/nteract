import { exposeFile, type FileDescriptor } from "./byte-source.ts";
import { createReadBudget, type ReadBudget } from "./read-budget.ts";
import { filter, from, fromEvent, Subscription, timer } from "rxjs";
import {
  answerTransition,
  BOOT_FAILED_MESSAGE,
  BOOT_FAILURE,
  BOOT_MESSAGE,
  BOOT_TIMEOUT_MS,
  connectMessageType,
  dataTransition,
  outputTransition,
  startupFailure,
  type OutputEvent,
} from "./lifecycle.ts";
import { DATA_NAME, MAX_DATA_NAMES, bufferNames } from "./data.ts";
import { createWholeFiles } from "./whole-file-total.ts";
import { preparePayload, type WidgetPayload } from "./payload.ts";
import { normalizeHostContext } from "./context.ts";
import { validTooltip } from "./tooltip.ts";
import type {
  DataInput,
  ModuleOutput,
  OutputHandle,
  OutputOptions,
  OutputSnapshot,
  OutputState,
} from "./types.ts";

export { readHostContext, OUTPUT_STYLE_VARIABLES } from "./context.ts";
export { computeTooltipPosition, validTooltip } from "./tooltip.ts";
export type * from "./types.ts";

const MAX_DATA_BYTES = 5 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
// The largest rasterizer module text a snapshot request carries, in UTF-8 bytes.
const MAX_RASTERIZER_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_DIM = 10_000;
const MAX_SNAPSHOT_PIXELS = 25_000_000;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_HEADER = [0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function validSnapshot(value: unknown): OutputSnapshot | null {
  if (!record(value)) return null;
  const { bytes, width, height } = value;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 24 ||
    bytes.byteLength > MAX_SNAPSHOT_BYTES
  )
    return null;
  for (let i = 0; i < PNG_MAGIC.length; i++) if (bytes[i] !== PNG_MAGIC[i]) return null;
  for (let i = 0; i < IHDR_HEADER.length; i++) if (bytes[8 + i] !== IHDR_HEADER[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrWidth = view.getUint32(16, false);
  const ihdrHeight = view.getUint32(20, false);
  if (
    ihdrWidth < 1 ||
    ihdrWidth > MAX_SNAPSHOT_DIM ||
    ihdrHeight < 1 ||
    ihdrHeight > MAX_SNAPSHOT_DIM ||
    ihdrWidth * ihdrHeight > MAX_SNAPSHOT_PIXELS
  )
    return null;
  if (
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    width <= 0 ||
    width > MAX_SNAPSHOT_DIM ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    height <= 0 ||
    height > MAX_SNAPSHOT_DIM
  )
    return null;
  const owned =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : new Uint8Array(bytes);
  return { bytes: owned, width, height };
}

// The most bytes a module view's live files may hold read whole: each file
// is delivered whole at most once (whole-file-total.ts).
export const MAX_WHOLE_FILE_TOTAL = 32 * 1024 * 1024;

// A module view's data input is a file the embedder serves on request:
// {mimeType, byteLength, read(offset, length, signal), bytes(signal),
// columns?(format, signal)}. `columns` reads the file as a ColumnSet in a
// table format (byte-source.ts TABLE_FORMATS) and rejects for a format the
// file is not in; it is absent when the embedder can decode the file in no
// format. An anywidget buffer is a whole file (Uint8Array).
function checkDataInput(value: unknown, module: boolean): void {
  if (module) {
    if (
      record(value) &&
      typeof value.mimeType === "string" &&
      value.mimeType.length <= 255 &&
      typeof value.byteLength === "number" &&
      Number.isSafeInteger(value.byteLength) &&
      value.byteLength >= 0 &&
      typeof value.read === "function" &&
      typeof value.bytes === "function" &&
      (value.columns === undefined || typeof value.columns === "function")
    )
      return;
    throw Error(
      "A data input is {mimeType, byteLength, read(offset, length, signal), bytes(signal), columns?(format, signal)}.",
    );
  }
  if (!(value instanceof Uint8Array)) throw Error("A buffer is a Uint8Array.");
  if (value.byteLength > MAX_DATA_BYTES) throw Error("A data input is at most 5 MiB.");
}

// One mount of one set of code, one port. No inbound request can address a
// URL. Each file port serves one data input. Data inputs, the module view's
// data/ files or the anywidget buffers, can change within the mount through
// setData.
//
// `frameUrl` serves the bootstrap document (bootstrap.ts). `runtime` is the
// frame runtime's text from the embedder's own build, or a function that
// resolves to it; the host sends it in the boot message, so the runtime always
// matches this host.
//
// `payload.libraries` maps bare names to library modules on `libraryOrigin`
// (payload.ts checkLibraries): the embedder's own origin unless it names
// another. The frame's import map resolves them; the frame document itself
// names none. An embedder on a private address names a public library origin:
// Chrome refuses a public frame's requests to private addresses (Local Network
// Access).
export { mountModuleOutput as mountAnywidgetOutput };

export function mountModuleOutput(
  container: HTMLElement,
  output: WidgetPayload | ModuleOutput,
  options: OutputOptions,
): OutputHandle {
  const {
    frameUrl,
    runtime,
    hostContext,
    files = {},
    timeoutMs = 20000,
    bootTimeoutMs = BOOT_TIMEOUT_MS,
    scheduler,
    onState = () => {},
    onUnhandledData = () => {},
    onTooltip,
    libraryOrigin,
  } = options ?? ({} as Partial<OutputOptions>);
  if (!frameUrl) throw Error("An output frame URL is required.");
  if (typeof runtime !== "string" && typeof runtime !== "function")
    throw Error("An output frame runtime is required.");
  const doc = container.ownerDocument;
  const view = doc.defaultView;
  if (!view) throw Error("Output frame requires a window.");
  const pageOrigin =
    doc.location.origin && doc.location.origin !== "null"
      ? doc.location.origin
      : doc.defaultView?.origin && doc.defaultView.origin !== "null"
        ? doc.defaultView.origin
        : doc.location.origin;
  const payload = preparePayload(output, { origin: libraryOrigin ?? pageOrigin });
  const module = "kind" in payload;
  const names = Object.keys(files);
  if (
    names.length > MAX_DATA_NAMES ||
    names.some((name) => !DATA_NAME.test(name)) ||
    (names.length && !module)
  )
    throw Error(`A module view may bind up to ${MAX_DATA_NAMES} data/ file imports.`);
  for (const value of Object.values(files)) checkDataInput(value, true);
  // The names setData accepts: what the frame can also check from its mount.
  const dataNames = new Set(module ? names : bufferNames(payload.spec));
  let context = normalizeHostContext(hostContext);
  const url = new URL(frameUrl, doc.location.href);
  if (
    url.origin === pageOrigin ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
  )
    throw Error("Outputs require a separate HTTPS origin.");
  const nonce = crypto.randomUUID();
  url.hash = nonce;
  const frame = doc.createElement("iframe");
  frame.title = payload.title || "Interactive output";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.style.cssText = "display:block;width:100%;height:440px;border:0;visibility:hidden";
  const channel = new MessageChannel();
  const subscriptions = new Subscription();
  const lifetime = new AbortController();
  let state: OutputState = "connecting";
  // One read budget for the view, shared by all of its files, including
  // those a data change exposes. Created at mount.
  let budget: ReadBudget;
  // Data changes not yet sent (see dataTransition).
  let pending: readonly (readonly [string, DataInput])[] = [];
  // Names whose sent data message the frame may still answer as unhandled
  // (see answerTransition).
  let awaiting: readonly string[] = [];
  // Each name's exposed file: its lifetime and its id in `wholeFiles`, the
  // whole reads of the view's files.
  const exposed = new Map<string, { lifetime: AbortController; id: string }>();
  const wholeFiles = createWholeFiles(MAX_WHOLE_FILE_TOTAL);
  let fileIds = 0;
  const pendingSnapshots = new Map<
    number,
    { timeout: Subscription; resolve: (snapshot: OutputSnapshot | null) => void }
  >();
  let snapshotIds = 0;
  let tooltipActive = false;
  const clearTooltip = () => {
    if (!tooltipActive) return;
    tooltipActive = false;
    onTooltip?.(null);
  };
  const settleSnapshots = () => {
    for (const pending of pendingSnapshots.values()) {
      pending.timeout.unsubscribe();
      pending.resolve(null);
    }
    pendingSnapshots.clear();
  };
  // Ends `name`'s previous input and describes `value` for the frame: a
  // dedicated copy of whole bytes, or a new port that serves the file.
  const describe = (
    name: string,
    value: DataInput,
  ): [{ bytes: Uint8Array } | FileDescriptor, Transferable[]] => {
    const previous = exposed.get(name);
    exposed.delete(name);
    previous?.lifetime.abort();
    if (previous) wholeFiles.replaced(previous.id);
    if (value instanceof Uint8Array) {
      const bytes = new Uint8Array(value);
      return [{ bytes }, [bytes.buffer]];
    }
    const own = new AbortController();
    const id = String(++fileIds);
    exposed.set(name, { lifetime: own, id });
    const signal = AbortSignal.any([lifetime.signal, own.signal]);
    const file = exposeFile(value, signal, budget, wholeFiles.file(id, value.byteLength));
    return [file, [file.port]];
  };
  const deliver = (change?: readonly [string, DataInput]) => {
    const result = dataTransition(state, pending, change);
    pending = result.pending;
    for (const [name, value] of result.send) {
      const [input, transfer] = describe(name, value);
      channel.port1.postMessage({ type: "data", name, input }, transfer);
    }
    awaiting = answerTransition(
      awaiting,
      state === "failed" || state === "disposed"
        ? { type: "end" }
        : { type: "sent", names: result.send.map(([name]) => name) },
    ).awaiting;
  };
  const step = (event: OutputEvent, error?: string) => {
    const next = outputTransition(state, event);
    if (next === state) return;
    state = next;
    if (state === "ready") frame.style.visibility = "visible";
    onState(state, error);
    deliver();
    if (state === "booting")
      subscriptions.add(
        timer(bootTimeoutMs, scheduler).subscribe(() => {
          if (state === "booting") step("fail", BOOT_FAILURE);
        }),
      );
    if (state === "failed" || state === "disposed") {
      clearTooltip();
      settleSnapshots();
      lifetime.abort();
      subscriptions.unsubscribe();
      channel.port1.close();
      channel.port2.close();
      frame.remove();
    }
  };
  // Started now, so a runtime the embedder loads lazily arrives while the
  // frame document loads.
  const runtimeText = Promise.resolve()
    .then(() => (typeof runtime === "function" ? runtime() : runtime))
    .then((text) => {
      if (typeof text !== "string") throw Error("The output frame runtime is not text.");
      return text;
    });
  runtimeText.catch(() => {});
  // The frame document loads once per mount; another load is a navigation.
  let loaded = false;
  subscriptions.add(
    fromEvent(frame, "load").subscribe(() => {
      if (loaded) {
        step("fail", "The output navigated away. Run it again to reconnect.");
        return;
      }
      loaded = true;
      // "booting" starts with the boot message, not the load: a slow
      // runtime text is the startup limit's to bound, not the boot bound's.
      subscriptions.add(
        from(runtimeText).subscribe({
          next(text) {
            if (state !== "connecting") return;
            step("boot");
            // The receiver has an opaque origin; targetOrigin cannot be a
            // domain. Transfer to this exact WindowProxy, with a
            // mount-specific nonce. The bootstrap passes the message on to
            // the runtime as it is.
            try {
              if (!frame.contentWindow) throw Error("Output frame unavailable.");
              frame.contentWindow.postMessage(
                { type: BOOT_MESSAGE, runtime: text, connect: connectMessageType(), nonce },
                "*",
                [channel.port2],
              );
            } catch (error) {
              step("fail", error instanceof Error ? error.message : String(error));
            }
          },
          error: (error) => step("fail", String(error?.message ?? error).slice(0, 500)),
        }),
      );
    }),
  );
  // The bootstrap's one message: the runtime it was sent did not start.
  subscriptions.add(
    fromEvent(view, "message")
      .pipe(
        filter(
          (event) =>
            state === "booting" &&
            "source" in event &&
            event.source === frame.contentWindow &&
            "data" in event &&
            record(event.data) &&
            event.data.type === BOOT_FAILED_MESSAGE,
        ),
      )
      .subscribe(() => step("fail", BOOT_FAILURE)),
  );
  subscriptions.add(
    fromEvent(channel.port1, "message").subscribe((event) => {
      const data = "data" in event ? event.data : undefined;
      if (!record(data)) return;
      if (data.type === "connected" && state === "booting") {
        step("connected");
        const transfers: Transferable[] = [
          ...Object.values(payload.assets),
          ...Object.values(payload.imports ?? {}),
        ].map((asset) => asset.bytes.buffer);
        try {
          step("mount");
          budget = createReadBudget({ lifetime: lifetime.signal, scheduler });
          const described: Record<string, { bytes: Uint8Array } | FileDescriptor> = {};
          for (const [name, value] of Object.entries(files)) {
            const [input, transfer] = describe(name, value);
            described[name] = input;
            transfers.push(...transfer);
          }
          channel.port1.postMessage(
            {
              type: "mount",
              payload,
              context,
              files: described,
              ...(onTooltip && { hostTooltips: true }),
            },
            [...new Set(transfers)],
          );
        } catch (error) {
          step("fail", error instanceof Error ? error.message : String(error));
        }
      } else if (
        data.type === "phase" &&
        (data.event === "loaded" || data.event === "initialized" || data.event === "rendered")
      ) {
        step(data.event);
      } else if (data.type === "error") {
        step(
          "fail",
          typeof data.message === "string" ? data.message.slice(0, 500) : "Output failed.",
        );
      } else if (data.type === "unhandled-data") {
        // No listener in the view would show this change. Only an answer to
        // a data message the host sent counts, once per message, so view
        // code cannot ask for more mounts than there were data changes.
        if (state !== "ready" || typeof data.name !== "string" || !dataNames.has(data.name)) return;
        const answer = answerTransition(awaiting, { type: "unhandled", name: data.name });
        awaiting = answer.awaiting;
        if (answer.accept) onUnhandledData(data.name);
      } else if (
        data.type === "height" &&
        (state === "rendering" || state === "ready") &&
        typeof data.height === "number" &&
        Number.isFinite(data.height)
      ) {
        if (data.height <= 0) frame.dataset.outputEmpty = "true";
        else delete frame.dataset.outputEmpty;
        // A document output grows with its content. Retain an abuse bound, not
        // a normal widget-sized viewport that makes every tall view scroll twice.
        frame.style.height = `${Math.max(1, Math.min(100000, Math.ceil(data.height)))}px`;
      } else if (data.type === "snapshot" && typeof data.id === "number") {
        const pending = pendingSnapshots.get(data.id);
        if (!pending) return;
        pendingSnapshots.delete(data.id);
        pending.timeout.unsubscribe();
        pending.resolve(state === "ready" ? validSnapshot(data.snapshot) : null);
      } else if (data.type === "tooltip" && state === "ready" && onTooltip) {
        const next = data.tooltip == null ? null : validTooltip(data.tooltip);
        if (next) {
          tooltipActive = true;
          onTooltip(next);
        } else {
          clearTooltip();
        }
      }
    }),
  );
  channel.port1.start();
  subscriptions.add(
    timer(timeoutMs, scheduler).subscribe(() => {
      if (state !== "ready") step("fail", startupFailure(state));
    }),
  );
  frame.src = url.href;
  container.append(frame);
  onState(state);
  return {
    frame,
    get state() {
      return state;
    },
    setHostContext(next) {
      if (state === "failed" || state === "disposed") return;
      context = normalizeHostContext(next);
      if (!["connecting", "booting"].includes(state))
        channel.port1.postMessage({ type: "context", context });
    },
    // A new value for a data name the mount declared: a data/ name of a
    // module view (a file input; see checkDataInput) or a buffer of an anywidget view
    // (Uint8Array). It reaches the frame once the view has rendered; until
    // then the latest value per name waits. A failed or disposed mount drops
    // it.
    setData(name, value) {
      if (typeof name !== "string" || !dataNames.has(name))
        throw Error(`Unknown data name: ${String(name).slice(0, 80)}`);
      checkDataInput(value, module);
      deliver([name, value]);
    },
    // `rasterizer` is the source text of an ES module the frame imports to
    // draw a view that registered no snapshot handler (snapshot.ts). Text
    // that is not a string or exceeds MAX_RASTERIZER_BYTES answers null
    // without asking the frame.
    snapshot({ scale = 2, timeoutMs: snapshotTimeoutMs = 5000, rasterizer } = {}) {
      if (state !== "ready") return Promise.resolve(null);
      if (
        rasterizer !== undefined &&
        (typeof rasterizer !== "string" || new Blob([rasterizer]).size > MAX_RASTERIZER_BYTES)
      )
        return Promise.resolve(null);
      const id = ++snapshotIds;
      return new Promise((resolve) => {
        const timeout = timer(snapshotTimeoutMs, scheduler).subscribe(() => {
          if (!pendingSnapshots.delete(id)) return;
          resolve(null);
        });
        subscriptions.add(timeout);
        pendingSnapshots.set(id, { resolve, timeout });
        try {
          channel.port1.postMessage({
            type: "snapshot",
            id,
            scale,
            ...(rasterizer !== undefined && { rasterizer }),
          });
        } catch {
          pendingSnapshots.delete(id);
          timeout.unsubscribe();
          resolve(null);
        }
      });
    },
    destroy() {
      step("dispose");
    },
  };
}
