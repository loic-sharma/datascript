import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./Button.tsx";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";
import { IconButton } from "./IconButton.tsx";

export type ToastVariant = "success" | "error" | "warning" | "info" | "neutral";

export interface ToastProps {
  variant?: ToastVariant;
  /** Message body (supports inline monospace paths and tabular numbers). */
  children: ReactNode;
  /** Optional single ghost action (e.g. `Show` or `Undo`). */
  actionLabel?: string;
  onAction?: () => void;
  /** Optional dismiss handler; renders a 24px close `IconButton`. */
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
}

const TOAST_ICON: Record<
  ToastVariant,
  { icon: LucideIcon; colorClass: string; role: "status" | "alert" }
> = {
  success: { icon: CheckCircle2, colorClass: "text-success", role: "status" },
  error: { icon: AlertCircle, colorClass: "text-error", role: "alert" },
  warning: { icon: AlertTriangle, colorClass: "text-warning", role: "alert" },
  info: { icon: Info, colorClass: "text-info", role: "status" },
  neutral: { icon: Info, colorClass: "text-text-tertiary", role: "status" },
};

/**
 * Floating transient notification on `--surface-overlay` with `--shadow-overlay` (DESIGN.md §4, §6).
 */
export function Toast({
  variant = "neutral",
  children,
  actionLabel,
  onAction,
  onDismiss,
  dismissLabel = "Dismiss notification",
  className,
}: ToastProps) {
  const cfg = TOAST_ICON[variant];

  return (
    <div
      role={cfg.role}
      className={cn(
        "inline-flex items-center gap-3 py-2 pl-3 pr-2 rounded-md border border-border-default bg-surface-overlay text-[13px] leading-5 text-text-primary shadow-overlay tabular-nums",
        className,
      )}
    >
      <Icon icon={cfg.icon} size={16} className={cfg.colorClass} />
      <span className="min-w-0">{children}</span>
      {actionLabel && onAction && (
        <Button variant="ghost" size="sm" onClick={onAction}>
          {actionLabel}
        </Button>
      )}
      {onDismiss && (
        <IconButton aria-label={dismissLabel} onClick={onDismiss}>
          <Icon icon={X} size={16} />
        </IconButton>
      )}
    </div>
  );
}
