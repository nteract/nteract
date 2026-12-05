import { type Session } from "@runtimed/node";
import { type RelaySession } from "@runtimed/node/relay";
import { ELECTRON_HOST_PROTOCOL_VERSION } from "@runtimed/node/electron";

declare const session: Session;
declare const relay: RelaySession;
export const notebookIds: string[] = [session.notebookId, relay.notebookId];
export const protocolVersion: 1 = ELECTRON_HOST_PROTOCOL_VERSION;
// @ts-expect-error A broken declaration import must not silently turn Session into any.
export const badNotebookId: number = session.notebookId;
