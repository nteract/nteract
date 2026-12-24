// The full list's chunk (LibraryList.tsx) as one explicit load.
//
// The list's Project filter, its controls and its rows sit in three places in
// the library's tree. One state answers all three, so they appear in the same
// commit. Separate Suspense boundaries over the same import reveal one after
// another, which moves the rows after they have painted.
//
// A failed load stays failed until someone asks again: nothing retries by
// itself.

export type ListChunkState<Module> =
  | { name: "idle" }
  | { name: "loading" }
  | { name: "ready"; module: Module }
  | { name: "failed" };

export type ListChunkEvent<Module> =
  | { type: "request" }
  | { type: "loaded"; module: Module }
  | { type: "failed" };

/** The next state, or `state` itself when `event` changes nothing. */
export function listChunkTransition<Module>(
  state: ListChunkState<Module>,
  event: ListChunkEvent<Module>,
): ListChunkState<Module> {
  switch (event.type) {
    case "request":
      return state.name === "idle" || state.name === "failed" ? { name: "loading" } : state;
    case "loaded":
      return state.name === "loading" ? { name: "ready", module: event.module } : state;
    case "failed":
      return state.name === "loading" ? { name: "failed" } : state;
  }
}

export interface ListChunk<Module> {
  subscribe(listener: () => void): () => void;
  snapshot(): ListChunkState<Module>;
  /** Start the load from idle or failed. Anything else is left alone. */
  request(): void;
}

export function createListChunk<Module>(load: () => Promise<Module>): ListChunk<Module> {
  let state: ListChunkState<Module> = { name: "idle" };
  const listeners = new Set<() => void>();
  const send = (event: ListChunkEvent<Module>) => {
    const next = listChunkTransition(state, event);
    if (next === state) return false;
    state = next;
    for (const listener of listeners) listener();
    return true;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => state,
    request() {
      if (!send({ type: "request" })) return;
      // A load that throws before it returns a promise fails like one that
      // rejects.
      new Promise<Module>((resolve) => resolve(load())).then(
        (module) => send({ type: "loaded", module }),
        () => send({ type: "failed" }),
      );
    },
  };
}

export const listChunk = createListChunk(() => import("./LibraryList.tsx"));
