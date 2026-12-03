import { emptyArtPath, type EmptyState } from "../shared/empty-state-art.ts";

export function EmptyStateArt({ state }: { state: EmptyState }) {
  const src = emptyArtPath(state);
  return (
    <img
      className="empty-state-art"
      src={src}
      referrerPolicy="no-referrer"
      alt=""
      width={176}
      height={112}
      onError={({ currentTarget }) => {
        if (currentTarget.getAttribute("src") === src) currentTarget.src = src + "?default";
      }}
    />
  );
}

/** A completed listing. Its caller owns the caption and decides when art applies. */
export function ListingEmptyState({
  state,
  children,
  className,
  captionClassName = "",
}: {
  state?: EmptyState | null;
  children: import("react").ReactNode;
  className: string;
  captionClassName?: string;
}) {
  return (
    <div className={`pages-empty ${className}`} data-illustrated={state ? "true" : undefined}>
      {state && <EmptyStateArt state={state} />}
      <p className={`pages-empty-caption muted ${captionClassName}`}>{children}</p>
    </div>
  );
}
