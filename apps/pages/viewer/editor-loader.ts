// Interprets editor-load-machine.ts: one import of the Page editor per tab.
import { filter, firstValueFrom } from "rxjs";
import { editorLoadMachine } from "./editor-load-machine.ts";
import { Store } from "./store.ts";

export const EDITOR_UNAVAILABLE = "The editor didn't load. Reload to try again.";

const unavailable = () => Object.assign(Error(EDITOR_UNAVAILABLE), { code: "EDITOR_UNAVAILABLE" });

export class EditorLoader<T = Record<string, unknown>> {
  store: Store<import("./editor-load-machine.ts").EditorLoadState> = new Store(
    editorLoadMachine.initial,
  );

  #module: T | null = null;

  #load: () => T | PromiseLike<T>;

  #loadStyles: (() => Promise<unknown>) | undefined;

  #checkBuild: () => unknown;
  /**
   * `load` runs once, on the first `start()` or `ready()`. `checkBuild` runs
   *  once if the editor module or its render stylesheet fails.
   */
  constructor({
    load,
    loadStyles,
    checkBuild = () => {},
  }: {
    load: () => T | PromiseLike<T>;
    loadStyles?: () => Promise<unknown>;
    checkBuild?: () => unknown;
  }) {
    this.#load = load;
    this.#loadStyles = loadStyles;
    this.#checkBuild = checkBuild;
  }
  /** Begin the import if nothing has yet. Later calls do nothing. */
  start() {
    this.#dispatch({ type: "start" });
  }
  /**
   * The editor module once the state is `ready`, otherwise null.
   */
  get module(): T | null {
    return this.store.snapshot().name === "ready" ? this.#module : null;
  }
  /**
   * Starts the import if needed, then resolves with the editor module, or
   *  rejects with EDITOR_UNAVAILABLE.
   */
  ready(): Promise<T> {
    this.start();
    return firstValueFrom(
      this.store.state$.pipe(filter(({ name }) => name === "ready" || name === "failed")),
    ).then(({ name }) => {
      if (name !== "ready") throw unavailable();
      const loaded = this.#module as T;
      return loaded;
    });
  }
  /**
   * Waits for the editor and its render styles, then hands it over only if `stillCurrent()` holds.
   *  Resolves null when the caller's navigation or account moved on during the
   *  wait, so nothing it would have done with the module runs. Rejects with
   *  EDITOR_UNAVAILABLE like `ready()`.
   */
  async readyWhile(stillCurrent: () => boolean): Promise<T | null> {
    const [module] = await Promise.all([this.ready(), this.#styles()]);
    return stillCurrent() ? module : null;
  }

  async #styles() {
    if (this.store.snapshot().name === "failed") return;
    try {
      await this.#loadStyles?.();
    } catch (error) {
      this.#dispatch({ type: "stylesFailed", message: String(error) });
      throw unavailable();
    }
  }

  #requestBuildCheck() {
    try {
      void Promise.resolve(this.#checkBuild()).catch(() => {});
    } catch {}
  }

  #dispatch(event: import("./editor-load-machine.ts").EditorLoadEvent) {
    const result = editorLoadMachine.step(this.store.snapshot(), event);
    if (result.rejected) return;
    this.store.update(() => result.state);
    for (const effect of result.effects) {
      if (effect.type === "import") this.#import();
      else if (effect.type === "checkBuild") this.#requestBuildCheck();
      else {
        const unknownEffect = effect as { type?: unknown };
        throw new Error(`unknown effect ${unknownEffect.type}`);
      }
    }
  }
  #import() {
    const loading: Promise<T> = new Promise((resolve) => resolve(this.#load()));
    loading.then(
      (module) => {
        // The render stylesheet can fail while this import is still in flight.
        if (this.store.snapshot().name === "failed") return;
        this.#module = module;
        this.#dispatch({ type: "loaded" });
      },
      (error) => {
        const err = error as { message?: unknown } | null | undefined;
        this.#dispatch({ type: "failed", message: String(err?.message ?? error) });
      },
    );
  }
}
