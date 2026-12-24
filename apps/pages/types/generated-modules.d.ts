declare module "*/.output-dist/frame-html.mjs" {
  export const FRAME_HTML: string;
  export const FRAME_BOOTSTRAP_SHA256: string;
}

declare module "*/.output-dist/frame-runtime.mjs" {
  export const FRAME_RUNTIME: string;
}

declare module "*/.output-dist/frame-rasterizer.mjs" {
  export const FRAME_RASTERIZER: string;
}

declare module "*/.output-dist/jsx-transform.mjs" {
  export const JSX_TRANSFORM: string;
}

declare module "pages-sift-assets" {
  export const SIFT_WASM_URL: string;
  export const SIFT_CSS: string;
}

declare module "pages-sift-csv-assets" {
  export const SIFT_CSV_WASM_URL: string;
}

declare module "*.css" {
  const styles: string;
  export default styles;
}

declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}

declare module "use-sync-external-store/with-selector" {
  export function useSyncExternalStoreWithSelector<Snapshot, Selection>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => Snapshot,
    getServerSnapshot: undefined | null | (() => Snapshot),
    selector: (snapshot: Snapshot) => Selection,
    isEqual?: (a: Selection, b: Selection) => boolean,
  ): Selection;
}

declare module "markdown-it" {
  interface MarkdownItToken {
    type: string;
    tag: string;
    nesting: number;
    content: string;
    info: string;
    markup: string;
    map: [number, number] | null;
    level: number;
    children: MarkdownItToken[] | null;
    meta: Record<string, unknown> | null;
    attrs: [string, string][] | null;
    attrGet(name: string): string | null;
    attrSet(name: string, value: string): void;
  }

  type MarkdownItCoreRule = (state: never) => boolean | void;
  type MarkdownItBlockRule = (
    state: never,
    startLine: number,
    endLine: number,
    silent: boolean,
  ) => boolean;
  type MarkdownItInlineRule = (state: never, silent: boolean) => boolean;
  type MarkdownItInlineRule2 = (state: never) => boolean | void;

  interface MarkdownItRuler<Fn> {
    __rules__: unknown[];
    before(beforeName: string, ruleName: string, fn: Fn, options?: unknown): void;
    after(afterName: string, ruleName: string, fn: Fn, options?: unknown): void;
    push(ruleName: string, fn: Fn, options?: unknown): void;
    at(ruleName: string, fn: Fn, options?: unknown): void;
  }

  interface MarkdownItOptions {
    html?: boolean;
    linkify?: boolean;
    breaks?: boolean;
    typographer?: boolean;
  }

  export default class MarkdownIt {
    constructor(presetName?: string | MarkdownItOptions, options?: MarkdownItOptions);
    core: { ruler: MarkdownItRuler<MarkdownItCoreRule> };
    block: { ruler: MarkdownItRuler<MarkdownItBlockRule> };
    inline: {
      ruler: MarkdownItRuler<MarkdownItInlineRule>;
      ruler2: MarkdownItRuler<MarkdownItInlineRule2>;
      parse(src: string, md: MarkdownIt, env: unknown, outTokens: MarkdownItToken[]): void;
    };
    helpers: {
      parseLinkDestination(
        str: string,
        pos: number,
        max: number,
      ): { ok: boolean; pos: number; str: string };
      parseLinkTitle(
        str: string,
        pos: number,
        max: number,
      ): { ok: boolean; pos: number; lines: number; str: string };
    };
    enable(list: string | string[], ignoreInvalid?: boolean): this;
    disable(list: string | string[], ignoreInvalid?: boolean): this;
    validateLink(url: string): boolean;
    parse(src: string, env?: unknown): MarkdownItToken[];
    parseInline(src: string, env?: unknown): MarkdownItToken[];
    render(src: string, env?: unknown): string;
  }
}
