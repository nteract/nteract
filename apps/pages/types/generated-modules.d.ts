declare module "*/.output-dist/frame-html.mjs" {
  export const FRAME_HTML: string;
  export const FRAME_BOOTSTRAP_SHA256: string;
}

declare module "*/.output-dist/frame-runtime.mjs" {
  export const FRAME_RUNTIME: string;
}

declare module "*.css" {
  const styles: string;
  export default styles;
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
