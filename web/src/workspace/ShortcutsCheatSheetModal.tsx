import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useMemo, useRef } from "react";
import { cn } from "../components/ui/cn.ts";
import { Icon, IconButton, Kbd, KbdGroup } from "../components/ui/index.ts";
import {
  escapeKeyDisplay,
  formatShortcutKeys,
  isMacPlatform,
} from "./platform.ts";

export interface ShortcutsCheatSheetModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional centralized focus-restoration handler shared across workspace shortcut overlays. */
  onOverlayCloseAutoFocus?: (event: Event, skipRestore: boolean) => void;
}

interface ShortcutRow {
  readonly label: string;
  /** Alternative key combos separated by `/` (each combo is rendered as a `KbdGroup`). */
  readonly combos: readonly (readonly string[])[];
}

interface ShortcutSection {
  readonly title: string;
  readonly rows: readonly ShortcutRow[];
}

/**
 * Keyboard shortcuts cheat sheet modal (`?` or Command Palette; WEB_UI.md §5).
 * Displays OS-appropriate keycaps (`⌘`/`⇧`/`⌥`/`⎋` on macOS, `Ctrl`/`Shift`/`Alt`/`Esc` elsewhere)
 * organized into Execution, Workspace & Navigation, Cell Command Mode, and File Explorer.
 */
export function ShortcutsCheatSheetModal({
  open,
  onOpenChange,
  onOverlayCloseAutoFocus,
}: ShortcutsCheatSheetModalProps) {
  const mac = isMacPlatform();
  const escKey = useMemo(() => escapeKeyDisplay(), []);
  const localReturnFocusElRef = useRef<HTMLElement | null>(null);

  const sections = useMemo<readonly ShortcutSection[]>(() => {
    const mod = (key: string, opts?: { shift?: boolean; alt?: boolean }) =>
      formatShortcutKeys(key, { mod: true, ...opts });
    const shift = (key: string) => formatShortcutKeys(key, { shift: true });
    const alt = (key: string) => formatShortcutKeys(key, { alt: true });
    const deleteCombo = mac ? ["⌘", "⌫"] : ["Del"];
    const actionsMenuCombos = mac
      ? [shift("F10")]
      : [shift("F10"), ["Menu"]];

    return [
      {
        title: "Execution",
        rows: [
          { label: "Run cell / render Markdown", combos: [mod("↵")] },
          { label: "Run / render cell & advance", combos: [shift("↵")] },
          {
            label: "Run statement at cursor",
            combos: [mod("↵", { alt: true })],
          },
          { label: "Run all cells", combos: [mod("↵", { shift: true })] },
          { label: "Cancel running query", combos: [mod(".")] },
        ],
      },
      {
        title: "Workspace & Navigation",
        rows: [
          {
            label: "Command Palette",
            combos: [mod("K"), mod("P", { shift: true })],
          },
          { label: "Quick Open file or table", combos: [mod("P")] },
          { label: "Toggle Files sidebar", combos: [mod("B")] },
          {
            label: "Focus File Explorer",
            combos: [mod("E", { shift: true })],
          },
          {
            label: "Toggle Inspector sidebar",
            combos: [mod("B", { shift: true })],
          },
          { label: "Save / Save Scratchpad", combos: [mod("S")] },
          {
            label: "Close active tab (outside text inputs)",
            combos: [alt("W")],
          },
          {
            label: "New Scratchpad (outside text inputs)",
            combos: [alt("N")],
          },
          { label: "Toggle line comment (in editor)", combos: [mod("/")] },
        ],
      },
      {
        title: "Cell Command Mode",
        rows: [
          { label: "Enter Command Mode from editor", combos: [[escKey]] },
          { label: "Enter Edit Mode on selected cell", combos: [["↵"]] },
          {
            label: "Select next / previous cell",
            combos: [["j"], ["↓"], ["k"], ["↑"]],
          },
          {
            label: "Reorder cell up / down",
            combos: [shift("↑"), shift("↓")],
          },
          {
            label: "Reorder cell up / down (Vim)",
            combos: [shift("K"), shift("J")],
          },
          {
            label: "Insert DataScript cell above / below",
            combos: [["a"], ["b"]],
          },
          {
            label: "Convert cell to Markdown / DataScript",
            combos: [["m"], ["y"]],
          },
          { label: "Delete selected cell", combos: [["d", "d"]] },
          { label: "Undo last cell structure change", combos: [["z"]] },
          { label: "Cut / copy / paste cell", combos: [["x"], ["c"], ["v"]] },
          { label: "Collapse / expand cell output", combos: [["o"]] },
          { label: "Open keyboard shortcuts", combos: [["?"]] },
        ],
      },
      {
        title: "File Explorer",
        rows: [
          { label: "Move focus up / down", combos: [["↑"], ["↓"]] },
          {
            label: "First / last / page",
            combos: [["Home"], ["End"], ["PgUp"], ["PgDn"]],
          },
          {
            label: "Expand / collapse or go to parent",
            combos: [["→"], ["←"]],
          },
          { label: "Open file & focus / insert table", combos: [["↵"]] },
          {
            label: "Open file (stay in tree) / select table",
            combos: [["Space"]],
          },
          { label: "Rename / delete file or folder", combos: [["F2"], deleteCombo] },
          { label: "Open row actions menu", combos: actionsMenuCombos },
          { label: "Jump to row by name", combos: [["a–z"]] },
          { label: "Return focus to active document", combos: [[escKey]] },
        ],
      },
    ];
  }, [escKey, mac]);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim" />
        <DialogPrimitive.Content
          aria-label="Keyboard shortcuts"
          data-testid="shortcuts-cheat-sheet-modal"
          onOpenAutoFocus={() => {
            if (!onOverlayCloseAutoFocus) {
              const active = document.activeElement;
              localReturnFocusElRef.current =
                active instanceof HTMLElement && active !== document.body
                  ? active
                  : null;
            }
          }}
          onCloseAutoFocus={(e) => {
            if (onOverlayCloseAutoFocus) {
              onOverlayCloseAutoFocus(e, false);
              return;
            }
            const prevEl = localReturnFocusElRef.current;
            localReturnFocusElRef.current = null;
            if (prevEl && prevEl.isConnected) {
              e.preventDefault();
              prevEl.focus();
            }
          }}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2",
            "w-[720px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-80px)] flex flex-col",
            "rounded-lg border border-border-default bg-surface-overlay shadow-overlay outline-none overflow-hidden",
          )}
        >
          {/* Header */}
          <div className="h-12 shrink-0 px-4 flex items-center gap-2 border-b border-border-subtle">
            <DialogPrimitive.Title className="m-0 font-sans text-[15px] font-semibold leading-5 text-text-primary">
              Keyboard shortcuts
            </DialogPrimitive.Title>
            <span className="font-mono text-[11px] leading-4 text-text-tertiary">
              {mac ? "macOS" : "Windows / Linux"}
            </span>
            <DialogPrimitive.Description className="sr-only">
              Reference of global, execution, Cell Command Mode, and File
              Explorer keyboard shortcuts.
            </DialogPrimitive.Description>
            <DialogPrimitive.Close asChild>
              <IconButton
                aria-label="Close keyboard shortcuts"
                data-testid="shortcuts-close-button"
                className="ml-auto"
              >
                <Icon icon={X} size={16} />
              </IconButton>
            </DialogPrimitive.Close>
          </div>

          {/* Body: balanced two-column layout on desktop (Left: Workspace + File Explorer, Right: Execution + Cell Command Mode) */}
          <div
            role="region"
            tabIndex={0}
            aria-label="Keyboard shortcuts list"
            className="flex-1 min-h-0 overflow-y-auto p-4 grid grid-cols-1 md:grid-cols-2 gap-6 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent"
          >
            <div className="flex flex-col gap-5">
              {[sections[1]!, sections[3]!].map((section) => (
                <section key={section.title} className="flex flex-col gap-2">
                  <h3 className="m-0 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                    {section.title}
                  </h3>
                  <div className="flex flex-col divide-y divide-border-subtle">
                    {section.rows.map((row) => (
                      <div
                        key={row.label}
                        className="py-2 flex items-center justify-between gap-3 text-[13px] leading-5"
                      >
                        <span className="text-text-secondary">{row.label}</span>
                        <span className="shrink-0 inline-flex items-center gap-1.5">
                          {row.combos.map((combo, idx) => (
                            <span
                              key={idx}
                              className="inline-flex items-center gap-1.5"
                            >
                              {idx > 0 && (
                                <span className="text-[11px] text-text-tertiary">
                                  /
                                </span>
                              )}
                              <KbdGroup keys={combo} />
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>

            <div className="flex flex-col gap-5">
              {[sections[0]!, sections[2]!].map((section) => (
                <section key={section.title} className="flex flex-col gap-2">
                  <h3 className="m-0 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                    {section.title}
                  </h3>
                  {section.title === "Cell Command Mode" && (
                    <p className="m-0 text-[12px] leading-4 text-text-tertiary">
                      Press <Kbd>{escKey}</Kbd> from an editor to select the cell
                      frame, then use single-key commands.
                    </p>
                  )}
                  <div className="flex flex-col divide-y divide-border-subtle">
                    {section.rows.map((row) => (
                      <div
                        key={row.label}
                        className="py-2 flex items-center justify-between gap-3 text-[13px] leading-5"
                      >
                        <span className="text-text-secondary">{row.label}</span>
                        <span className="shrink-0 inline-flex items-center gap-1.5">
                          {row.combos.map((combo, idx) => (
                            <span
                              key={idx}
                              className="inline-flex items-center gap-1.5"
                            >
                              {idx > 0 && (
                                <span className="text-[11px] text-text-tertiary">
                                  /
                                </span>
                              )}
                              <KbdGroup keys={combo} />
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>

          {/* Footer */}
          <div className="px-4 py-2 border-t border-border-subtle flex items-center justify-between text-[12px] leading-4 text-text-tertiary select-none">
            <span>
              All actions are also available in the Command Palette.
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>{escKey}</Kbd>
              <span>close</span>
            </span>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
