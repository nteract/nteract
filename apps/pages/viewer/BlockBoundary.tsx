import React from "react";
import { Button } from "@/components/ui/button";
import { readDeploymentBrand } from "./brand.ts";

export type BlockBoundaryProps = {
  onError?: (error: Error) => void;
  children?: import("react").ReactNode;
};
export type ScreenBoundaryProps = {
  reload?: () => void;
  children?: import("react").ReactNode;
};
export type ErrorBoundaryState = { error: Error | null };

/**
 * Contains a failure to draw one Page block. Without it, an error while
 * decoding or rendering a block (for example a node a later build wrote)
 * unmounts the whole viewer. The block shows a notice; the rest of the Page
 * keeps working. Reloading picks up a build that can draw it. It only
 * renders: nothing here writes to the Page.
 */
export class BlockBoundary extends React.Component<BlockBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    this.props.onError?.(error);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <section className="opaque" role="note" data-block-error="true">
        This block can't be shown in this version of Pages. Reload to update.
      </section>
    );
  }
}

// Calls renderBlock while rendering below the boundary, so a throw from
// renderBlock itself is caught there too.

const BlockContent = <T extends { id: string }>({
  block,
  renderBlock,
}: {
  block: T;
  renderBlock: (block: T) => import("react").ReactNode;
}) => renderBlock(block);

/**
 * A Page's blocks in order, each in its own section and BlockBoundary, so a
 * block that throws while drawing leaves its neighbors drawn.
 */
export function PageBlocks<T extends { id: string }>({
  blocks,
  renderBlock,
}: {
  blocks: readonly T[];
  renderBlock: (block: T) => import("react").ReactNode;
}) {
  return blocks.map((block) => (
    <section className="page-block" data-block-id={block.id} key={block.id}>
      <BlockBoundary
        onError={(error) =>
          console.error(`Pages block ${block.id} failed to draw:`, error?.stack ?? error)
        }
      >
        <BlockContent block={block} renderBlock={renderBlock} />
      </BlockBoundary>
    </section>
  ));
}

/**
 * The last resort for a throw outside any block, such as in the title or
 * the comments panel. It replaces the screen with a notice and a reload
 * button. It never touches the Page: the local replica keeps unsynced edits,
 * and a reload opens them again.
 */
export class ScreenBoundary extends React.Component<ScreenBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error) {
    console.error("Pages failed to draw this screen:", error?.stack ?? error);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    const brand = readDeploymentBrand();
    return (
      <main className="screen-error" role="alert">
        <h1>{brand.name} couldn&apos;t draw this screen</h1>
        <p>Your Page wasn&apos;t changed. Edits not yet synced stay in this browser.</p>
        <Button type="button" onClick={() => (this.props.reload ?? (() => location.reload()))()}>
          Reload
        </Button>
      </main>
    );
  }
}
