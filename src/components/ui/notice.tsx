import * as React from "react";
import { AlertTriangle, Check, Info } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

export type NoticeTone = "neutral" | "info" | "warning" | "error" | "success";
export type NoticeVariant = "card" | "strip";

export interface NoticeProps {
  tone?: NoticeTone;
  variant?: NoticeVariant;
  /** Default icon for the tone when omitted; pass `null` to render no icon. */
  icon?: ReactNode;
  actions?: ReactNode;
  role?: "alert" | "status" | "note";
  className?: string;
  iconClassName?: string;
  bodyClassName?: string;
  children?: ReactNode;
}

const TONE_ICON: Record<NoticeTone, LucideIcon> = {
  neutral: Info,
  info: Info,
  warning: AlertTriangle,
  error: AlertTriangle,
  success: Check,
};

export function Notice({
  tone = "neutral",
  variant = "card",
  icon,
  actions,
  role,
  className,
  iconClassName,
  bodyClassName,
  children,
}: NoticeProps) {
  const ToneIcon = TONE_ICON[tone];
  const resolvedIcon = icon === undefined ? <ToneIcon size={14} /> : icon;
  return (
    <div
      data-slot="notice"
      data-tone={tone}
      data-variant={variant}
      role={role ?? (tone === "warning" || tone === "error" ? "alert" : "status")}
      className={className}
    >
      <div data-slot="notice-inner">
        <div data-slot="notice-main">
          {resolvedIcon !== null && (
            <span data-slot="notice-icon" className={iconClassName} aria-hidden="true">
              {resolvedIcon}
            </span>
          )}
          <div data-slot="notice-body" className={bodyClassName}>
            {children}
          </div>
        </div>
        {actions != null && <div data-slot="notice-actions">{actions}</div>}
      </div>
    </div>
  );
}
