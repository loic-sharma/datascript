import * as DialogPrimitive from "@radix-ui/react-dialog";
import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { cn } from "./cn.ts";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export interface DialogContentProps
  extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  /**
   * Set `alert` for destructive confirmations (`role="alertdialog"`, blocks outside-click
   * dismissal so reflexive clicks never confirm or discard silently; DESIGN.md §6).
   */
  variant?: "default" | "alert";
}

/**
 * Radix Dialog modal centered over a flat `--scrim` backdrop (no blur, no gradient) on
 * `--surface-overlay` (`460px` width, `8px` radius, `--shadow-overlay`, DESIGN.md §6, D-070).
 */
export const DialogContent = forwardRef<HTMLDivElement, DialogContentProps>(
  function DialogContent(
    {
      children,
      variant = "default",
      className,
      onInteractOutside,
      ...rest
    },
    ref,
  ) {
    const isAlert = variant === "alert";

    return (
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <DialogPrimitive.Content
          ref={ref}
          role={isAlert ? "alertdialog" : "dialog"}
          onInteractOutside={(event) => {
            if (isAlert) {
              event.preventDefault();
            }
            onInteractOutside?.(event);
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
            "w-[460px] max-w-[calc(100vw-32px)] rounded-lg border border-border-default bg-surface-overlay shadow-overlay outline-none",
            className,
          )}
          {...rest}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  },
);

export function DialogTitle({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <DialogPrimitive.Title
      className={cn(
        "m-0 px-4 pt-4 pb-1 font-sans text-[15px] font-semibold leading-5 text-text-primary",
        className,
      )}
    >
      {children}
    </DialogPrimitive.Title>
  );
}

export function DialogDescription({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <DialogPrimitive.Description
      className={cn("m-0 text-[13px] leading-5 text-text-secondary", className)}
    >
      {children}
    </DialogPrimitive.Description>
  );
}

export function DialogBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "px-4 pt-1 pb-4 flex flex-col gap-3 text-[13px] leading-5 text-text-secondary",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function DialogFooter({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "px-4 py-3 border-t border-border-subtle flex items-center justify-end gap-2",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Static dialog container sharing the exact surface styling of `DialogContent`, for inline
 * rendering in the design gallery.
 */
export function DialogSurface({
  title,
  role,
  children,
  footer,
  className,
}: {
  title: ReactNode;
  role?: "dialog" | "alertdialog";
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={role}
      aria-label={role && typeof title === "string" ? title : undefined}
      className={cn(
        "w-[460px] max-w-full rounded-lg border border-border-default bg-surface-overlay shadow-overlay",
        className,
      )}
    >
      <div className="px-4 pt-4 pb-1 font-sans text-[15px] font-semibold leading-5 text-text-primary">
        {title}
      </div>
      <DialogBody>{children}</DialogBody>
      {footer && <DialogFooter>{footer}</DialogFooter>}
    </div>
  );
}
