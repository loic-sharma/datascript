import {
  AlertCircle,
  AlertTriangle,
  Command,
  Loader2,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pin,
  PinOff,
  Play,
  Plus,
  Save,
  Square,
  Sun,
  X,
} from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Button,
  FileIcon,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  type FileIconKind,
} from "../components/ui/index.ts";
import { cn } from "../components/ui/cn.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import { disambiguateTabHints } from "./paths.ts";
import { formatShortcutKeys } from "./platform.ts";
import {
  canReplaceInitialScratchpad,
  getClosableOtherTabIds,
  getClosableUnpinnedTabIds,
} from "./tabHelpers.ts";
import {
  getTabDisplayPath,
  getTabSaveStatus,
  getTabSaveStatusLabel,
  isNonDataScriptTab,
  type OpenTab,
  type TabSaveStatus,
} from "./types.ts";

export interface TabBarProps {
  tabs: readonly OpenTab[];
  activeTabId: string;
  leftOpen: boolean;
  rightOpen: boolean;
  resolvedTheme: ResolvedTheme;
  isActiveTabRunning?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onTogglePinTab: (tabId: string) => void;
  onCloseOtherTabs: (keepTabId: string) => void;
  onCloseUnpinnedTabs: () => void;
  onNewScratchpad: () => void;
  onSaveScratchpad: () => void;
  onRunAll?: () => void;
  onCancelActiveTab?: () => void;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onToggleTheme: () => void;
  onOpenCommandPalette?: () => void;
}

function tabFileIconKind(tab: OpenTab): FileIconKind {
  if (tab.kind === "script") {
    return "script";
  }
  if (tab.kind === "text") {
    return "text";
  }
  if (tab.kind === "markdown") {
    return "markdown";
  }
  if (tab.kind === "data") {
    return "data";
  }
  return "notebook";
}

function renderTabStatusIndicator(
  status: Exclude<TabSaveStatus, "saved" | "read_only" | "temporary">,
  fadeOnSlotHover: boolean,
) {
  const fadeCls = fadeOnSlotHover
    ? "transition-opacity duration-100 group-hover/slot:opacity-0 group-focus-within/slot:opacity-0"
    : "";

  if (status === "saving") {
    return (
      <span
        data-testid="tab-status-icon"
        data-status="saving"
        aria-label="Saving"
        className={cn(
          "inline-grid place-items-center text-text-tertiary",
          fadeCls,
        )}
      >
        <Icon icon={Loader2} size={12} className="ds-spin" />
      </span>
    );
  }
  if (status === "conflict" || status === "large_warning") {
    return (
      <span
        data-testid="tab-status-icon"
        data-status={status}
        aria-label={
          status === "large_warning"
            ? "Large file — confirm to open"
            : "Changed on disk"
        }
        className={cn("inline-grid place-items-center text-warning", fadeCls)}
      >
        <Icon icon={AlertTriangle} size={12} />
      </span>
    );
  }
  if (status === "error" || status === "load_error" || status === "too_large") {
    return (
      <span
        data-testid="tab-status-icon"
        data-status={status}
        aria-label={
          status === "too_large"
            ? "File too large"
            : status === "load_error"
              ? "Could not open"
              : "Save failed"
        }
        className={cn("inline-grid place-items-center text-error", fadeCls)}
      >
        <Icon icon={AlertCircle} size={12} />
      </span>
    );
  }
  return (
    <span
      data-testid="tab-status-icon"
      data-status="unsaved"
      aria-label="Unsaved"
      className={cn("w-2 h-2 rounded-full bg-text-secondary", fadeCls)}
    />
  );
}

function TabLeadingSlot({
  tab,
  isActive,
  isPinned,
  onTogglePin,
}: {
  tab: OpenTab;
  isActive: boolean;
  isPinned: boolean;
  onTogglePin: () => void;
}) {
  const iconEl = (
    <FileIcon
      kind={tabFileIconKind(tab)}
      className={cn(
        isActive ? "text-text-secondary" : "text-current",
        !isPinned &&
          "transition-opacity duration-100 group-hover/tab:opacity-0 group-focus-within/pin:opacity-0",
      )}
    />
  );

  if (isPinned) {
    return (
      <span className="w-5 h-5 shrink-0 inline-grid place-items-center">
        {iconEl}
      </span>
    );
  }

  // Layer the Pin button over the 20×20px file icon on hover or keyboard focus (mirroring
  // `TabTrailingSlot`'s status-to-Close overlay) so unpinned tabs keep a fixed width (zero layout
  // shift), keep full title width, stay visually quiet until hovered, and never clip focus rings.
  return (
    <span className="group/pin relative w-5 h-5 shrink-0 inline-grid place-items-center">
      {iconEl}
      <Tooltip content="Pin tab" side="bottom" align="center">
        <IconButton
          size="xs"
          aria-label={`Pin ${tab.title}`}
          data-testid="tab-pin-button"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          className="absolute inset-0 opacity-0 group-hover/tab:opacity-100 group-focus-within/pin:opacity-100 focus-visible:opacity-100"
        >
          <Icon icon={Pin} size={12} />
        </IconButton>
      </Tooltip>
    </span>
  );
}

function TabTrailingSlot({
  tabTitle,
  status,
  isActive,
  isPinned,
  onTogglePin,
  onClose,
}: {
  tabTitle: string;
  status: TabSaveStatus;
  isActive: boolean;
  isPinned: boolean;
  onTogglePin: () => void;
  onClose: () => void;
}) {
  if (isPinned) {
    return (
      <span className="shrink-0 inline-flex items-center gap-1">
        {status !== "saved" &&
          status !== "read_only" &&
          status !== "temporary" && (
          <span className="w-4 h-5 inline-grid place-items-center shrink-0">
            {renderTabStatusIndicator(status, false)}
          </span>
        )}
        <span className="w-5 h-5 shrink-0 inline-grid place-items-center">
          <Tooltip content="Unpin tab" side="bottom" align="center">
            <IconButton
              size="xs"
              aria-label={`Unpin ${tabTitle}`}
              data-testid="tab-pin-button"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin();
              }}
              className={cn(
                isActive
                  ? "text-text-secondary hover:text-text-primary"
                  : "text-text-tertiary hover:text-text-primary",
              )}
            >
              <Icon icon={Pin} size={12} />
            </IconButton>
          </Tooltip>
        </span>
      </span>
    );
  }

  const closeVisibilityCls = isActive
    ? "opacity-100"
    : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100 focus-visible:opacity-100";

  if (status === "saved" || status === "read_only" || status === "temporary") {
    return (
      <span className="w-5 h-5 shrink-0 inline-grid place-items-center">
        <IconButton
          size="xs"
          aria-label={`Close ${tabTitle}`}
          data-testid="tab-close-button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className={closeVisibilityCls}
        >
          <Icon icon={X} size={12} />
        </IconButton>
      </span>
    );
  }

  // Overlay the Close button over the status icon with opacity rather than `display: none` so
  // keyboard users can always reach and trigger Close on Scratchpads, saving, and conflicted tabs.
  return (
    <span className="group/slot relative w-5 h-5 shrink-0 inline-grid place-items-center">
      {renderTabStatusIndicator(status, true)}
      <IconButton
        size="xs"
        aria-label={`Close ${tabTitle}`}
        data-testid="tab-close-button"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute inset-0 opacity-0 group-hover/slot:opacity-100 group-focus-within/slot:opacity-100 focus-visible:opacity-100"
      >
        <Icon icon={X} size={12} />
      </IconButton>
    </span>
  );
}

/**
 * Center pane 40px header: multi-file tab bar (D-069, DESIGN.md §6, WEB_UI.md §4.2).
 * Each tab shows its file icon, name, optional disambiguating folder hint, and save state, with
 * full path + save state in its tooltip. No path breadcrumb.
 */
export function TabBar({
  tabs,
  activeTabId,
  leftOpen,
  rightOpen,
  resolvedTheme,
  isActiveTabRunning = false,
  onSelectTab,
  onCloseTab,
  onTogglePinTab,
  onCloseOtherTabs,
  onCloseUnpinnedTabs,
  onNewScratchpad,
  onSaveScratchpad,
  onRunAll,
  onCancelActiveTab,
  onToggleLeft,
  onToggleRight,
  onToggleTheme,
  onOpenCommandPalette,
}: TabBarProps) {
  const hints = useMemo(
    () =>
      disambiguateTabHints(
        tabs.map((t) => ({
          id: t.id,
          path: getTabDisplayPath(t),
          title: t.title,
        })),
      ),
    [tabs],
  );
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const tabElementRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const contextCloseActionRef = useRef<"normal" | "close">("normal");
  const [contextMenuTabId, setContextMenuTabId] = useState<string | null>(null);
  const pinnedCount = useMemo(
    () => tabs.reduce((count, t) => count + (t.pinned ? 1 : 0), 0),
    [tabs],
  );
  const closableOtherForActive = useMemo(
    () => (activeTab ? getClosableOtherTabIds(tabs, activeTab.id).length : 0),
    [tabs, activeTab],
  );
  const canCloseUnpinned = useMemo(
    () =>
      !canReplaceInitialScratchpad(tabs) &&
      getClosableUnpinnedTabIds(tabs).length > 0,
    [tabs],
  );

  const toggleFilesKeys = useMemo(
    () => formatShortcutKeys("B", { mod: true }),
    [],
  );
  const toggleInspectorKeys = useMemo(
    () => formatShortcutKeys("B", { mod: true, shift: true }),
    [],
  );
  const saveKeys = useMemo(() => formatShortcutKeys("S", { mod: true }), []);
  const runAllKeys = useMemo(
    () => formatShortcutKeys("↵", { mod: true, shift: true }),
    [],
  );
  const stopKeys = useMemo(() => formatShortcutKeys(".", { mod: true }), []);
  const newScratchpadKeys = useMemo(
    () => formatShortcutKeys("N", { alt: true }),
    [],
  );
  const closeTabKeys = useMemo(
    () => formatShortcutKeys("W", { alt: true }),
    [],
  );
  const commandPaletteKeys = useMemo(
    () => formatShortcutKeys("K", { mod: true }),
    [],
  );

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    index: number,
    tabId: string,
  ) => {
    // Ignore events originating from nested controls (e.g. the Close IconButton).
    if (event.target !== event.currentTarget) {
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectTab(tabId);
      return;
    }

    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }

    if (nextIndex !== null) {
      event.preventDefault();
      const targetTab = tabs[nextIndex];
      if (targetTab) {
        onSelectTab(targetTab.id);
        tabElementRefs.current.get(targetTab.id)?.focus();
      }
    }
  };

  return (
    <header className="h-10 shrink-0 flex items-center gap-1 pl-2 pr-2 bg-surface-sunken border-b border-border-subtle">
      {/* Left sidebar toggle */}
      <Tooltip
        content="Toggle files"
        shortcut={toggleFilesKeys}
        side="bottom"
        align="start"
      >
        <IconButton
          aria-label="Toggle files"
          aria-expanded={leftOpen}
          data-testid="toggle-left-pane"
          onClick={onToggleLeft}
        >
          <Icon icon={PanelLeft} size={16} />
        </IconButton>
      </Tooltip>

      {/* Open file tabs + adjacent New Scratchpad button */}
      <div className="self-stretch flex items-stretch flex-1 min-w-0 ml-1 -mb-px border-l border-border-subtle">
        <div
          role="tablist"
          aria-label="Open files"
          data-testid="tab-bar"
          className="self-stretch flex items-stretch min-w-0 overflow-x-auto"
        >
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeTabId;
            const isPinned = Boolean(tab.pinned);
            const isLastPinnedBeforeUnpinned =
              isPinned &&
              index === pinnedCount - 1 &&
              pinnedCount < tabs.length;
            const status = getTabSaveStatus(tab);
            const statusLabel = getTabSaveStatusLabel(status);
            const displayPath = getTabDisplayPath(tab);
            const pathOrTitle = displayPath ?? tab.title;
            const tooltipText = isPinned
              ? `${pathOrTitle} · Pinned · ${statusLabel}`
              : `${pathOrTitle} · ${statusLabel}`;
            const hint = hints[tab.id];
            const isContextOpen = contextMenuTabId === tab.id;
            const closableOthersForTab = getClosableOtherTabIds(
              tabs,
              tab.id,
            ).length;

            return (
              <Menu
                key={tab.id}
                open={isContextOpen}
                onOpenChange={(open) => {
                  if (!open && contextMenuTabId === tab.id) {
                    setContextMenuTabId(null);
                  }
                }}
              >
                <div
                  ref={(el) => {
                    if (el) {
                      tabElementRefs.current.set(tab.id, el);
                    } else {
                      tabElementRefs.current.delete(tab.id);
                    }
                  }}
                  id={`tab-${tab.id}`}
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  aria-controls={`tabpanel-${tab.id}`}
                  data-testid="open-tab"
                  data-tab-id={tab.id}
                  data-tab-kind={tab.kind}
                  data-tab-path={displayPath ?? ""}
                  data-pinned={isPinned ? "true" : "false"}
                  data-save-status={status}
                  onClick={() => onSelectTab(tab.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenuTabId(tab.id);
                  }}
                  onKeyDown={(e) => handleTabKeyDown(e, index, tab.id)}
                  className={cn(
                    "group/tab relative flex items-center gap-1.5 pl-3 pr-2 border-r text-[13px] leading-5 whitespace-nowrap select-none cursor-default",
                    isLastPinnedBeforeUnpinned
                      ? "border-r-border-default"
                      : "border-r-border-subtle",
                    "transition-[background-color,color] duration-100 ease-ds",
                    "focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
                    isActive
                      ? "shrink-0 bg-surface-base text-text-primary border-b border-b-surface-base"
                      : isPinned
                        ? "min-w-[100px] max-w-[220px] shrink-0 bg-transparent text-text-secondary hover:bg-fill-hover hover:text-text-primary"
                        : "min-w-[120px] max-w-[260px] shrink bg-transparent text-text-tertiary hover:bg-fill-hover hover:text-text-secondary",
                  )}
                >
                  {/* Anchor for right-click tab context menu; focus returns to the tab on close */}
                  <MenuTrigger asChild>
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-0"
                    />
                  </MenuTrigger>

                  {/* 2px accent top line on the active tab */}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 top-0 h-[2px] bg-accent"
                    />
                  )}

                  <TabLeadingSlot
                    tab={tab}
                    isActive={isActive}
                    isPinned={isPinned}
                    onTogglePin={() => onTogglePinTab(tab.id)}
                  />

                  {/* Tab title wrapped in its own Tooltip so Pin/Unpin Tooltip is a sibling (no nesting) */}
                  <Tooltip
                    content={tooltipText}
                    side="bottom"
                    align="start"
                    open={isContextOpen ? false : undefined}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span
                        data-testid="tab-title"
                        className={cn(
                          "min-w-[40px] truncate",
                          tab.kind === "data" && "italic",
                        )}
                      >
                        {tab.title}
                      </span>
                      {hint && (
                        <span className="min-w-0 shrink-[100] truncate text-[12px] leading-4 text-text-tertiary">
                          {hint}
                        </span>
                      )}
                    </span>
                  </Tooltip>

                  <TabTrailingSlot
                    tabTitle={tab.title}
                    status={status}
                    isActive={isActive}
                    isPinned={isPinned}
                    onTogglePin={() => onTogglePinTab(tab.id)}
                    onClose={() => onCloseTab(tab.id)}
                  />
                </div>

                <MenuContent
                  align="start"
                  side="bottom"
                  sideOffset={4}
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    const action = contextCloseActionRef.current;
                    contextCloseActionRef.current = "normal";
                    const restoreTabFocus = () => {
                      // Never steal focus from a modal dialog (e.g. ConfirmDiscardTabDialog, which uses role="alertdialog").
                      if (
                        document.querySelector(
                          '[role="dialog"], [role="alertdialog"]',
                        )
                      ) {
                        return;
                      }
                      const targetEl =
                        tabElementRefs.current.get(tab.id) ??
                        tabElementRefs.current.get(activeTabIdRef.current);
                      targetEl?.focus();
                    };
                    if (action === "close") {
                      queueMicrotask(restoreTabFocus);
                    } else {
                      restoreTabFocus();
                    }
                  }}
                >
                  <MenuItem
                    icon={<Icon icon={isPinned ? PinOff : Pin} size={16} />}
                    data-testid="tab-menu-pin"
                    onSelect={() => {
                      contextCloseActionRef.current = "normal";
                      onTogglePinTab(tab.id);
                    }}
                  >
                    {isPinned ? "Unpin tab" : "Pin tab"}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    icon={<Icon icon={X} size={16} />}
                    shortcut={closeTabKeys}
                    disabled={isPinned}
                    data-testid="tab-menu-close"
                    onSelect={() => {
                      contextCloseActionRef.current = "close";
                      onCloseTab(tab.id);
                    }}
                  >
                    Close tab
                  </MenuItem>
                  <MenuItem
                    disabled={closableOthersForTab === 0}
                    data-testid="tab-menu-close-others"
                    onSelect={() => {
                      contextCloseActionRef.current = "close";
                      onCloseOtherTabs(tab.id);
                    }}
                  >
                    Close other tabs
                  </MenuItem>
                  <MenuItem
                    disabled={!canCloseUnpinned}
                    data-testid="tab-menu-close-unpinned"
                    onSelect={() => {
                      contextCloseActionRef.current = "close";
                      onCloseUnpinnedTabs();
                    }}
                  >
                    Close unpinned tabs
                  </MenuItem>
                </MenuContent>
              </Menu>
            );
          })}
        </div>

        {/* New Scratchpad & Tab actions buttons (siblings outside `role="tablist"` for valid ARIA) */}
        <div className="self-center flex items-center gap-1 ml-1 pr-1 shrink-0">
          <Tooltip
            content="New Scratchpad"
            shortcut={newScratchpadKeys}
            side="bottom"
            align="start"
          >
            <IconButton
              aria-label="New Scratchpad"
              data-testid="new-scratchpad-button"
              onClick={onNewScratchpad}
            >
              <Icon icon={Plus} size={16} />
            </IconButton>
          </Tooltip>
          <Menu>
            <Tooltip content="Tab actions" side="bottom" align="start">
              <MenuTrigger asChild>
                <IconButton
                  aria-label="Tab actions"
                  data-testid="tab-bar-menu-button"
                >
                  <Icon icon={MoreHorizontal} size={16} />
                </IconButton>
              </MenuTrigger>
            </Tooltip>
            <MenuContent align="start" side="bottom" sideOffset={4}>
              {activeTab && (
                <>
                  <MenuItem
                    icon={
                      <Icon icon={activeTab.pinned ? PinOff : Pin} size={16} />
                    }
                    data-testid="tab-bar-menu-pin"
                    onSelect={() => onTogglePinTab(activeTab.id)}
                  >
                    {activeTab.pinned ? "Unpin active tab" : "Pin active tab"}
                  </MenuItem>
                  <MenuSeparator />
                </>
              )}
              <MenuItem
                disabled={!activeTab || closableOtherForActive === 0}
                data-testid="tab-bar-menu-close-others"
                onSelect={() => {
                  if (activeTab) {
                    onCloseOtherTabs(activeTab.id);
                  }
                }}
              >
                Close other tabs
              </MenuItem>
              <MenuItem
                disabled={!canCloseUnpinned}
                data-testid="tab-bar-menu-close-unpinned"
                onSelect={onCloseUnpinnedTabs}
              >
                Close unpinned tabs
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </div>

      {/* Right-aligned header actions */}
      <div className="flex items-center gap-1 shrink-0 pl-1">
        {(!activeTab ||
          (!isNonDataScriptTab(activeTab) && !activeTab.largeFileGate)) &&
          (isActiveTabRunning && onCancelActiveTab ? (
            <Tooltip
              content="Stop running query"
              shortcut={stopKeys}
              side="bottom"
              align="end"
            >
              <Button
                variant="ghost"
                size="sm"
                data-testid="stop-all-button"
                leadingIcon={
                  <Icon icon={Square} size={12} className="text-accent" />
                }
                onClick={onCancelActiveTab}
                className="text-text-primary"
              >
                Stop
              </Button>
            </Tooltip>
          ) : (
            onRunAll && (
              <Tooltip
                content={
                  activeTab?.kind === "script"
                    ? "Run script"
                    : activeTab?.kind === "data"
                      ? "Run query"
                      : "Run all"
                }
                shortcut={runAllKeys}
                side="bottom"
                align="end"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="run-all-button"
                  disabled={Boolean(
                    activeTab?.loading ||
                      activeTab?.loadError ||
                      activeTab?.largeFileGate,
                  )}
                  leadingIcon={<Icon icon={Play} size={12} />}
                  onClick={onRunAll}
                >
                  {activeTab?.kind === "script" || activeTab?.kind === "data"
                    ? "Run"
                    : "Run all"}
                </Button>
              </Tooltip>
            )
          ))}

        {activeTab?.kind === "scratchpad" && activeTab.path === null && (
          <Tooltip
            content="Save"
            shortcut={saveKeys}
            side="bottom"
            align="end"
          >
            <Button
              variant="ghost"
              size="sm"
              data-testid="save-scratchpad-button"
              leadingIcon={<Icon icon={Save} size={12} />}
              onClick={onSaveScratchpad}
            >
              Save…
            </Button>
          </Tooltip>
        )}

        {onOpenCommandPalette && (
          <Tooltip
            content="Command palette"
            shortcut={commandPaletteKeys}
            side="bottom"
            align="end"
          >
            <IconButton
              aria-label="Command palette"
              data-testid="command-palette-button"
              onClick={onOpenCommandPalette}
            >
              <Icon icon={Command} size={16} />
            </IconButton>
          </Tooltip>
        )}

        <Tooltip
          content={
            resolvedTheme === "dark"
              ? "Switch to light theme"
              : "Switch to dark theme"
          }
          side="bottom"
          align="end"
        >
          <IconButton
            aria-label="Toggle theme"
            data-testid="theme-toggle-button"
            onClick={onToggleTheme}
          >
            <Icon icon={resolvedTheme === "dark" ? Sun : Moon} size={16} />
          </IconButton>
        </Tooltip>

        <span
          aria-hidden="true"
          className="w-px h-4 mx-1 bg-border-default shrink-0"
        />

        <Tooltip
          content="Toggle inspector"
          shortcut={toggleInspectorKeys}
          side="bottom"
          align="end"
        >
          <IconButton
            aria-label="Toggle inspector"
            data-testid="toggle-right-pane"
            pressed={rightOpen}
            onClick={onToggleRight}
          >
            <Icon icon={PanelRight} size={16} />
          </IconButton>
        </Tooltip>
      </div>
    </header>
  );
}
