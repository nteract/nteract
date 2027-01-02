import { type ComponentProps, type ReactNode, useLayoutEffect, useRef } from "react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

/** Keep the chart renderer and its selection state in the author’s component. */
export function Figure({ className, ...props }: ComponentProps<"figure">) {
  return (
    <figure
      data-slot="figure"
      className={cn(
        "m-0 box-border flex min-w-0 flex-col gap-3 p-[clamp(12px,2.4%,22px)] text-sm text-foreground tabular-nums [overflow-wrap:anywhere] [&>*]:min-w-0",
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

type FigureControlsOptionsProps = {
  label: string;
  options: readonly (string | { value: string; label: string })[];
  value: string;
  onValueChange: (value: string) => void;
  variant?: "underline" | "filled";
  className?: string;
  children?: never;
};

type FigureControlsSlotProps = ComponentProps<"div"> & {
  options?: undefined;
};

/**
 * Controlled single choice (when `options` is passed) or a responsive flex-wrap
 * toolbar slot for composing multiple controls (when `children` is passed).
 */
export function FigureControls(props: FigureControlsOptionsProps | FigureControlsSlotProps) {
  if (props.options == null) {
    const { className, children, ...rest } = props;
    return (
      <div
        data-slot="figure-controls"
        className={cn("flex flex-wrap items-center gap-x-4 gap-y-2", className)}
        {...rest}
      >
        {children}
      </div>
    );
  }
  const { label, options, value, onValueChange, variant = "underline", className } = props;
  const filled = variant === "filled";
  return (
    <ToggleGroup
      data-slot="figure-controls"
      data-variant={variant}
      type="single"
      size="sm"
      variant={filled ? "outline" : "default"}
      aria-label={label}
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
      className={cn(
        "flex-wrap justify-start gap-y-1.5",
        filled ? "gap-x-1.5" : "gap-x-[18px]",
        className,
      )}
    >
      {options.map((option) => {
        const item = typeof option === "string" ? { value: option, label: option } : option;
        return (
          <ToggleGroupItem
            key={item.value}
            value={item.value}
            className={cn(
              "h-auto min-h-[32px] max-w-full leading-tight whitespace-normal shadow-none pointer-coarse:min-h-[44px]",
              filled
                ? "border-foreground/25 px-2.5 py-1 text-[0.8125rem] data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                : "relative px-px py-1 text-[13px] text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] hover:after:bg-border data-[state=on]:after:bg-current",
            )}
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
            ? {
                borderTopColor: "currentColor",
                borderTopStyle: mark === "line" ? "solid" : "dashed",
              }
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

/** Mount a DOM chart at the available width. Keep draw stable while only a readout changes. */
export function FigurePlot({
  draw,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "dangerouslySetInnerHTML" | "ref"> & {
  draw: (width: number) => Element;
}) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    let width = 0;
    const update = () => {
      const next = el.clientWidth;
      if (!next || next === width) return;
      width = next;
      el.replaceChildren(draw(width));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      observer.disconnect();
      el.replaceChildren();
    };
  }, [draw]);

  return (
    <div
      ref={host}
      data-slot="figure-plot"
      className={cn("min-w-0 w-full", className)}
      {...props}
    />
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
