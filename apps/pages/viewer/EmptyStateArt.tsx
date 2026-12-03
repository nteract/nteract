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
