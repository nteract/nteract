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
              className="index-card pointer-events-none flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
            >
              <Skeleton
                className="h-32 w-full rounded-md"
                style={{ animationDelay: `${index * 60}ms` }}
              />
              <div className="flex flex-col gap-2">
                <Skeleton
                  className="h-4"
                  style={{
                    width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                    animationDelay: `${index * 60 + 30}ms`,
                  }}
                />
                <Skeleton className="h-3 w-24" style={{ animationDelay: `${index * 60 + 60}ms` }} />
              </div>
            </div>
          ))}
        </div>
      ) : variant === "inbox" ? (
        <div className="flex w-full flex-col gap-2.5 py-2" aria-hidden="true">
          {items.map((index) => (
            <div
              key={index}
              className="flex items-start gap-3 rounded-lg border border-border px-3.5 py-3"
            >
              <Skeleton
                className="h-7 w-7 shrink-0 rounded-full"
                style={{ animationDelay: `${index * 60}ms` }}
              />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton
                  className="h-4"
                  style={{
                    width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                    animationDelay: `${index * 60 + 30}ms`,
                  }}
                />
                <Skeleton
                  className="h-3 w-4/5"
                  style={{ animationDelay: `${index * 60 + 60}ms` }}
                />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex w-full flex-col divide-y divide-border" aria-hidden="true">
          {items.map((index) => (
            <div key={index} className="flex min-h-[52px] items-center gap-3 px-2 py-2.5">
              <Skeleton
                className="h-4 w-4 shrink-0 rounded-sm"
                style={{ animationDelay: `${index * 60}ms` }}
              />
              <Skeleton
                className="h-4"
                style={{
                  width: `${ROW_WIDTHS_PCT[index % ROW_WIDTHS_PCT.length]}%`,
                  animationDelay: `${index * 60 + 30}ms`,
                }}
              />
              <Skeleton
                className="ml-auto h-3 w-20 shrink-0"
                style={{ animationDelay: `${index * 60 + 60}ms` }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
