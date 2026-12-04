import { Skeleton } from "@/components/ui/skeleton";

export type ListSkeletonVariant = "list" | "grid" | "inbox";

export type ListSkeletonProps = {
  variant?: ListSkeletonVariant;
  count?: number;
  label?: string;
  className?: string;
};

const ROW_WIDTHS_PCT = [42, 54, 36, 60, 46];

/**
 * Design Law #6 shimmer placeholders matching Pages' list, card-grid, and inbox
 * layouts while preserving an accessible `role="status"` announcement.
 */
export function ListSkeleton({
  variant = "list",
  count = variant === "grid" ? 6 : 4,
  label = "Loading…",
  className = "",
}: ListSkeletonProps) {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const items = Array.from({ length: safeCount }, (_, index) => index);
  return (
    <div role="status" className={className}>
      <span className="sr-only">{label}</span>
      {variant === "grid" ? (
        <div className="index-grid w-full" aria-hidden="true">
          {items.map((index) => (
            <div
              key={index}
              className="index-card"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "0.75rem",
                padding: "0.75rem",
                borderRadius: "var(--radius-lg)",
                border: "1px solid var(--border)",
                background: "var(--card)",
                pointerEvents: "none",
              }}
            >
              <Skeleton
                style={{ width: "100%", height: "8rem", animationDelay: `${index * 60}ms` }}
              />
              <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                <Skeleton
                  style={{
                    height: "1rem",
                    width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                    animationDelay: `${index * 60 + 30}ms`,
                  }}
                />
                <Skeleton
                  style={{
                    height: "0.75rem",
                    width: "6rem",
                    animationDelay: `${index * 60 + 60}ms`,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : variant === "inbox" ? (
        <div
          className="w-full"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "0.5rem",
            paddingBlock: "0.5rem",
          }}
          aria-hidden="true"
        >
          {items.map((index) => (
            <div
              key={index}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "0.75rem",
                padding: "0.75rem",
                borderRadius: "var(--radius-lg)",
                border: "1px solid var(--border)",
              }}
            >
              <Skeleton
                style={{
                  width: "1.75rem",
                  height: "1.75rem",
                  borderRadius: "9999px",
                  flexShrink: 0,
                  animationDelay: `${index * 60}ms`,
                }}
              />
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.5rem",
                  minWidth: 0,
                  flex: 1,
                }}
              >
                <Skeleton
                  style={{
                    height: "1rem",
                    width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                    animationDelay: `${index * 60 + 30}ms`,
                  }}
                />
                <Skeleton
                  style={{
                    height: "0.75rem",
                    width: "80%",
                    animationDelay: `${index * 60 + 60}ms`,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div
          className="w-full"
          style={{ display: "flex", flexDirection: "column" }}
          aria-hidden="true"
        >
          {items.map((index) => (
            <div
              key={index}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.75rem",
                minHeight: "52px",
                padding: "0.625rem 0.5rem",
                borderTop: index === 0 ? "none" : "1px solid var(--border)",
              }}
            >
              <Skeleton
                style={{
                  width: "1rem",
                  height: "1rem",
                  flexShrink: 0,
                  animationDelay: `${index * 60}ms`,
                }}
              />
              <Skeleton
                style={{
                  height: "1rem",
                  width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                  animationDelay: `${index * 60 + 30}ms`,
                }}
              />
              <Skeleton
                style={{
                  marginLeft: "auto",
                  height: "0.75rem",
                  width: "5rem",
                  flexShrink: 0,
                  animationDelay: `${index * 60 + 60}ms`,
                }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
