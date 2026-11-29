import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  X,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";
import { IconButton } from "./IconButton.tsx";

export type BannerSeverity = "warning" | "error" | "info" | "success" | "neutral";

export interface BannerProps {
  /**
   * Severity selects the 3px clipped left edge and icon color.
   * `neutral` omits the left edge and uses a dim `--text-tertiary` icon (DESIGN.md §6, §8).
   */
  severity?: BannerSeverity;
  /** Optional custom icon (primarily for `neutral` banners such as chart fallback). */
  icon?: LucideIcon;
  /** Bold lead sentence (`--text-primary`). */
  title: ReactNode;
  /** Supporting detail (`--text-secondary`). */
  description?: ReactNode;
  /** Right-aligned action controls (e.g. `Reload from disk`, danger-text `Overwrite disk`). */
  actions?: ReactNode;
  /** Optional dismiss callback; renders a 24px close `IconButton`. */
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
}

const SEVERITY_CONFIG: Record<
  BannerSeverity,
  { icon: LucideIcon; edgeClass: string; iconClass: string; role: "alert" | "status" }
> = {
  warning: {
    icon: AlertTriangle,
    edgeClass: "bg-warning",
    iconClass: "text-warning",
    role: "alert",
  },
  error: {
    icon: AlertCircle,
    edgeClass: "bg-error",
    iconClass: "text-error",
    role: "alert",
  },
  info: {
    icon: Info,
    edgeClass: "bg-info",
    iconClass: "text-info",
    role: "status",
  },
  success: {
    icon: CheckCircle2,
    edgeClass: "bg-success",
    iconClass: "text-success",
    role: "status",
  },
  neutral: {
    icon: Info,
    edgeClass: "bg-transparent",
    iconClass: "text-text-tertiary",
    role: "status",
  },
};

/**
 * Neutral-surface banner with a hairline border, clipped 3px severity edge, and colored icon
 * (DESIGN.md §6, §8).
 */
export function Banner({
  severity = "neutral",
  icon,
  title,
  description,
  actions,
  onDismiss,
  dismissLabel = "Dismiss banner",
  className,
}: BannerProps) {
  const cfg = SEVERITY_CONFIG[severity];
  const IconComp = icon ?? cfg.icon;

  return (
    <div
      role={cfg.role}
      className={cn(
        "relative overflow-hidden flex items-center gap-3 py-2 pr-3 pl-4 rounded-md border border-border-default bg-surface-banner text-[13px] leading-5",
        className,
      )}
    >
      {severity !== "neutral" && (
        <span
          aria-hidden="true"
          className={cn("absolute left-0 top-0 bottom-0 w-[3px]", cfg.edgeClass)}
        />
      )}
      <Icon icon={IconComp} size={16} className={cfg.iconClass} />
      <div className="flex-1 min-w-0">
        <strong className="font-semibold text-text-primary">{title}</strong>
        {description && (
          <>
            {" "}
            <span className="text-text-secondary">{description}</span>
          </>
        )}
      </div>
      {actions && (
        <div className="flex items-center gap-2 shrink-0">{actions}</div>
      )}
      {onDismiss && (
        <IconButton aria-label={dismissLabel} onClick={onDismiss}>
          <Icon icon={X} size={16} />
        </IconButton>
      )}
    </div>
  );
}
