// A raw peer for a Page: direct Automerge sync client on an authenticated
// socket, with none of the viewer's or tools' rules. Smokes use it to write
// what a browser or a misbehaving client would.
import { SyncClient } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { socketTransport } from "../sync/wire.ts";
import { BUILD_FORMATS } from "../model/document-types.ts";

/** `discovery` is the /api/connect body for `pageId`.
 * @param {{
 *   origin: string;
 *   pageId: string;
 *   cookie: string;
 *   discovery: { serverSenderId?: string; activity?: { epoch?: string } };
 *   features?: readonly string[];
 *   onRefusal?: (refusal: import("../sync/client.ts").SyncRefusalEvent) => void;
 * }} options
 */
export async function plainPeer({ origin, pageId, cookie, discovery, features = [], onRefusal }) {
  const address = new URL(`/api/sync?page=${encodeURIComponent(pageId)}&sync=automerge`, origin);
  address.searchParams.set("formats", BUILD_FORMATS);
  address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
  if (discovery.activity?.epoch)
    address.searchParams.set("activity_epoch", discovery.activity.epoch);
  if (features.length) address.searchParams.set("schema_features", [...features].sort().join(","));
  const socket = new WebSocket(
    address,
    /** @type {string[]} */ (/** @type {unknown} */ ({ headers: { cookie, origin } })),
  );
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  const repo = await SyncClient.load({
    store: new DocStore(new MemoryByteStore()),
    ...(onRefusal && { onRefusal }),
  });
  const transport = socketTransport(socket);
  repo.addConnection(transport, { hostId: discovery.serverSenderId });
  return {
    repo,
    socket,
    transport,
    async close() {
      socket.close();
      await repo.shutdown();
    },
  };
}

/** Resolve with `check()`'s first result that isn't false, retrying every
 * 10 ms; throw its last error, or a timeout, after `timeout` ms.
 * @template T
 * @param {() => T | false | Promise<T | false>} check
 * @param {number} [timeout]
 * @returns {Promise<Exclude<T, false>>}
 */
export async function eventually(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let error;
  do {
    try {
      const result = await check();
      if (result !== false) return /** @type {Exclude<T, false>} */ (result);
    } catch (caught) {
      error = caught;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw error ?? new Error("Condition did not become true");
}
