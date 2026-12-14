import {
  AlertTriangle,
  ArrowUpDown,
  ChartLine,
  Check,
  Copy,
  Download,
  FastForward,
  Loader2,
  Moon,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Square,
  Sun,
  Table,
  Trash2,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import {
  Badge,
  Banner,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  EmptyState,
  ExtLabel,
  FileIcon,
  Icon,
  IconButton,
  Kbd,
  KeyHint,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSurface,
  MenuSurfaceItem,
  MenuSurfaceSeparator,
  MenuTrigger,
  NullBadge,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Splitter,
  TextInput,
  Toast,
  Tooltip,
  TooltipSurface,
  TreeRow,
  TypeGlyph,
  type FileIconKind,
} from "../components/ui/index.ts";
import { useTheme } from "../theme/index.ts";

const TOKEN_GROUPS: ReadonlyArray<{ group: string; tokens: readonly string[] }> =
  [
    {
      group: "Surfaces",
      tokens: [
        "surface-sunken",
        "surface-base",
        "surface-raised",
        "surface-overlay",
        "surface-grid-header",
        "surface-banner",
        "fill-hover",
        "fill-selected",
        "fill-pressed",
      ],
    },
    {
      group: "Borders",
      tokens: ["border-subtle", "border-default", "border-strong"],
    },
    {
      group: "Text",
      tokens: [
        "text-primary",
        "text-secondary",
        "text-tertiary",
        "text-disabled",
        "text-on-accent",
      ],
    },
    {
      group: "Accent",
      tokens: [
        "accent",
        "accent-hover",
        "accent-strong",
        "accent-fill",
        "accent-fill-strong",
      ],
    },
    {
      group: "Status",
      tokens: [
        "error",
        "error-fill",
        "error-border",
        "warning",
        "warning-fill",
        "warning-border",
        "success",
        "success-fill",
        "success-border",
        "info",
        "info-fill",
        "info-border",
      ],
    },
    {
      group: "Syntax",
      tokens: [
        "syn-keyword",
        "syn-function",
        "syn-string",
        "syn-number",
        "syn-type",
        "syn-operator",
        "syn-comment",
      ],
    },
    {
      group: "Data viz (categorical)",
      tokens: [
        "viz-1",
        "viz-2",
        "viz-3",
        "viz-4",
        "viz-5",
        "viz-6",
        "viz-7",
        "viz-8",
      ],
    },
  ];

const TEXT_TOKEN_RE = /^(text-|syn-|error$|warning$|success$|info$|accent$)/;

const FILE_KIND_SAMPLES: ReadonlyArray<{
  kind: FileIconKind;
  label: string;
  ext: string;
  open?: boolean;
}> = [
  { kind: "notebook", label: "Notebook", ext: ".dsnb" },
  { kind: "script", label: "Script", ext: ".ds" },
  { kind: "data", label: "Data", ext: ".parquet / .csv" },
  { kind: "folder", label: "Folder", ext: "closed" },
  { kind: "folder", label: "Folder open", ext: "expanded", open: true },
  { kind: "other", label: "Other", ext: "dimmed" },
  { kind: "table", label: "Attached table", ext: "--table" },
];

function SectionTitle({
  title,
  note,
}: {
  title: string;
  note?: string;
}) {
  return (
    <div className="flex items-baseline gap-3 mt-8 mb-3 pb-2 border-b border-border-subtle">
      <h2 className="m-0 text-[15px] font-semibold leading-5 text-text-primary">
        {title}
      </h2>
      {note && (
        <span className="text-[12px] leading-4 text-text-tertiary">{note}</span>
      )}
    </div>
  );
}

function Card({
  label,
  sunken = false,
  className = "",
  children,
}: {
  label?: string;
  sunken?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`min-w-0 rounded-md border border-border-subtle p-4 ${
        sunken ? "bg-surface-sunken" : "bg-surface-base"
      } ${className}`}
    >
      {label && (
        <div className="mb-3 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
          {label}
        </div>
      )}
      {children}
    </div>
  );
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseRgbColor(raw: string): Rgb | null {
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(raw.trim());
  if (hexMatch) {
    const hex = hexMatch[1]!;
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(raw.trim());
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]!),
      g: Number(rgbMatch[2]!),
      b: Number(rgbMatch[3]!),
    };
  }
  return null;
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function formatTokenDisplay(raw: string): string {
  const rgbaMatch =
    /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(raw);
  if (!rgbaMatch) {
    return raw;
  }
  const hex =
    "#" +
    [rgbaMatch[1]!, rgbaMatch[2]!, rgbaMatch[3]!]
      .map((part) => Number(part).toString(16).padStart(2, "0"))
      .join("");
  const pct = Math.round(Number(rgbaMatch[4]!) * 100);
  return `${hex} / ${pct}%`;
}

function ColorTokenSwatches({ theme }: { theme: "dark" | "light" }) {
  const [values, setValues] = useState<
    Record<string, { display: string; ratio?: string }>
  >({});

  useEffect(() => {
    const computed = getComputedStyle(document.documentElement);
    const baseRgb = parseRgbColor(
      computed.getPropertyValue("--surface-base").trim(),
    );
    const accentStrongRgb = parseRgbColor(
      computed.getPropertyValue("--accent-strong").trim(),
    );
    const next: Record<string, { display: string; ratio?: string }> = {};
    for (const { tokens } of TOKEN_GROUPS) {
      for (const name of tokens) {
        const raw = computed.getPropertyValue(`--${name}`).trim();
        let ratio: string | undefined;
        if (TEXT_TOKEN_RE.test(name)) {
          const fg = parseRgbColor(raw);
          const ref = name === "text-on-accent" ? accentStrongRgb : baseRgb;
          if (fg && ref) {
            ratio = contrastRatio(fg, ref).toFixed(1);
          }
        }
        next[name] = { display: formatTokenDisplay(raw), ratio };
      }
    }
    setValues(next);
  }, [theme]);

  return (
    <div className="flex flex-col gap-4">
      {TOKEN_GROUPS.map(({ group, tokens }) => (
        <div key={group}>
          <div className="mb-2 font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
            {group}
          </div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2">
            {tokens.map((name) => {
              const isText = TEXT_TOKEN_RE.test(name);
              const chipBg =
                name === "text-on-accent"
                  ? "var(--accent-strong)"
                  : isText
                    ? "var(--surface-base)"
                    : `var(--${name})`;
              const entry = values[name];
              return (
                <div
                  key={name}
                  className="rounded-md border border-border-subtle bg-surface-base overflow-hidden"
                >
                  <div
                    data-testid={`swatch-chip-${name}`}
                    className="h-10 border-b border-border-subtle grid place-items-center font-semibold text-[13px] tabular-nums"
                    style={{
                      background: chipBg,
                      color: isText ? `var(--${name})` : undefined,
                    }}
                  >
                    {isText
                      ? entry?.ratio
                        ? `Aa ${entry.ratio}`
                        : "Aa"
                      : null}
                  </div>
                  <div className="px-2 py-1.5 font-mono text-[11px] leading-4">
                    <div className="text-text-primary truncate">--{name}</div>
                    <div
                      data-testid={`swatch-value-${name}`}
                      className="text-text-tertiary truncate tabular-nums"
                    >
                      {entry?.display || "—"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Dev-only design-system gallery (`/__gallery`). Excluded from production builds via
 * `import.meta.env.DEV` gating in `src/main.tsx`.
 */
export function GalleryPage() {
  const { resolved, setTheme } = useTheme();
  const [filterText, setFilterText] = useState("orders");
  const [uncontrolledMirror, setUncontrolledMirror] = useState("");
  const [selectSort, setSelectSort] = useState("default");
  const [selectFolder, setSelectFolder] = useState("notebooks/");
  const [splitWidth, setSplitWidth] = useState(256);
  const [menuAction, setMenuAction] = useState<string | null>(null);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [dismissedBanner, setDismissedBanner] = useState(false);
  const [segmentView, setSegmentView] = useState<"chart" | "table">("chart");

  return (
    <div
      data-testid="design-gallery"
      data-gallery-theme={resolved}
      className="min-h-full bg-surface-base text-text-primary"
    >
      <div className="max-w-[1200px] mx-auto px-8 pt-8 pb-20">
        {/* Header */}
        <header className="flex items-start justify-between gap-4 mb-6">
          <div>
            <h1 className="m-0 mb-1 text-[22px] font-semibold leading-7 tracking-[-0.01em] text-text-primary">
              DataScript UI — Design System Gallery
            </h1>
            <p className="m-0 text-[13px] leading-5 text-text-secondary">
              Base components, states, icons, typography and semantic tokens
              from <code className="font-mono text-[12px]">docs/design/DESIGN.md</code>{" "}
              (D-070). Dev-only route excluded from production builds.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              data-testid="gallery-theme-toggle"
              leadingIcon={
                <Icon icon={resolved === "dark" ? Moon : Sun} size={12} />
              }
              onClick={() => setTheme(resolved === "dark" ? "light" : "dark")}
            >
              {resolved === "dark" ? "Dark theme" : "Light theme"}
            </Button>
          </div>
        </header>

        {/* 1. Buttons & IconButtons */}
        <SectionTitle
          title="Buttons & IconButton"
          note="28px default · 24px small · primary in dialogs only · 16px / 12px Lucide icons"
        />
        <Card>
          <div className="grid grid-cols-[120px_repeat(6,auto)] gap-x-4 gap-y-3 items-center justify-start overflow-x-auto">
            <span />
            <span className="text-[11px] leading-4 text-text-tertiary">Default</span>
            <span className="text-[11px] leading-4 text-text-tertiary">Hover</span>
            <span className="text-[11px] leading-4 text-text-tertiary">Focus</span>
            <span className="text-[11px] leading-4 text-text-tertiary">Active</span>
            <span className="text-[11px] leading-4 text-text-tertiary">Disabled</span>
            <span className="text-[11px] leading-4 text-text-tertiary">Loading</span>

            {/* Primary (dialogs only) */}
            <div className="text-[11px] leading-4 text-text-tertiary">
              <div>Primary</div>
              <div>dialogs only</div>
            </div>
            <Button variant="primary" leadingIcon={<Icon icon={Save} size={12} />}>
              Save
            </Button>
            <Button
              variant="primary"
              previewState="hover"
              leadingIcon={<Icon icon={Save} size={12} />}
            >
              Save
            </Button>
            <Button
              variant="primary"
              previewState="focus"
              leadingIcon={<Icon icon={Save} size={12} />}
            >
              Save
            </Button>
            <Button
              variant="primary"
              previewState="active"
              leadingIcon={<Icon icon={Save} size={12} />}
            >
              Save
            </Button>
            <Button
              variant="primary"
              disabled
              leadingIcon={<Icon icon={Save} size={12} />}
            >
              Save
            </Button>
            <Button variant="primary" loading>
              Saving…
            </Button>

            {/* Secondary */}
            <span className="text-[11px] leading-4 text-text-tertiary">
              Secondary
            </span>
            <Button variant="secondary">Reload from disk</Button>
            <Button variant="secondary" previewState="hover">
              Reload from disk
            </Button>
            <Button variant="secondary" previewState="focus">
              Reload from disk
            </Button>
            <Button variant="secondary" previewState="active">
              Reload from disk
            </Button>
            <Button variant="secondary" disabled>
              Reload from disk
            </Button>
            <Button variant="secondary" loading>
              Reloading…
            </Button>

            {/* Ghost */}
            <span className="text-[11px] leading-4 text-text-tertiary">
              Ghost
            </span>
            <Button
              variant="ghost"
              leadingIcon={<Icon icon={FastForward} size={12} />}
            >
              Run all
            </Button>
            <Button
              variant="ghost"
              previewState="hover"
              leadingIcon={<Icon icon={FastForward} size={12} />}
            >
              Run all
            </Button>
            <Button
              variant="ghost"
              previewState="focus"
              leadingIcon={<Icon icon={FastForward} size={12} />}
            >
              Run all
            </Button>
            <Button
              variant="ghost"
              previewState="active"
              leadingIcon={<Icon icon={FastForward} size={12} />}
            >
              Run all
            </Button>
            <Button
              variant="ghost"
              disabled
              leadingIcon={<Icon icon={FastForward} size={12} />}
            >
              Run all
            </Button>
            <Button variant="ghost" loading>
              Running…
            </Button>

            {/* Danger text */}
            <span className="text-[11px] leading-4 text-text-tertiary">
              Danger text
            </span>
            <Button
              variant="secondary"
              tone="danger"
              data-testid="gallery-danger-button"
            >
              Overwrite disk
            </Button>
            <Button variant="secondary" tone="danger" previewState="hover">
              Overwrite disk
            </Button>
            <Button variant="secondary" tone="danger" previewState="focus">
              Overwrite disk
            </Button>
            <Button variant="secondary" tone="danger" previewState="active">
              Overwrite disk
            </Button>
            <Button variant="secondary" tone="danger" disabled>
              Overwrite disk
            </Button>
            <Button variant="secondary" tone="danger" loading>
              Overwriting…
            </Button>

            {/* IconButton ghost */}
            <span className="text-[11px] leading-4 text-text-tertiary">
              IconButton
            </span>
            <span>
              <IconButton aria-label="Copy default">
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>
            <span>
              <IconButton aria-label="Copy hover" previewState="hover">
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>
            <span>
              <IconButton aria-label="Copy focus" previewState="focus">
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>
            <span>
              <IconButton aria-label="Copy active" previewState="active">
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>
            <span>
              <IconButton aria-label="Copy disabled" disabled>
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>
            <span>
              <IconButton aria-label="Copy loading" loading>
                <Icon icon={Copy} size={16} />
              </IconButton>
            </span>

            {/* Cell Run button */}
            <span className="text-[11px] leading-4 text-text-tertiary">
              Cell run
            </span>
            <span>
              <IconButton variant="run" aria-label="Run cell idle">
                <Icon icon={Play} size={12} />
              </IconButton>
            </span>
            <span>
              <IconButton
                variant="run"
                aria-label="Run cell hover"
                previewState="hover"
              >
                <Icon icon={Play} size={12} />
              </IconButton>
            </span>
            <span>
              <IconButton
                variant="run"
                aria-label="Run cell focused"
                accented
              >
                <Icon icon={Play} size={12} />
              </IconButton>
            </span>
            <span>
              <IconButton
                variant="run"
                aria-label="Stop running cell"
                accented
              >
                <Icon icon={Square} size={12} />
              </IconButton>
            </span>
            <span>
              <IconButton variant="run" aria-label="Run cell disabled" disabled>
                <Icon icon={Play} size={12} />
              </IconButton>
            </span>
            <span>
              <IconButton variant="run" aria-label="Run cell loading" loading>
                <Icon icon={Play} size={12} />
              </IconButton>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 mt-4 pt-4 border-t border-border-subtle">
            <span className="w-[104px] text-[11px] leading-4 text-text-tertiary">
              Sizes &amp; toggle
            </span>
            <Button variant="secondary" size="md">
              Default 28
            </Button>
            <Button variant="secondary" size="sm">
              Small 24
            </Button>
            <Button variant="secondary" size="sm" tone="danger">
              Overwrite disk
            </Button>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <IconButton size="sm" aria-label="Small icon button">
                <Icon icon={MoreHorizontal} size={16} />
              </IconButton>
              24px
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <IconButton size="md" aria-label="Medium icon button">
                <Icon icon={MoreHorizontal} size={16} />
              </IconButton>
              28px
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <IconButton size="sm" pressed aria-label="Pressed toggle">
                <Icon icon={ChartLine} size={16} />
              </IconButton>
              Pressed
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-4 mt-4 pt-4 border-t border-border-subtle">
            <span className="w-[104px] text-[11px] leading-4 text-text-tertiary">
              SegmentedControl
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <SegmentedControl
                aria-label="Gallery output view"
                data-testid="gallery-segmented-control"
                value={segmentView}
                onValueChange={setSegmentView}
                options={[
                  {
                    value: "chart",
                    label: "Chart",
                    icon: <Icon icon={ChartLine} size={12} />,
                  },
                  {
                    value: "table",
                    label: "Table",
                    icon: <Icon icon={Table} size={12} />,
                  },
                ]}
              />
              Interactive
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <SegmentedControl
                aria-label="Hover preview"
                value="chart"
                onValueChange={() => {}}
                previewState="hover"
                options={[
                  {
                    value: "chart",
                    label: "Chart",
                    icon: <Icon icon={ChartLine} size={12} />,
                  },
                  {
                    value: "table",
                    label: "Table",
                    icon: <Icon icon={Table} size={12} />,
                  },
                ]}
              />
              Hover
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <SegmentedControl
                aria-label="Focus preview"
                value="chart"
                onValueChange={() => {}}
                previewState="focus"
                options={[
                  {
                    value: "chart",
                    label: "Chart",
                    icon: <Icon icon={ChartLine} size={12} />,
                  },
                  {
                    value: "table",
                    label: "Table",
                    icon: <Icon icon={Table} size={12} />,
                  },
                ]}
              />
              Focus
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <SegmentedControl
                aria-label="Active preview"
                value="chart"
                onValueChange={() => {}}
                previewState="active"
                options={[
                  {
                    value: "chart",
                    label: "Chart",
                    icon: <Icon icon={ChartLine} size={12} />,
                  },
                  {
                    value: "table",
                    label: "Table",
                    icon: <Icon icon={Table} size={12} />,
                  },
                ]}
              />
              Active
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-text-tertiary">
              <SegmentedControl
                aria-label="Disabled preview"
                value="chart"
                onValueChange={() => {}}
                disabled
                options={[
                  {
                    value: "chart",
                    label: "Chart",
                    icon: <Icon icon={ChartLine} size={12} />,
                  },
                  {
                    value: "table",
                    label: "Table",
                    icon: <Icon icon={Table} size={12} />,
                  },
                ]}
              />
              Disabled
            </span>
          </div>
        </Card>

        {/* 2. Kbd, Badges & Data Glyphs */}
        <SectionTitle
          title="Kbd, Badges & Data Glyphs"
          note="18px keycaps · 20px status pills · tabular numerals"
        />
        <div className="grid grid-cols-3 gap-4">
          <Card label="Keycap hints (Kbd)">
            <div className="flex flex-col gap-2">
              <KeyHint shortcut="⌘↵" label="Run cell" />
              <KeyHint shortcut="⇧↵" label="Run and advance" />
              <KeyHint shortcut="⎋" label="Command mode" />
              <KeyHint shortcut={["⇧", "⌘", "B"]} label="Toggle inspector" />
              <KeyHint
                shortcut={["Ctrl", "↵"]}
                label="Run cell (Windows / Linux)"
              />
              <div className="pt-1 flex items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  trailing={<Kbd inverted>↵</Kbd>}
                >
                  Save
                </Button>
                <span className="text-[12px] leading-4 text-text-tertiary">
                  Inverted keycap (dialog primary only)
                </span>
              </div>
            </div>
          </Card>

          <Card label="Badges & Status">
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="warning">Stale</Badge>
                <Badge variant="neutral">Unsaved</Badge>
                <Badge variant="error">2 errors</Badge>
                <span data-testid="gallery-running-badge">
                  <Badge variant="accent">Running</Badge>
                </span>
                <Badge variant="success">Validated</Badge>
                <Badge variant="info">Truncated</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[12px] leading-4 text-text-tertiary">
                <span className="inline-flex items-center gap-1.5">
                  <Icon icon={Check} size={12} />
                  Saved
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Icon icon={Loader2} size={12} className="ds-spin" />
                  Saving…
                </span>
                <span className="inline-flex items-center gap-1.5 text-warning">
                  <Icon icon={Pause} size={12} />
                  Auto-save paused
                </span>
              </div>
              <div className="font-mono text-[12px] leading-4 text-text-tertiary tabular-nums">
                <span className="text-text-secondary">4,589 rows</span> · 105ms ·
                3 sources
              </div>
              <div className="inline-flex items-center gap-1.5 font-mono text-[12px] leading-4 text-text-tertiary tabular-nums">
                <Icon icon={Check} size={12} className="text-success" />
                <span>validated · 3 bindings · 4ms</span>
              </div>
            </div>
          </Card>

          <Card label="Type Glyphs, NULL & Extensions">
            <div className="flex flex-col gap-2 font-mono text-[12px] leading-4">
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  <TypeGlyph glyph="T" /> string
                </span>
                <span>
                  <TypeGlyph glyph="#" /> long · real · decimal
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  <TypeGlyph glyph="dt" /> datetime
                </span>
                <span>
                  <TypeGlyph glyph="ts" /> timespan
                </span>
                <span>
                  <TypeGlyph glyph="b" /> bool
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  <TypeGlyph glyph="id" /> guid
                </span>
                <span>
                  <TypeGlyph glyph="{}" /> dynamic
                </span>
              </div>
              <div className="flex items-center gap-2">
                <NullBadge />
                <span className="font-sans text-[12px] text-text-tertiary">
                  italic, dim, subtle pill
                </span>
              </div>
              <div className="flex items-center gap-2">
                <ExtLabel>parquet</ExtLabel>
                <ExtLabel>csv</ExtLabel>
                <ExtLabel>dsnb</ExtLabel>
                <span className="font-sans text-[12px] text-text-tertiary">
                  extension labels
                </span>
              </div>
            </div>
          </Card>
        </div>

        {/* 3. File-kind Icons */}
        <SectionTitle
          title="File-kind Icons"
          note="Lucide 16px / 1.5 stroke · monochrome currentColor · shape + extension label"
        />
        <Card>
          <div className="grid grid-cols-7 gap-3">
            {FILE_KIND_SAMPLES.map((sample) => (
              <div
                key={`${sample.kind}-${sample.label}`}
                className="flex flex-col items-center gap-1.5 p-3 rounded-md border border-border-subtle bg-surface-sunken text-center"
              >
                <FileIcon
                  kind={sample.kind}
                  open={sample.open}
                  className={
                    sample.kind === "other"
                      ? "text-text-disabled"
                      : "text-text-secondary"
                  }
                />
                <span className="text-[12px] font-medium leading-4 text-text-primary">
                  {sample.label}
                </span>
                <span className="font-mono text-[11px] leading-4 text-text-tertiary">
                  {sample.ext}
                </span>
              </div>
            ))}
          </div>
        </Card>

        {/* 4. TreeRow, TextInput & Select */}
        <SectionTitle
          title="TreeRow, TextInput & Select"
          note="tree rows 24px · 12px indent + 1px guides · inputs & selects 28px · 2px accent focus"
        />
        <div className="grid grid-cols-2 gap-4">
          <Card sunken className="py-2 px-1">
            <div role="tree" aria-label="Sample workspace files">
              <TreeRow
                name="notebooks"
                kind="directory"
                depth={0}
                expanded
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    expanded
                  </span>
                }
              />
              <TreeRow
                name="churn-cohorts.dsnb"
                kind="notebook"
                depth={1}
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    default
                  </span>
                }
              />
              <TreeRow
                name="adhoc_revenue_checks.ds"
                kind="script"
                depth={1}
                previewState="hover"
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    hover
                  </span>
                }
              />
              <TreeRow
                name="sales.dsnb"
                kind="notebook"
                depth={1}
                selected
                active
                trailing={
                  <span
                    data-dim="true"
                    className="text-[11px] text-text-tertiary w-14 text-right"
                  >
                    selected
                  </span>
                }
              />
              <TreeRow
                name="orders.parquet"
                kind="data"
                depth={1}
                previewState="focus"
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    focused
                  </span>
                }
              />
              <TreeRow
                name="archive"
                kind="directory"
                depth={1}
                loading
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    loading
                  </span>
                }
              />
              <TreeRow
                name="README.md"
                kind="other"
                depth={0}
                trailing={
                  <span className="text-[11px] text-text-tertiary w-14 text-right">
                    other
                  </span>
                }
              />
              <TreeRow
                name="locked-export.dsnb"
                kind="notebook"
                depth={0}
                disabled
                trailing={
                  <span className="text-[11px] text-text-disabled w-14 text-right">
                    disabled
                  </span>
                }
              />
              <div className="w-[248px] mt-1">
                <TreeRow
                  name="events_2026-09-30_export_from_segment_full.ndjson"
                  kind="data"
                  depth={0}
                />
              </div>
              <p className="m-0 px-3 pt-1.5 text-[12px] leading-4 text-text-tertiary">
                Long names truncate at the end; the extension label stays visible
                and hovering shows the full name.
              </p>
            </div>
          </Card>

          <Card>
            <div className="flex flex-col gap-2.5">
              <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                <span className="text-[11px] text-text-tertiary">Default</span>
                <TextInput
                  aria-label="Default filter input"
                  data-testid="gallery-uncontrolled-input"
                  data-last-change={uncontrolledMirror}
                  placeholder="Filter files"
                  onChange={(e) => setUncontrolledMirror(e.target.value)}
                  onClear={() => {}}
                  clearLabel="Clear default input"
                  leadingIcon={<Icon icon={Search} size={16} />}
                  trailing={<Kbd>⌘P</Kbd>}
                />
              </div>
              <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                <span className="text-[11px] text-text-tertiary">Hover</span>
                <TextInput
                  aria-label="Hover filter input"
                  placeholder="Filter files"
                  previewState="hover"
                  leadingIcon={<Icon icon={Search} size={16} />}
                />
              </div>
              <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                <span className="text-[11px] text-text-tertiary">Focus</span>
                <TextInput
                  aria-label="Interactive filter input"
                  data-testid="gallery-text-input"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  onClear={() => setFilterText("")}
                  previewState="focus"
                  leadingIcon={<Icon icon={Search} size={16} />}
                />
              </div>
              <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                <span className="text-[11px] text-text-tertiary">Loading</span>
                <TextInput
                  aria-label="Loading filter input"
                  defaultValue="orders"
                  loading
                  leadingIcon={<Icon icon={Search} size={16} />}
                />
              </div>
              <div className="grid grid-cols-[64px_1fr] items-start gap-3">
                <span className="text-[11px] text-text-tertiary pt-1.5">
                  Error
                </span>
                <TextInput
                  aria-label="Error file name input"
                  defaultValue="../outside.dsnb"
                  mono
                  error="Path must stay inside the workspace root."
                />
              </div>
              <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                <span className="text-[11px] text-text-tertiary">Disabled</span>
                <TextInput
                  aria-label="Disabled filter input"
                  placeholder="Filter files"
                  disabled
                  leadingIcon={<Icon icon={Search} size={16} />}
                />
              </div>
              <div className="pt-2.5 mt-1 border-t border-border-subtle flex flex-col gap-2.5">
                <div className="grid grid-cols-[64px_1fr] items-center gap-3">
                  <span className="text-[11px] text-text-tertiary">Select</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={selectSort} onValueChange={setSelectSort}>
                      <SelectTrigger
                        aria-label="Sort columns"
                        data-testid="gallery-select-trigger"
                        leadingIcon={<Icon icon={ArrowUpDown} size={12} />}
                        className="w-[140px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">Default</SelectItem>
                        <SelectItem value="name">Name</SelectItem>
                        <SelectItem value="nulls">Null %</SelectItem>
                        <SelectItem value="distinct">Distinct</SelectItem>
                      </SelectContent>
                    </Select>
                    <Select defaultValue="notebooks/">
                      <SelectTrigger
                        aria-label="Hover select"
                        mono
                        previewState="hover"
                        className="w-[132px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="." mono>
                          / (root)
                        </SelectItem>
                        <SelectItem value="notebooks/" mono>
                          notebooks/
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Select defaultValue="notebooks/">
                      <SelectTrigger
                        aria-label="Focus select"
                        mono
                        previewState="focus"
                        className="w-[132px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="notebooks/" mono>
                          notebooks/
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Select defaultValue="notebooks/">
                      <SelectTrigger
                        aria-label="Active select"
                        mono
                        previewState="active"
                        className="w-[132px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="notebooks/" mono>
                          notebooks/
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Select defaultValue="outside">
                      <SelectTrigger
                        aria-label="Error select"
                        mono
                        error
                        className="w-[132px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="outside" mono>
                          ../outside/
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Select defaultValue="default" disabled>
                      <SelectTrigger
                        aria-label="Disabled select"
                        className="w-[112px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="default">Disabled</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            </div>
          </Card>
        </div>

        {/* 5. Splitter */}
        <SectionTitle
          title="Splitter"
          note="drag-resizable + keyboard accessible (←/→, Shift+←/→, Home/End, Enter/double-click reset) · zero layout shift"
        />
        <div className="grid grid-cols-[1fr_280px] gap-4">
          <div className="rounded-md border border-border-default overflow-hidden flex h-36 bg-surface-base">
            <div
              style={{ width: splitWidth }}
              className="shrink-0 bg-surface-sunken p-3 flex flex-col justify-between"
            >
              <span className="text-[12px] font-semibold text-text-primary">
                Files pane
              </span>
              <span
                data-testid="splitter-width"
                className="font-mono text-[12px] text-text-tertiary tabular-nums"
              >
                {splitWidth}px
              </span>
            </div>
            <Splitter
              aria-label="Resize sample sidebar"
              value={splitWidth}
              min={160}
              max={420}
              onResize={setSplitWidth}
              onReset={() => setSplitWidth(256)}
            />
            <div className="flex-1 min-w-0 p-3 flex flex-col justify-between">
              <span className="text-[12px] font-semibold text-text-primary">
                Notebook canvas
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <KeyHint shortcut={["←", "→"]} label="Resize 16px" />
                <KeyHint shortcut="Home" label="Min" />
                <KeyHint shortcut="End" label="Max" />
                <KeyHint shortcut="↵" label="Reset 256px" />
              </div>
            </div>
          </div>

          <Card label="Splitter states">
            <div className="flex items-stretch justify-around h-20">
              {(
                [
                  { label: "Default", preview: undefined, disabled: false },
                  { label: "Hover", preview: "hover", disabled: false },
                  { label: "Focus", preview: "focus", disabled: false },
                  { label: "Active", preview: "active", disabled: false },
                  { label: "Disabled", preview: undefined, disabled: true },
                ] as const
              ).map((item) => (
                <div
                  key={item.label}
                  className="flex flex-col items-center gap-2"
                >
                  <div className="flex-1 flex items-stretch justify-center w-6">
                    <Splitter
                      aria-label={`Splitter ${item.label}`}
                      value={256}
                      min={160}
                      max={400}
                      onResize={() => {}}
                      previewState={item.preview}
                      disabled={item.disabled}
                    />
                  </div>
                  <span className="text-[11px] leading-4 text-text-tertiary">
                    {item.label}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        </div>

        {/* 6. Banners */}
        <SectionTitle
          title="Banner"
          note="neutral grey fill · hairline border · clipped 3px severity edge · colored icon"
        />
        <div className="flex flex-col gap-2">
          <Banner
            severity="warning"
            title="sales.dsnb changed on disk."
            description="Auto-save is paused, so neither version has been overwritten."
            actions={
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Icon icon={RefreshCw} size={12} />}
                >
                  Reload from disk
                </Button>
                <Button variant="secondary" size="sm" tone="danger">
                  Overwrite disk
                </Button>
              </>
            }
          />
          <Banner
            severity="error"
            title="Lost connection to ds ui."
            description={
              <>
                Edits are kept in this tab. Restart{" "}
                <code className="font-mono text-[12px]">ds ui</code> and this
                page reconnects.
              </>
            }
            actions={
              <Button variant="secondary" size="sm">
                Retry now
              </Button>
            }
          />
          <Banner
            severity="info"
            title="Showing the first 10,000 of 2,410,337 rows."
            description="Sorting and the profiler use these rows. Export writes all rows."
            actions={
              <Button
                variant="ghost"
                size="sm"
                leadingIcon={<Icon icon={Download} size={12} />}
              >
                Export all
              </Button>
            }
          />
          {!dismissedBanner && (
            <Banner
              severity="success"
              title="Saved to notebooks/q3-review.dsnb."
              description={
                <>
                  Relative paths now resolve from{" "}
                  <code className="font-mono text-[12px]">notebooks/</code>.
                </>
              }
              onDismiss={() => setDismissedBanner(true)}
            />
          )}
          <Banner
            severity="neutral"
            icon={ChartLine}
            title="Too many series to chart (812)."
            description="Charts draw at most 500 series. Summarize further, or view the table."
            actions={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<Icon icon={Table} size={12} />}
              >
                Show table
              </Button>
            }
          />
        </div>

        {/* 7. Tooltip, Toast & EmptyState */}
        <SectionTitle
          title="Tooltip, Toast & EmptyState"
          note="Radix Tooltip (400ms hover or focus) · cell tooltips open above · header tooltips open below"
        />
        <div className="grid grid-cols-2 gap-4">
          <Card label="Tooltip & Interactive Triggers">
            <div className="flex flex-col gap-4">
              {/* Pinned above cell run button (matches mock) */}
              <div className="flex items-center gap-4 pt-8">
                <span className="relative inline-flex">
                  <IconButton
                    variant="run"
                    accented
                    previewState="hover"
                    aria-label="Run cell tooltip preview"
                  >
                    <Icon icon={Play} size={12} />
                  </IconButton>
                  <TooltipSurface
                    shortcut="⌘↵"
                    className="absolute -left-1 bottom-[calc(100%+6px)]"
                  >
                    Run cell
                  </TooltipSurface>
                </span>
                <span className="text-[12px] leading-4 text-text-tertiary">
                  Cell run button: tooltip opens above (only place the run
                  shortcut appears in a cell)
                </span>
              </div>

              {/* Pinned below header buttons (matches mock) */}
              <div className="flex items-center gap-4 pb-9">
                <span className="relative inline-flex">
                  <Button
                    variant="ghost"
                    size="sm"
                    previewState="hover"
                    leadingIcon={<Icon icon={FastForward} size={12} />}
                  >
                    Run all
                  </Button>
                  <TooltipSurface
                    shortcut={["⌘", "⇧", "↵"]}
                    className="absolute left-0 top-[calc(100%+6px)]"
                  >
                    Run all
                  </TooltipSurface>
                </span>
                <span className="relative inline-flex ml-16">
                  <Button
                    variant="ghost"
                    size="sm"
                    previewState="hover"
                    leadingIcon={<Icon icon={Save} size={12} />}
                  >
                    Save…
                  </Button>
                  <TooltipSurface
                    shortcut={["⌘", "S"]}
                    className="absolute left-0 top-[calc(100%+6px)]"
                  >
                    Save
                  </TooltipSurface>
                </span>
                <span className="text-[12px] leading-4 text-text-tertiary ml-12">
                  Header buttons: opens below
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <TooltipSurface shortcut={["⇧", "⌘", "B"]}>
                  Toggle inspector
                </TooltipSurface>
                <TooltipSurface>Copy schema</TooltipSurface>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border-subtle">
                <span className="text-[12px] text-text-tertiary">
                  Live Radix tooltips (hover or focus):
                </span>
                <Tooltip content="Run cell" shortcut="⌘↵" side="top">
                  <IconButton
                    variant="run"
                    accented
                    aria-label="Run cell interactive tooltip"
                    data-testid="gallery-tooltip-trigger"
                  >
                    <Icon icon={Play} size={12} />
                  </IconButton>
                </Tooltip>
                <Tooltip
                  content="Run all"
                  shortcut={["⌘", "⇧", "↵"]}
                  side="bottom"
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<Icon icon={FastForward} size={12} />}
                  >
                    Run all
                  </Button>
                </Tooltip>
              </div>
            </div>
          </Card>

          <Card label="Toast variants">
            <div className="flex flex-col items-start gap-2">
              <Toast
                variant="success"
                actionLabel="Show"
                onAction={() => {}}
                onDismiss={() => {}}
              >
                Exported{" "}
                <span className="font-mono text-[12px]">
                  revenue_by_region.csv
                </span>{" "}
                · 4,589 rows
              </Toast>
              <Toast variant="error" onDismiss={() => {}}>
                Export failed: disk full while writing output
              </Toast>
              <Toast variant="warning" onDismiss={() => {}}>
                Auto-save paused for{" "}
                <span className="font-mono text-[12px]">sales.dsnb</span>
              </Toast>
              <Toast variant="info">
                Copied 42 rows as CSV to clipboard
              </Toast>
            </div>
          </Card>

          <Card>
            <EmptyState
              icon={Table}
              title="No results yet"
              description="Run the cell to see its output here. Results stay until you run it again."
              action={<KeyHint shortcut="⌘↵" label="Run cell" />}
            />
          </Card>

          <Card>
            <EmptyState
              icon={Search}
              title="No files match “ordres”"
              description="Hidden files are not searched. Clear the filter or show hidden files."
              action={
                <Button variant="secondary" size="sm">
                  Clear filter
                </Button>
              }
            />
          </Card>
        </div>

        {/* 8. Menu & Dialog (Radix Primitives) */}
        <SectionTitle
          title="Menu & Dialog (Radix Primitives)"
          note="primary button only in dialogs · never on destructive confirms"
        />
        <div className="grid grid-cols-[260px_1fr] gap-4 items-start">
          <div className="flex flex-col gap-3">
            <MenuSurface>
              <MenuSurfaceItem
                icon={<Icon icon={Play} size={16} />}
                shortcut="⌘↵"
              >
                Run cell
              </MenuSurfaceItem>
              <MenuSurfaceItem
                icon={<Icon icon={FastForward} size={16} />}
                shortcut="⇧↵"
                highlighted
              >
                Run and advance
              </MenuSurfaceItem>
              <MenuSurfaceSeparator />
              <MenuSurfaceItem icon={<Icon icon={Copy} size={16} />}>
                Copy query
              </MenuSurfaceItem>
              <MenuSurfaceItem icon={<Icon icon={Plus} size={16} />}>
                Duplicate cell
              </MenuSurfaceItem>
              <MenuSurfaceItem icon={<Icon icon={Download} size={16} />} disabled>
                Export full result
              </MenuSurfaceItem>
              <MenuSurfaceSeparator />
              <MenuSurfaceItem
                icon={<Icon icon={Trash2} size={16} />}
                tone="danger"
                shortcut="⌘⌫"
                shortcutAsKbd={false}
              >
                Delete cell
              </MenuSurfaceItem>
            </MenuSurface>

            <div className="flex items-center gap-2">
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="gallery-menu-trigger"
                    leadingIcon={<Icon icon={MoreHorizontal} size={12} />}
                  >
                    Open live menu
                  </Button>
                </MenuTrigger>
                <MenuContent>
                  <MenuLabel>Cell actions</MenuLabel>
                  <MenuItem
                    icon={<Icon icon={Play} size={16} />}
                    shortcut="⌘↵"
                    onSelect={() => setMenuAction("Run cell")}
                  >
                    Run cell
                  </MenuItem>
                  <MenuItem
                    icon={<Icon icon={Copy} size={16} />}
                    onSelect={() => setMenuAction("Copy query")}
                  >
                    Copy query
                  </MenuItem>
                  <MenuItem icon={<Icon icon={Download} size={16} />} disabled>
                    Export full result
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    icon={<Icon icon={Trash2} size={16} />}
                    tone="danger"
                    shortcut="⌘⌫"
                    shortcutAsKbd={false}
                    onSelect={() => setMenuAction("Delete cell")}
                  >
                    Delete cell
                  </MenuItem>
                </MenuContent>
              </Menu>
              {menuAction && (
                <span
                  data-testid="gallery-menu-result"
                  className="text-[12px] text-text-tertiary"
                >
                  {menuAction}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-4 items-start">
              <DialogSurface
                title="Save Scratchpad"
                footer={
                  <>
                    <Button variant="ghost" size="sm">
                      Save to root instead
                    </Button>
                    <span className="flex-1" />
                    <Button variant="secondary" size="sm">
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      trailing={<Kbd inverted>↵</Kbd>}
                    >
                      Save
                    </Button>
                  </>
                }
              >
                <div className="flex flex-col gap-1.5">
                  <label className="text-[12px] font-medium leading-4 text-text-secondary">
                    File name
                  </label>
                  <TextInput
                    aria-label="Save Scratchpad file name"
                    defaultValue="q3-review.dsnb"
                    mono
                    previewState="focus"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-[12px] font-medium leading-4 text-text-secondary">
                    Folder
                  </span>
                  <Select value={selectFolder} onValueChange={setSelectFolder}>
                    <SelectTrigger
                      aria-label="Save Scratchpad folder"
                      mono
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="." mono hint="root">
                        /
                      </SelectItem>
                      <SelectItem value="notebooks/" mono>
                        notebooks/
                      </SelectItem>
                      <SelectItem value="data/" mono>
                        data/
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-start gap-2 text-[12px] leading-[18px] text-text-secondary">
                  <Icon
                    icon={AlertTriangle}
                    size={12}
                    className="text-warning mt-0.5"
                  />
                  <span>
                    Paths in this Scratchpad are relative to the workspace root,
                    so{" "}
                    <code className="font-mono text-[12px] text-text-primary">
                      &apos;orders_2026-09.parquet&apos;
                    </code>{" "}
                    would need to become{" "}
                    <code className="font-mono text-[12px] text-text-primary">
                      &apos;../orders_2026-09.parquet&apos;
                    </code>
                    . Save to the root to keep them working.
                  </span>
                </div>
              </DialogSurface>

              <DialogSurface
                title="Delete folder notebooks/archive?"
                footer={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      previewState="focus"
                      trailing={<Kbd>↵</Kbd>}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      tone="danger"
                      leadingIcon={<Icon icon={Trash2} size={12} />}
                    >
                      Delete folder
                    </Button>
                  </>
                }
              >
                <span>
                  These 3 files will be deleted from disk. This can&apos;t be
                  undone from DataScript.
                </span>
                <ul className="m-0 py-2 px-3 list-none rounded-sm border border-border-subtle bg-surface-sunken font-mono text-[12px] leading-5 text-text-primary">
                  <li>notebooks/archive/sales.dsnb</li>
                  <li>notebooks/archive/records-audit.dsnb</li>
                  <li>notebooks/archive/q2_checks.ds</li>
                </ul>
              </DialogSurface>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12px] text-text-tertiary">
                Live Radix dialogs:
              </span>
              <Dialog open={saveDialogOpen} onOpenChange={setSaveDialogOpen}>
                <DialogTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="gallery-save-dialog-trigger"
                  >
                    Open Save dialog
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogTitle>Save Scratchpad</DialogTitle>
                  <DialogBody>
                    <DialogDescription>
                      Choose a workspace-relative file name for this Scratchpad.
                    </DialogDescription>
                    <TextInput
                      aria-label="Live dialog file name"
                      defaultValue="q3-review.dsnb"
                      mono
                    />
                  </DialogBody>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="secondary" size="sm">
                        Cancel
                      </Button>
                    </DialogClose>
                    <DialogClose asChild>
                      <Button
                        variant="primary"
                        size="sm"
                        trailing={<Kbd inverted>↵</Kbd>}
                      >
                        Save
                      </Button>
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>

              <Dialog
                open={deleteDialogOpen}
                onOpenChange={setDeleteDialogOpen}
              >
                <DialogTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    tone="danger"
                    data-testid="gallery-delete-dialog-trigger"
                  >
                    Open Delete alertdialog
                  </Button>
                </DialogTrigger>
                <DialogContent variant="alert">
                  <DialogTitle>Delete folder notebooks/archive?</DialogTitle>
                  <DialogBody>
                    <DialogDescription>
                      These 3 files will be deleted from disk. This can&apos;t
                      be undone from DataScript.
                    </DialogDescription>
                  </DialogBody>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button
                        variant="secondary"
                        size="sm"
                        trailing={<Kbd>↵</Kbd>}
                      >
                        Cancel
                      </Button>
                    </DialogClose>
                    <DialogClose asChild>
                      <Button
                        variant="secondary"
                        size="sm"
                        tone="danger"
                        leadingIcon={<Icon icon={Trash2} size={12} />}
                      >
                        Delete folder
                      </Button>
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
          </div>
        </div>

        {/* 9. Type scale */}
        <SectionTitle
          title="Type Scale & Self-hosted Fonts"
          note="Inter (UI, prose) · JetBrains Mono (code, data, calt off) · SIL OFL 1.1"
        />
        <Card>
          <div className="grid grid-cols-[140px_1fr_220px] gap-x-4 gap-y-3 items-baseline">
            <span className="font-mono text-[12px] text-text-tertiary">
              heading-1
            </span>
            <span className="text-[22px] font-semibold leading-7 tracking-[-0.01em]">
              Monthly revenue by region
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              22 / 28 · 600 · −0.01em
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              heading-2
            </span>
            <span className="text-[16px] font-semibold leading-6">
              Cohort retention
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              16 / 24 · 600
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              heading-3 / pane
            </span>
            <span className="text-[13px] font-semibold leading-5">
              Result profile
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              13 / 20 · 600
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              prose
            </span>
            <span className="text-[14px] leading-6 text-text-secondary">
              Cancelled and zero-value orders are excluded.
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              14 / 24 · 400
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">ui</span>
            <span className="text-[13px] leading-5">
              Reload from disk · Filter files
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              13 / 20 · 400–500
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              ui-small
            </span>
            <span className="text-[12px] leading-4 text-text-secondary">
              Showing the first 10,000 rows
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              12 / 16 · 400
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              label-caps
            </span>
            <span className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
              Attached tables
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              11 / 16 · 600 · +0.06em
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              code
            </span>
            <span className="font-mono text-[13px] leading-5">
              <span className="text-syn-keyword">from</span> orders{" "}
              <span className="text-syn-operator">|</span>{" "}
              <span className="text-syn-keyword">where</span> amount{" "}
              <span className="text-syn-operator">&gt;=</span>{" "}
              <span className="text-syn-number">100</span>{" "}
              <span className="text-syn-keyword">and</span> status{" "}
              <span className="text-syn-operator">!=</span>{" "}
              <span className="text-syn-string">&apos;void&apos;</span>
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              mono 13 / 20 · calt off
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              data
            </span>
            <span className="font-mono text-[12px] leading-4 tabular-nums">
              1,284,903.50 · 0.021 · 2026-09-01
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              mono 12 / 16 · tnum
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              meta
            </span>
            <span className="font-mono text-[12px] leading-4 text-text-tertiary tabular-nums">
              4,589 rows · 105ms · 3 sources
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              mono 12 / 16 · tertiary
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              scripts · sans
            </span>
            <span className="text-[14px] leading-6">
              Łódź · Brno–Žabovřesky · Москва · Αθήνα · Hà Nội
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              unicode-range · CJK → system
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              scripts · mono
            </span>
            <span className="font-mono text-[13px] leading-5">
              región = &apos;Łódź&apos; | city == &apos;Москва&apos; |
              &apos;Αθήνα&apos; | &apos;Hà Nội&apos;
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              mono subsets · unicode-range
            </span>

            <span className="font-mono text-[12px] text-text-tertiary">
              micro
            </span>
            <span className="text-[11px] font-medium leading-4 text-text-tertiary">
              Distinct · Null · Distribution
            </span>
            <span className="font-mono text-[12px] text-text-tertiary">
              11 / 16 · 500
            </span>
          </div>
        </Card>

        {/* 10. Syntax */}
        <SectionTitle
          title="Syntax"
          note="low saturation · keywords use soft blue, never the indigo accent hue"
        />
        <Card className="py-3 px-0 font-mono text-[13px] leading-5 overflow-x-auto">
          <div className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-4 text-right text-text-disabled tabular-nums select-none">
              1
            </span>
            <span className="text-syn-comment italic">
              {"// top customers by month"}
            </span>
          </div>
          <div className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-4 text-right text-text-disabled tabular-nums select-none">
              2
            </span>
            <span>
              <span className="text-syn-keyword">let</span> threshold{" "}
              <span className="text-syn-operator">=</span>{" "}
              <span className="text-syn-number">100</span>;
            </span>
          </div>
          <div className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-4 text-right text-text-disabled tabular-nums select-none">
              3
            </span>
            <span>
              <span className="text-syn-keyword">from</span>{" "}
              <span className="text-syn-string">
                &apos;data/orders.parquet&apos;
              </span>{" "}
              <span className="text-syn-operator">|</span>{" "}
              <span className="text-syn-keyword">where</span> amount{" "}
              <span className="text-syn-operator">&gt;</span> threshold{" "}
              <span className="text-syn-keyword">and</span>{" "}
              <span className="text-syn-function">is_not_null</span>(region)
            </span>
          </div>
          <div className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-4 text-right text-text-disabled tabular-nums select-none">
              4
            </span>
            <span>
              <span className="text-syn-operator">|</span>{" "}
              <span className="text-syn-keyword">extend</span> total{" "}
              <span className="text-syn-operator">=</span>{" "}
              <span className="text-syn-function">to_real</span>(price){" "}
              <span className="text-syn-operator">*</span>{" "}
              <span className="text-syn-number">1.2</span>, d{" "}
              <span className="text-syn-operator">=</span>{" "}
              <span className="text-syn-function">to_timespan</span>(
              <span className="text-syn-string">&apos;1.02:00:00&apos;</span>){" "}
              <span className="text-syn-comment italic">
                {"// :"}
                <span className="text-syn-type">timespan</span>
              </span>
            </span>
          </div>
          <div className="flex whitespace-pre">
            <span className="w-10 shrink-0 pr-4 text-right text-text-disabled tabular-nums select-none">
              5
            </span>
            <span>
              <span className="text-syn-operator">|</span>{" "}
              <span className="text-syn-keyword">summarize</span> revenue{" "}
              <span className="text-syn-operator">=</span>{" "}
              <span className="text-syn-function">sum</span>(amount){" "}
              <span className="text-syn-keyword">by</span> region{" "}
              <span className="text-syn-operator">|</span>{" "}
              <span className="text-syn-keyword">take</span>{" "}
              <span className="text-syn-number">10</span>
            </span>
          </div>
        </Card>

        {/* 11. Color tokens */}
        <SectionTitle
          title="Color Tokens"
          note="live CSS custom property values · text swatches show live WCAG contrast against --surface-base"
        />
        <ColorTokenSwatches theme={resolved} />
      </div>
    </div>
  );
}
