import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { ContainerDialogProps } from "./ContainerDialog.tsx";

export default function DialogSurface({
  title,
  className = "",
  role,
  description,
  dispatch,
  busy = false,
  returnFocus,
  children,
}: ContainerDialogProps) {
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  useEffect(() => {
    return () => {
      const target = returnFocusRef.current?.();
      if (target?.isConnected) target.focus();
    };
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) dispatch({ type: "close" });
      }}
    >
      <DialogContent
        showCloseButton={false}
        overlayClassName="z-[200]"
        aria-modal="true"
        {...(role ? { role } : {})}
        {...(description ? {} : { "aria-describedby": undefined })}
        className={cn(
          "container-dialog z-[200] max-h-[min(76dvh,660px)] w-[calc(100vw-2rem)] max-w-[520px] gap-0 overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover p-0 text-popover-foreground shadow-[var(--shadow-modal)]",
          className,
        )}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          const target = event.currentTarget;
          if (!(target instanceof HTMLElement)) return;
          const firstInput = target.querySelector<HTMLElement>("input, select");
          if (firstInput) {
            event.preventDefault();
            firstInput.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current?.();
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader className="flex flex-row items-center justify-between space-y-0 px-5 pt-4 pb-2 text-left">
          <DialogTitle className="m-0 text-base font-semibold leading-snug tracking-tight">
            {title}
          </DialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-9 w-9 shrink-0 text-muted-foreground hover:text-foreground max-sm:h-10 max-sm:w-10"
            aria-label={`Close ${title}`}
            disabled={busy}
            onClick={() => {
              if (!busy) dispatch({ type: "close" });
            }}
          >
            <X size={18} aria-hidden="true" />
          </Button>
        </DialogHeader>
        {description && (
          <DialogDescription className="dialog-lead m-0 px-5 pt-1 pb-0">
            {description}
          </DialogDescription>
        )}
        {children}
      </DialogContent>
    </Dialog>
  );
}
