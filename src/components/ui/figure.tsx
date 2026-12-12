import type { ComponentProps, ReactNode } from "react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

/** Keep the chart renderer and its selection state in the author’s component. */
export function Figure({ className, ...props }: ComponentProps<"figure">) {
  return (
    <figure
      data-slot="figure"
      className={cn(
        "m-0 box-border flex min-w-0 flex-col gap-3 border border-solid border-foreground/25 bg-background p-[clamp(12px,2.4%,22px)] text-sm text-foreground tabular-nums [overflow-wrap:anywhere] [&>*]:min-w-0",
        className,
      )}
      {...props}
    />
  );
}

/** First child of Figure. Keep a numbered, editable caption in the Page itself. */
export function FigureHeader({
  title,
  meta,
  className,
  ...props
}: Omit<ComponentProps<"figcaption">, "title" | "children"> & {
  title: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <figcaption
      data-slot="figure-header"
      className={cn("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1", className)}
      {...props}
    >
      <strong className="text-[clamp(1rem,2.4vw,1.1875rem)] leading-tight tracking-tight">
        {title}
      </strong>
      {meta != null && <span className="text-[0.8125rem] text-muted-foreground">{meta}</span>}
    </figcaption>
  );
}

/** A controlled single choice. Re-selecting the active option keeps it selected. */
export function FigureControls({
  label,
  options,
  value,
  onValueChange,
  className,
}: {
  label: string;
  options: readonly (string | { value: string; label: string })[];
  value: string;
  onValueChange: (value: string) => void;
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      variant="outline"
      aria-label={label}
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
      className={cn("flex-wrap justify-start gap-1.5", className)}
    >
      {options.map((option) => {
        const item = typeof option === "string" ? { value: option, label: option } : option;
        return (
          <ToggleGroupItem
            key={item.value}
            value={item.value}
            className="h-auto min-h-[32px] max-w-full border-foreground/25 px-2.5 py-1 text-[0.8125rem] leading-tight whitespace-normal shadow-none data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground pointer-coarse:min-h-[44px]"
          >
            {item.label}
          </ToggleGroupItem>
        );
      })}
    </ToggleGroup>
  );
}

export function FigureLegend({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="figure-legend"
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.8125rem] leading-snug text-foreground/80",
        className,
      )}
      {...props}
    />
  );
}

export function FigureKey({
  mark = "square",
  color = "currentColor",
  children,
  className,
  ...props
}: ComponentProps<"span"> & { mark?: "square" | "line" | "dashed" | "dot" | "hatched" }) {
  const line = mark === "line" || mark === "dashed";
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)} {...props}>
      <span
        aria-hidden="true"
        className={cn(
          "shrink-0",
          line ? "w-5 border-t-2" : "size-2.5",
          mark === "dot" && "rounded-full",
        )}
        style={{
          color,
          ...(line
            ? { borderTopStyle: mark === "line" ? "solid" : "dashed" }
            : {
                background:
                  mark === "hatched"
                    ? "repeating-linear-gradient(-45deg, currentColor 0 1px, transparent 1px 4px)"
                    : "currentColor",
              }),
        }}
      />
      {children}
    </span>
  );
}

/** Reserve a line for values without announcing every pointer movement. */
export function FigureReadout({ className, ...props }: ComponentProps<"output">) {
  return (
    <output
      data-slot="figure-readout"
      aria-live="off"
      className={cn(
        "block min-h-5 text-[0.8125rem] leading-5 text-foreground/80 tabular-nums",
        className,
      )}
      {...props}
    />
  );
}
