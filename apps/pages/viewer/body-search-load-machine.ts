/**
 * Loading the library's body search (body-search-chunk.ts) as a state
 * machine.
 *
 * Body search (body-search.ts, BodySearchSection.tsx) is its own chunk, off
 * the home route's critical path. BodySearchLoader (body-search-loader.ts)
 * imports it the first time the library lists a request that would ask
 * search_pages: a non-empty query, for a known account the tab doesn't
 * remember as having no body search. Until it is in, the library looks as it
 * does without body search. Once it is in, the loaded BodySearch takes every
 * listed request and account change itself.
 *
 * `params` is the library request (libraryRequest) listed last while the
 * library is connected, or null.
 *
 * States:
 * - idle: nothing has asked for the chunk. `params` waits for an account
 *   that can ask.
 * - loading: the import is in flight. `params` is the request the loaded
 *   BodySearch is handed: only the newest one waits.
 * - ready: the chunk is in, and its BodySearch has the requests.
 * - failed: the import rejected. The next request that would ask tries
 *   again.
 *
 * Events:
 * - list: the library lists `params`. `asks` says whether it would ask
 *   search_pages for the account now.
 * - bind: the library's account changed. `asks` says whether the waiting
 *   `params` would ask search_pages for the new one.
 * - disconnect: the library stopped listening; nothing waits.
 * - loaded / failed: the import settled.
 *
 * Effects: `import` runs the dynamic import. `begin` connects the loaded
 * BodySearch and hands it `params`, when there is one.
 */
import { reject } from "../shared/machine.mjs";

export type BodySearchLoadParams = Record<string, unknown>;
export type BodySearchLoadState =
  | { name: "idle"; params: BodySearchLoadParams | null }
  | { name: "loading"; params: BodySearchLoadParams | null }
  | { name: "ready" }
  | { name: "failed" };
export type BodySearchLoadEvent =
  | { type: "list"; asks: boolean; params: BodySearchLoadParams }
  | { type: "bind"; asks: boolean }
  | { type: "disconnect" }
  | { type: "loaded" }
  | { type: "failed" };
export type BodySearchLoadEffect =
  | { type: "import" }
  | { type: "begin"; params: BodySearchLoadParams | null };

export const BODY_SEARCH_LOAD_REJECT = Object.freeze({
  quiet: "Nothing would ask body search",
  loading: "The loaded BodySearch asks for the account it finds",
  failed: "A failed load waits for the next listed query",
});

const ok = (
  state: BodySearchLoadState,
  ...effects: BodySearchLoadEffect[]
): import("../shared/machine.mjs").TransitionResult<BodySearchLoadState, BodySearchLoadEffect> => ({
  state,
  effects,
});

const idle = (params: BodySearchLoadParams | null): BodySearchLoadState => ({
  name: "idle",
  params,
});

const loading = (params: BodySearchLoadParams | null): BodySearchLoadState => ({
  name: "loading",
  params,
});

const IMPORT: Readonly<BodySearchLoadEffect> = Object.freeze({ type: "import" });

function transition(
  state: BodySearchLoadState,
  event: BodySearchLoadEvent,
): import("../shared/machine.mjs").TransitionResult<BodySearchLoadState, BodySearchLoadEffect> {
  if (state.name !== "loading" && (event.type === "loaded" || event.type === "failed"))
    throw new Error("Body search can only settle while loading");
  switch (state.name) {
    case "idle":
      if (event.type === "disconnect") return ok(idle(null));
      if (event.type === "list")
        return event.asks ? ok(loading(event.params), IMPORT) : ok(idle(event.params));
      // bind
      return event.type === "bind" && event.asks && state.params
        ? ok(loading(state.params), IMPORT)
        : reject(state, BODY_SEARCH_LOAD_REJECT.quiet);
    case "loading":
      if (event.type === "list") return ok(loading(event.params));
      if (event.type === "disconnect") return ok(loading(null));
      if (event.type === "bind") return reject(state, BODY_SEARCH_LOAD_REJECT.loading);
      if (event.type === "loaded")
        return ok({ name: "ready" }, { type: "begin", params: state.params });
      return ok({ name: "failed" });
    case "failed":
      if (event.type === "list" && event.asks) return ok(loading(event.params), IMPORT);
      return reject(
        state,
        event.type === "list" ? BODY_SEARCH_LOAD_REJECT.quiet : BODY_SEARCH_LOAD_REJECT.failed,
      );
  }
  throw new Error("The loaded BodySearch handles requests directly");
}

export const bodySearchLoadMachine = {
  initial: Object.freeze(idle(null)),
  step: transition,
};
