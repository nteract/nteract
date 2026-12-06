import type * as Worker from "@cloudflare/workers-types";

// The Worker installs this constructor. Keep it local to the upgrade boundary
// so browser code continues to see its own WebSocket and Response APIs.
declare const WebSocketPair: typeof Worker.WebSocketPair;

export const socketPair = () => new WebSocketPair();

export function socketUpgrade(socket: Worker.WebSocket): Response {
  const init = { status: 101, webSocket: socket } satisfies Worker.ResponseInit;
  return new Response(null, init);
}
