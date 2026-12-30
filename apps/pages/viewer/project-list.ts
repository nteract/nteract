/**
 * The signed-in account's Projects (all list_projects pages), shared by the
 * shell: the library's Projects and Project labels, the Browse picker and
 * Move to… all share one walk. A request
 * made while another for the same account is in flight joins it.
 *
 * States:
 * - idle: nothing known and nothing asked. The shell asks when the library
 *   shows (main.tsx).
 * - loading: the first request for `principal` is in flight under `key`.
 * - ready: `principal`'s Projects are in the store. `verified` says the
 *   answer named `principal`; an answer that named no account isn't.
 * - refreshing: a later request for `principal` is in flight under `key`;
 *   the Projects already listed stay, with their `verified`.
 * - failed: `principal`'s request failed with no answer to keep. The next
 *   request loads again.
 *
 * Events:
 * - request: list `principal`'s Projects. One in flight for the same account
 *   answers it (rejected as joined) unless `fresh` asks for a new one, as
 *   after a create or move this tab made. Another account starts over.
 * - loaded / failed: the request for `key` settled; `loaded` says whether
 *   the answer was `verified`. A key that no longer matches belongs to a
 *   superseded request. A failed first request leaves `failed`; so does a
 *   failed refresh, unless what was listed was verified, which stays.
 * - abandoned: nothing more will ask for `principal`'s Projects by itself: a
 *   signed-out recovery ended after a refusal forgot them. Only `idle` moves.
 * - reset: another account signed in, or none did.
 *
 * Effects: `fetch` asks list_projects under `key`; `show` puts that answer's
 * Projects in the store for the state's account; `clear` empties the store.
 *
 * list_projects names the `principal` that answered. An answer for any other
 * account than the request's (another window signed in) settles as `failed`,
 * so it never shows as this account's Projects, and `onOtherAccount` asks the
 * shell to recheck who is signed in, as the library and the Browse picker do
 * for a list_pages answer. Every page of a paginated result must name
 * the same account. A single page from an older API may omit the account
 * during a deploy. It shows only for its own request: the next
 * request replaces it, and if that request fails the unverified Projects go
 * rather than stay. The listing cache (listing-cache.ts) applies the same
 * rule by never storing a page that names no account.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import { Store } from "./store.ts";
import { PROJECTS_PER_REQUEST } from "./listing.ts";

export type ProjectListState =
  | { name: "idle" }
  | { name: "loading"; principal: string; key: string }
  | { name: "ready"; principal: string; verified: boolean }
  | { name: "refreshing"; principal: string; key: string; verified: boolean }
  | { name: "failed"; principal: string };
export type ProjectListEvent =
  | { type: "request"; principal: string; key: string; fresh: boolean }
  | { type: "loaded"; key: string; verified: boolean }
  | { type: "failed"; key: string }
  | { type: "abandoned"; principal: string }
  | { type: "reset" };
export type ProjectListEffect =
  | { type: "fetch"; key: string }
  | { type: "show"; key: string }
  | { type: "clear" };
export type ProjectListAnswer = {
  principal?: string;
  projects?: readonly (import("./Library.tsx").LibraryProject & { role?: string })[];
  [key: string]: unknown;
};
/** What a screen can say about the Projects of the snapshot's `principal`:
 * the machine's state, where `ready` holds during a refresh too. */
export type ProjectListStatus = "idle" | "loading" | "ready" | "failed";
export type ProjectListSnapshot = Readonly<{
  principal: string | null;
  projects: readonly (import("./Library.tsx").LibraryProject & { role?: string })[];
  status: ProjectListStatus;
}>;
const STATUS: Readonly<Record<ProjectListState["name"], ProjectListStatus>> = Object.freeze({
  idle: "idle",
  loading: "loading",
  ready: "ready",
  refreshing: "ready",
  failed: "failed",
});

const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

const text = (value: unknown) => typeof value === "string" && value !== "";

const shape = (head: string, keys: readonly string[]) => (value: Record<string, unknown>) => {
  for (const key of Object.keys(value))
    check(key === head || keys.includes(key), `unexpected field ${key}`);
  if (keys.includes("verified"))
    check(typeof value.verified === "boolean", "verified is a boolean");
  if (keys.includes("principal")) check(text(value.principal), "principal is required");
  if (keys.includes("key")) check(text(value.key), "key is required");
  if (keys.includes("fresh")) check(typeof value.fresh === "boolean", "fresh is a boolean");
};

const state = (...keys: string[]) => shape("name", keys);

const event = (...keys: string[]) => shape("type", keys);

export const projectListSpec = Object.freeze({
  name: "project-list",
  states: ["idle", "loading", "ready", "refreshing", "failed"],
  events: ["request", "loaded", "failed", "abandoned", "reset"],
  cases: {
    "loading/request": ["join", "fresh", "account"],
    "refreshing/request": ["join", "fresh", "account"],
    "ready/request": ["same", "account"],
    "failed/request": ["same", "account"],
    "loading/loaded": ["current", "stale"],
    "loading/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["kept", "dropped", "stale"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("principal", "key"),
      ready: state("principal", "verified"),
      refreshing: state("principal", "key", "verified"),
      failed: state("principal"),
    },
    events: {
      request: event("principal", "key", "fresh"),
      loaded: event("key", "verified"),
      failed: event("key"),
      abandoned: event("principal"),
      reset: event(),
    },
    effects: { fetch: event("key"), show: event("key"), clear: event() },
  },
});

export const REJECT = Object.freeze({
  joined: "A request for this account is already in flight",
  idle: "No request is in flight",
  stale: "A newer request superseded this one",
  settled: "The account's Projects were asked for",
});

const inFlight = (
  current: ProjectListState,
): current is Extract<ProjectListState, { name: "loading" | "refreshing" }> =>
  current.name === "loading" || current.name === "refreshing";

function transition(
  current: ProjectListState,
  input: ProjectListEvent,
): import("../shared/machine.ts").TransitionResult<ProjectListState, ProjectListEffect> {
  if (input.type === "reset") return { state: { name: "idle" }, effects: [{ type: "clear" }] };
  if (input.type === "request") {
    if (current.name !== "idle" && current.principal === input.principal) {
      if (inFlight(current) && !input.fresh) return reject(current, REJECT.joined);

      const next: ProjectListState =
        current.name === "loading" || current.name === "failed"
          ? { name: "loading", principal: input.principal, key: input.key }
          : {
              name: "refreshing",
              principal: input.principal,
              key: input.key,
              verified: current.verified,
            };
      return { state: next, effects: [{ type: "fetch", key: input.key }] };
    }

    const effects: ProjectListEffect[] =
      current.name === "idle"
        ? [{ type: "fetch", key: input.key }]
        : [{ type: "clear" }, { type: "fetch", key: input.key }];
    return {
      state: { name: "loading", principal: input.principal, key: input.key },
      effects,
    };
  }
  if (input.type === "abandoned")
    return current.name === "idle"
      ? { state: { name: "failed", principal: input.principal }, effects: [] }
      : reject(current, REJECT.settled);
  if (!inFlight(current)) return reject(current, REJECT.idle);
  if (input.key !== current.key) return reject(current, REJECT.stale);
  if (input.type === "loaded")
    return {
      state: { name: "ready", principal: current.principal, verified: input.verified },
      effects: [{ type: "show", key: input.key }],
    };
  if (current.name === "refreshing" && current.verified)
    return { state: { name: "ready", principal: current.principal, verified: true }, effects: [] };
  return {
    state: { name: "failed", principal: current.principal },
    effects: current.name === "refreshing" ? [{ type: "clear" }] : [],
  };
}

export const projectListMachine = defineMachine({
  ...projectListSpec,
  initial: { name: "idle" } as ProjectListState,
  transition,
});

const EMPTY: ProjectListSnapshot = Object.freeze({
  principal: null,
  projects: Object.freeze([]),
  status: "idle",
});

/**
 * A Project's listing answered while the account's Projects are `ready`.
 * list_projects learns some Projects only from the hint list_pages writes
 * (access through an organization), so Projects asked for alongside that
 * listing can lack the Project it lists. `asked` is the Project a visit to
 * the library already asked again about (null for none), `projectId` the one
 * listed (null outside a Project) and `listed` whether the Projects hold it.
 * `refresh` asks for the Projects again, fresh: once for each Project a visit
 * finds unlisted, so an answer that still lacks it asks nothing more.
 */
export function unlistedProjectStep(
  asked: string | null,
  { projectId, listed }: { projectId: string | null; listed: boolean },
): { asked: string | null; refresh: boolean } {
  if (!projectId) return { asked: null, refresh: false };
  if (listed || asked === projectId) return { asked, refresh: false };
  return { asked: projectId, refresh: true };
}

/** Runs the machine against `call` (request.ts `tool`). The store holds
 * `{ principal, projects, status }`; `status` follows the machine's state,
 * and `principal` is the account a `ready` or `failed` one is about.
 * `onOtherAccount()` hears the current request answered for another account;
 * a superseded one's answer says nothing. */
export class ProjectList {
  store: Store<ProjectListSnapshot> = new Store(EMPTY);

  #state: ProjectListState = projectListMachine.initial;

  #call: (
    operation: "list_projects",
    args?: Record<string, unknown>,
  ) => Promise<ProjectListAnswer> | ProjectListAnswer;

  #newKey: () => string;

  #onOtherAccount: () => void;
  #onVerified: (principal: string, projects: ProjectListSnapshot["projects"]) => void;
  // The request the machine's state names: { key, promise }.

  #flight: { key: string; promise: Promise<ProjectListAnswer> } | null = null;

  #answer: ProjectListAnswer | null = null;

  constructor({
    call,
    newKey = () => crypto.randomUUID(),
    onOtherAccount = () => {},
    onVerified = () => {},
  }: {
    call: (
      operation: "list_projects",
      args?: Record<string, unknown>,
    ) => Promise<ProjectListAnswer> | ProjectListAnswer;
    newKey?: () => string;
    onOtherAccount?: () => void;
    onVerified?: (principal: string, projects: ProjectListSnapshot["projects"]) => void;
  }) {
    this.#call = call;
    this.#newKey = newKey;
    this.#onOtherAccount = onOtherAccount;
    this.#onVerified = onVerified;
  }

  get state(): ProjectListState {
    return this.#state;
  }
  /**
   * `principal`'s list_projects answer: the request in flight for that
   *  account, or a new one. `fresh` asks again even when one is in flight.
   */
  request(
    principal: string | null | undefined,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<ProjectListAnswer> {
    if (!principal) return Promise.reject(new Error("Sign in to list Projects"));
    this.#dispatch({ type: "request", principal, key: this.#newKey(), fresh });
    if (!this.#flight) return Promise.reject(new Error("No request is in flight"));
    return this.#flight.promise;
  }
  /** Patch a remembered Project's title in place so returning to the dashboard
   * shows a rename typed in this tab before the refreshed list arrives.
   * Returns true when a remembered Project's title actually changed. */
  retitle(projectId: string, title: unknown): boolean {
    if (!projectId || typeof title !== "string") return false;
    let changed = false;
    this.store.update((snapshot) => {
      if (snapshot.status !== "ready") return snapshot;
      const projects = snapshot.projects.map((project) => {
        if (project.project_id !== projectId || project.title === title) return project;
        changed = true;
        return { ...project, title };
      });
      return changed ? { ...snapshot, projects } : snapshot;
    });
    return changed;
  }
  /** Say that nothing more will ask for `principal`'s Projects by itself, so
   * a list with nothing asked reads as failed. Any other state stays. */
  abandon(principal: string) {
    this.#dispatch({ type: "abandoned", principal });
  }
  /** Forget the account's Projects: another account signed in, or none. */
  reset() {
    this.#dispatch({ type: "reset" });
  }

  #dispatch(input: ProjectListEvent) {
    const result = projectListMachine.step(this.#state, input);
    if (result.rejected) return false;
    this.#state = result.state;
    for (const effect of result.effects) this.#run(effect);
    const next = this.#state;
    const status = STATUS[next.name];
    this.store.update((current) => {
      if (current.status === status) return current;
      return next.name === "failed"
        ? { ...EMPTY, principal: next.principal, status }
        : { ...current, status };
    });
    return true;
  }

  // Keep one request key across cursors. Publish only a complete answer,
  // under one account. A Project moved during the walk may occur twice.
  async #fetch(key: string): Promise<ProjectListAnswer> {
    const limit = PROJECTS_PER_REQUEST;
    const first = await this.#call("list_projects", { limit });
    let cursor = first.next_cursor;
    if (!cursor) return first;
    if (!inFlight(this.#state) || this.#state.key !== key) throw Error(REJECT.stale);
    if (!first.principal) throw Error("Missing account on paginated Projects");
    if (first.principal !== this.#state.principal) return { principal: first.principal };
    const projects = new Map(first.projects?.map((project) => [project.project_id, project]));
    const seen = new Set<string>();
    while (cursor) {
      if (typeof cursor !== "string" || seen.has(cursor)) throw Error("Invalid Projects cursor");
      seen.add(cursor);
      const next = await this.#call("list_projects", { limit, cursor });
      if (!inFlight(this.#state) || this.#state.key !== key) throw Error(REJECT.stale);
      if (!next.principal) throw Error("Missing account on paginated Projects");
      if (next.principal !== first.principal) return { principal: next.principal };
      // Preserve the first position but use the latest title and role.
      for (const project of next.projects ?? []) projects.set(project.project_id, project);
      cursor = next.next_cursor;
    }
    return { ...first, projects: [...projects.values()], next_cursor: null };
  }

  #run(effect: ProjectListEffect) {
    switch (effect.type) {
      case "clear":
        this.#flight = null;
        this.store.update(() => EMPTY);
        return;
      case "show": {
        const projects = Array.isArray(this.#answer?.projects) ? this.#answer.projects : [];
        this.#answer = null;
        const principal = this.#state.name === "idle" ? null : this.#state.principal;
        if (this.#state.name === "ready" && this.#state.verified)
          this.#onVerified(this.#state.principal, projects);
        this.store.update(() => ({ principal, projects, status: "ready" }));
        return;
      }
      case "fetch": {
        const { key } = effect;

        const promise = this.#fetch(key);
        this.#flight = { key, promise };
        promise.then(
          (answer) => {
            const currentPrincipal = this.#state.name === "idle" ? null : this.#state.principal;
            if (answer?.principal && answer.principal !== currentPrincipal) {
              if (this.#dispatch({ type: "failed", key })) this.#onOtherAccount();
              return;
            }
            this.#answer = answer;
            const verified = answer?.principal === currentPrincipal;
            if (!this.#dispatch({ type: "loaded", key, verified })) this.#answer = null;
          },
          () => this.#dispatch({ type: "failed", key }),
        );
        return;
      }
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
}
