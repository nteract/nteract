import { Component, Suspense } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";

export type LazyDialogBoundaryProps = {
  label: string;
  onClose: () => void;
  fallback?: import("react").ReactNode;
  children?: import("react").ReactNode;
};

/**
 * Keeps a failed dynamic import (such as a stale chunk after a deploy) scoped
 * to the modal that requested it instead of tearing down the whole screen or
 * failing silently.
 */
export class LazyDialogBoundary extends Component<LazyDialogBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) {
      return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
    }
    return (
      <Notice
        tone="warning"
        role="alert"
        className="my-3"
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                this.setState({ failed: false });
                this.props.onClose();
              }}
            >
              Dismiss
            </Button>
            <Button type="button" size="sm" onClick={() => location.reload()}>
              Reload
            </Button>
          </>
        }
      >
        <p>Couldn&apos;t load {this.props.label}. Reload the page to pick up the latest version.</p>
      </Notice>
    );
  }
}
