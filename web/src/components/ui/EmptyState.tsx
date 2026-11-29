import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./cn.ts";
import { Icon } from "./FileIcon.tsx";

export interface EmptyStateProps {
  /** 16px monochrome Lucide icon inside a 40×40 bordered container. */
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  /** Optional CTA button or `KeyHint` (`⌘↵ Run cell`). */
  action?: ReactNode;
  className?: string;
}

/**
 * Quiet centered empty state used in panes, filtered trees, and unrun cells (DESIGN.md §6).
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center gap-2 py-8 px-4",
        className,
      )}
    >
      <div className="w-10 h-10 mb-1 grid place-items-center rounded-lg border border-border-default text-text-tertiary">
        <Icon icon={icon} size={16} />
      </div>
      <h3 className="m-0 text-[14px] font-semibold leading-5 text-text-primary">
        {title}
      </h3>
      {description && (
        <p className="m-0 mb-2 max-w-[320px] text-[13px] leading-5 text-text-secondary">
          {description}
        </p>
      )}
      {action}
    </div>
  );
}
