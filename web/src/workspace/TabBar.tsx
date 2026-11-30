import {
  AlertCircle,
  AlertTriangle,
  Loader2,
  Moon,
  PanelLeft,
  PanelRight,
  Play,
  Plus,
  Save,
  Square,
  Sun,
  X,
} from "lucide-react";
import { useMemo, useRef, type KeyboardEvent } from "react";
import {
  Button,
  FileIcon,
  Icon,
  IconButton,
  Tooltip,
  type FileIconKind,
} from "../components/ui/index.ts";
import { cn } from "../components/ui/cn.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import { disambiguateTabHints } from "./paths.ts";
import { formatShortcutKeys } from "./platform.ts";
import {
  getTabSaveStatus,
  getTabSaveStatusLabel,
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
  onNewScratchpad: () => void;
  onSaveScratchpad: () => void;
  onRunAll?: () => void;
  onCancelActiveTab?: () => void;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onToggleTheme: () => void;
}

function tabFileIconKind(tab: OpenTab): FileIconKind {
  return tab.kind === "script" ? "script" : "notebook";
}

function TabTrailingSlot({
  tabTitle,
  status,
  isActive,
  onClose,
}: {
  tabTitle: string;
  status: TabSaveStatus;
  isActive: boolean;
  onClose: () => void;
}) {
  if (status === "saved") {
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
          className={cn(
            isActive
              ? "opacity-100"
              : "opacity-0 group-hover/tab:opacity-100 group-focus-within/tab:opacity-100 focus-visible:opacity-100",
          )}
        >
          <Icon icon={X} size={12} />
        </IconButton>
      </span>
    );
  }

  let indicator: React.ReactNode;
  if (status === "saving") {
    indicator = (
      <span
        data-testid="tab-status-icon"
        data-status="saving"
        aria-label="Saving"
        className="inline-grid place-items-center text-text-tertiary transition-opacity duration-100 group-hover/slot:opacity-0 group-focus-within/slot:opacity-0"
      >
        <Icon icon={Loader2} size={12} className="ds-spin" />
      </span>
    );
  } else if (status === "conflict") {
    indicator = (
      <span
        data-testid="tab-status-icon"
        data-status="conflict"
        aria-label="Changed on disk"
        className="inline-grid place-items-center text-warning transition-opacity duration-100 group-hover/slot:opacity-0 group-focus-within/slot:opacity-0"
      >
        <Icon icon={AlertTriangle} size={12} />
      </span>
    );
  } else if (status === "error" || status === "load_error") {
    indicator = (
      <span
        data-testid="tab-status-icon"
        data-status={status}
        aria-label={status === "load_error" ? "Could not open" : "Save failed"}
        className="inline-grid place-items-center text-error transition-opacity duration-100 group-hover/slot:opacity-0 group-focus-within/slot:opacity-0"
      >
        <Icon icon={AlertCircle} size={12} />
      </span>
    );
  } else {
    indicator = (
      <span
        data-testid="tab-status-icon"
        data-status="unsaved"
        aria-label="Unsaved"
        className="w-2 h-2 rounded-full bg-text-secondary transition-opacity duration-100 group-hover/slot:opacity-0 group-focus-within/slot:opacity-0"
      />
    );
  }

  // Overlay the Close button over the status icon with opacity rather than `display: none` so
  // keyboard users can always reach and trigger Close on Scratchpads, saving, and conflicted tabs.
  return (
    <span className="group/slot relative w-5 h-5 shrink-0 inline-grid place-items-center">
      {indicator}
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
  onNewScratchpad,
  onSaveScratchpad,
  onRunAll,
  onCancelActiveTab,
  onToggleLeft,
  onToggleRight,
  onToggleTheme,
}: TabBarProps) {
  const hints = useMemo(() => disambiguateTabHints(tabs), [tabs]);
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const tabElementRefs = useRef<Map<string, HTMLDivElement>>(new Map());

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
            const status = getTabSaveStatus(tab);
            const statusLabel = getTabSaveStatusLabel(status);
            const tooltipText = tab.path
              ? `${tab.path} · ${statusLabel}`
              : `${tab.title} · ${statusLabel}`;
            const hint = hints[tab.id];

            return (
              <Tooltip
                key={tab.id}
                content={tooltipText}
                side="bottom"
                align="start"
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
                  data-tab-path={tab.path ?? ""}
                  data-save-status={status}
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, index, tab.id)}
                  className={cn(
                    "group/tab relative flex items-center gap-2 pl-3 pr-2 border-r border-border-subtle text-[13px] leading-5 whitespace-nowrap select-none cursor-default",
                    "transition-[background-color,color] duration-100 ease-ds",
                    "focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]",
                    isActive
                      ? "shrink-0 bg-surface-base text-text-primary border-b border-b-surface-base"
                      : "min-w-[120px] max-w-[260px] shrink bg-transparent text-text-tertiary hover:bg-fill-hover hover:text-text-secondary",
                  )}
                >
                  {/* 2px accent top line on the active tab */}
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 top-0 h-[2px] bg-accent"
                    />
                  )}

                  <FileIcon
                    kind={tabFileIconKind(tab)}
                    className={
                      isActive ? "text-text-secondary" : "text-current"
                    }
                  />
                  <span className="min-w-[40px] truncate">{tab.title}</span>
                  {hint && (
                    <span className="min-w-0 shrink-[100] truncate text-[12px] leading-4 text-text-tertiary">
                      {hint}
                    </span>
                  )}
                  <TabTrailingSlot
                    tabTitle={tab.title}
                    status={status}
                    isActive={isActive}
                    onClose={() => onCloseTab(tab.id)}
                  />
                </div>
              </Tooltip>
            );
          })}
        </div>

        {/* New Scratchpad button (sibling outside `role="tablist"` for valid ARIA) */}
        <div className="self-center ml-1 pr-1 shrink-0">
          <Tooltip content="New Scratchpad" side="bottom" align="start">
            <IconButton
              aria-label="New Scratchpad"
              data-testid="new-scratchpad-button"
              onClick={onNewScratchpad}
            >
              <Icon icon={Plus} size={16} />
            </IconButton>
          </Tooltip>
        </div>
      </div>

      {/* Right-aligned header actions */}
      <div className="flex items-center gap-1 shrink-0 pl-1">
        {isActiveTabRunning && onCancelActiveTab ? (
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
              content={activeTab?.kind === "script" ? "Run script" : "Run all"}
              shortcut={runAllKeys}
              side="bottom"
              align="end"
            >
              <Button
                variant="ghost"
                size="sm"
                data-testid="run-all-button"
                disabled={Boolean(activeTab?.loading || activeTab?.loadError)}
                leadingIcon={<Icon icon={Play} size={12} />}
                onClick={onRunAll}
              >
                {activeTab?.kind === "script" ? "Run" : "Run all"}
              </Button>
            </Tooltip>
          )
        )}

        {activeTab?.path === null && (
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
