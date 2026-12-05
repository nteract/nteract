import { ChevronDown, ChevronLeft, ChevronUp, Maximize2, Minimize2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import "./pane-header.css";

/**
 * Shared chrome for document side panes; each pane owns its content and state.
 */
export function PaneHeader({
  children,
  className = "",
}: {
  children: import("react").ReactNode;
  className?: string;
}) {
  return <div className={`pane-header ${className}`}>{children}</div>;
}

export function PaneBack({
  children,
  onClick,
  buttonRef,
  className = "",
}: {
  children: import("react").ReactNode;
  onClick: import("react").MouseEventHandler<HTMLButtonElement>;
  buttonRef?: import("react").Ref<HTMLButtonElement>;
  className?: string;
}) {
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="ghost"
      size="sm"
      className={`pane-back ${className}`.trim()}
      onClick={onClick}
    >
      <ChevronLeft size={17} aria-hidden="true" />
      {children}
    </Button>
  );
}

export function PaneNavigation({
  position,
  item,
  onStep,
  className = "",
}: {
  position: { index: number; total: number } | null | undefined;
  item: string;
  onStep: (delta: -1 | 1) => void;
  className?: string;
}) {
  return (
    <>
      {position && (
        <span className={`pane-position ${className}`}>
          <b>{position.index}</b> of {position.total}
        </span>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pane-icon-button"
        aria-label={`Previous ${item}`}
        disabled={!position || position.index <= 1}
        onClick={() => onStep(-1)}
      >
        <ChevronUp size={16} aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pane-icon-button"
        aria-label={`Next ${item}`}
        disabled={!position || position.index >= position.total}
        onClick={() => onStep(1)}
      >
        <ChevronDown size={16} aria-hidden="true" />
      </Button>
    </>
  );
}

export function PaneExpand({
  expanded = false,
  onClick,
  name,
  className = "",
}: {
  expanded?: boolean;
  onClick: import("react").MouseEventHandler<HTMLButtonElement>;
  name: string;
  className?: string;
}) {
  const label = `${expanded ? "Narrow" : "Expand"} ${name}`;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`pane-icon-button pane-expand ${className}`.trim()}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {expanded ? (
        <Minimize2 size={16} aria-hidden="true" />
      ) : (
        <Maximize2 size={16} aria-hidden="true" />
      )}
    </Button>
  );
}

export function PaneClose({
  onClick,
  label,
}: {
  onClick: import("react").MouseEventHandler<HTMLButtonElement>;
  label: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="pane-icon-button"
      aria-label={label}
      onClick={onClick}
    >
      <X size={18} aria-hidden="true" />
    </Button>
  );
}
