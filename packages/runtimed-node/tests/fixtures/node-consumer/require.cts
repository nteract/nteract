import runtimed = require("@runtimed/node");
import relay = require("@runtimed/node/relay");
import electron = require("@runtimed/node/electron");

declare const session: runtimed.Session;
declare const connection: relay.RelaySession;
export const notebookIds: string[] = [session.notebookId, connection.notebookId];
export const protocolVersion: 1 = electron.ELECTRON_HOST_PROTOCOL_VERSION;
// @ts-expect-error A broken declaration import must not silently turn RelaySession into any.
export const badNotebookId: number = connection.notebookId;
