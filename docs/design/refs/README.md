# Design references

Reference screenshots for the DataScript web UI (`ds ui`). They show **direction, not things to copy**:
take the qualities listed for each image, and do not reproduce any product's layout, branding, icons,
or colors exactly. Where this file and [WEB_UI.md](../../WEB_UI.md) disagree, WEB_UI.md wins. Measurements
below are approximate, read from screenshots, and are starting points for `DESIGN.md`, not fixed values.

## How to use this file

1. Read **Direction** and **Scope** first.
2. For each screen you design, read the references in its section.
3. "Take" lists qualities to keep. "Avoid" lists things in the image we do not want. "Not yet specced"
   marks behavior shown in an image that no task builds yet: show it only on the component sheet,
   labeled as a proposal, never on a main screen.

## Direction

- **Overall feel:** DuckDB UI's notebook, with Claude Code's menus and Obsidian's quick open.
  A calm, dense, terminal-quality code tool, not a SaaS dashboard.
- **Surfaces:** warm neutral charcoal (around `#1e1e1e`–`#252525`), not black. Panels and cells are set
  apart by 1px hairline borders and small value steps, never by drop shadows. Popovers (menus, hover
  cards, completion) sit one step lighter than the page.
- **Contrast does the hierarchy:** code and data are at full contrast; line numbers, timings, row counts,
  type glyphs, shortcut hints and secondary labels are dimmed grey.
- **Accent:** a clear medium blue (around `#1c64d7`) in dark, a darker muted blue in light. Use it
  only for focus, selection, the active cell/tab, the running state, and the primary button: thin lines and
  low-opacity fills (~15–20%), never large solid areas. It is ~3.3:1 on `#1e1e1e`: fine for borders and
  icons, not for body text on dark. Syntax keywords, links, and the "info" severity must not use the
  accent hue.
- **Icons:** one monochrome, thin-stroke set at one size. File types are shown with monochrome glyphs
  or a dim extension label, never colored icons.
- **Typography:** mono for code, grid cells, types, timings and shortcuts; sans for prose, labels and
  controls; tabular numerals wherever numbers line up.
- **Low chrome:** cell toolbars, gutter controls, drag handles and close buttons appear only on hover or
  focus. Primary actions (Run) stay visible but quiet until the cell is focused.
- **Status color:** red, amber and green only for error, warning and success, plus destructive menu
  items. Everything else is neutral or accent.

## Scope

- **M4 v1 main screens:** file tree, notebook with DataScript and Markdown cells, result grid, inspector,
  diagnostics, add-cell dividers, Scratchpad.
- **Component sheet only (later tasks):** tabs (M4-17), quick open (M4-05), completion and hover cards
  (M4-04/M4-32). Design these so the language is consistent, but do not put them on the main screens.
- **Not yet specced** (no task builds these yet; propose only): clicking a grid cell to inspect its value,
  collapsing a query or cell, resizing a result's height, pinned tabs.

---

## Notebook cells

### duckdb-ui.png
**Take:**
- A focused cell is set apart only by a slightly lighter 1px border; unfocused cells are borderless or nearly so.
- Gutter controls (add cell, drag handle, collapse) appear only on a hovered or focused cell.
- The Run control is always visible, but neutral grey until the cell is focused or hovered.
- Line numbers dimmed; generous code line height; muted, low-saturation syntax colors.

**Avoid:**
- The "memory" database picker (no equivalent).
- The saturated blue-purple fill on the Run button.

**Not yet specced:** collapse chevrons.

### duckdb-ui-run-hover.png
**Take:**
- Hovering Run shows a small menu of run actions, each with its shortcut right-aligned as keycaps
  (`⌘↵`, `⇧↵`), in dim text.

### vscode-notebook-add-cell-buttons.png
**Take:**
- Insert controls appear only when hovering between cells (or at the end of the notebook): a thin line
  with small outlined buttons.
- Labels: `+ DataScript` and `+ Markdown`.

**Avoid:**
- The `Generate` button (not in v1).
- The bright full-width blue line; use a hairline, accent only on hover.

### vscode-notebook-markdown-cell.png
**Take:**
- Rendered Markdown reads as calm prose: sans type, clear heading scale, no cell border.
- A hover toolbar in the top-right corner: small icon buttons on a raised pill, including pencil (Edit).
- A thin accent bar on the left edge marks the selected cell.

**Avoid:**
- The Run button on a Markdown cell, the split-cell icon.

### vscode-notebook-markdown-cell-editing.png
**Take:**
- While editing, raw Markdown in mono with Markdown syntax highlighting, inside a focused cell border.
- The toolbar's check (Render) button replaces pencil while editing.
- A quiet kind label in the corner (`Markdown` / `DataScript`) that switches the cell's kind.

**Avoid:**
- The Run button, the split-cell icon, the visible whitespace dots.

## Results

### duckdb-ui-table.png
**Take:**
- A summary line above the grid ("4,589 rows returned in 113ms") in small, dimmed text.
- Column headers: a small monochrome type glyph (`T`, `123`, `[]`) before the name.
- Numbers right-aligned in tabular numerals; text left-aligned.
- `NULL` in dimmed italics on a subtle pill.
- Hairline row and column lines, no zebra stripes; a dimmed row-number column.
- Rows around 28px; long values truncate with an ellipsis.
- Copy and download icons in a quiet footer.
- Scrolls both horizontally and vertically.

**Not yet specced:** the drag handle to resize the grid's height.

### duckdb-ui-table-selection.png
**Take:**
- A selected cell shows a clear but thin outline; the selection is unmistakable without filling the row.
- A side pane with a breadcrumb header (`selection › dart_platforms`), copy and close buttons, and a
  tree view of the value with dimmed indexes.

**Avoid:**
- The bright blue cell fill; use an accent outline plus a low-opacity fill.

**Not yet specced:** the single-value inspector pane itself.

## Editor overlays (component sheet)

### adx-code-completion.png
**Take:**
- Completion list on a raised surface: item name left, a one-line description right-aligned in dim text.
- The matched characters in each item are bolder.
- A wavy underline marks incomplete syntax.

**Avoid:**
- The purple item icons, the bright blue selected row, the pink identifier color.

**Not yet specced:** collapse chevrons per query.

### vscode-code-hover.png
**Take:**
- A raised surface a little lighter than the page, hairline border, ~8px radius.
- The declaration first, syntax-highlighted in mono; a hairline divider; then docs in sans.
- Inline code on a subtle pill.

### vscode-diagnostic-card.png
**Take:**
- The message first at full contrast, the code dimmed after it (ours: `DS1001`).
- An action row at the bottom, separated by a hairline.
- A wavy underline on the offending span, colored by severity.

**Note:** this shows only the hover tooltip. Ours also shows a rustc-style card **below the cell**
(code, span snippet, `help:` / `note:` lines, **Apply fix** button), per WEB_UI.md §1.

**Avoid:**
- Action links in the accent blue; use neutral text buttons with the accent only on hover/focus.

## Navigation

### vscode-file-explorer.png
**Take:**
- The selected row has a clear fill; the hovered row a fainter one.
- Folders have a chevron; indentation is small and consistent.
- Faint vertical indent guides.

**Avoid:**
- Colored file-type icons; the bright blue outline on the selected row.

### obsidian-file-explorer.png
**Take:**
- A small, dim, uppercase extension label (`PNG`) on the right instead of a colored icon.
- Quiet toolbar icons above the tree; calm row spacing; folder names in regular weight.

### vscode-tabs.png  *(component sheet, M4-17)*
**Take:**
- The active tab is brighter than inactive ones and marked by a thin accent line; hover makes a tab
  slightly brighter.
- The close button shows only on the active or hovered tab.
- A dimmed path hint (`…/tasks`) disambiguates tabs with the same name.

**Avoid:**
- Colored file-type icons.

**Not yet specced:** pinned tabs.

### obsidian-quick-open.png  *(component sheet, M4-05)*
**Take:**
- A large, borderless input with a dim placeholder and a small close button.
- Results as plain rows; the highlighted row has a soft fill with no outline.
- The matched segment is lightly bolded.
- A footer of dimmed shortcut hints, keys slightly brighter than their labels.

## Menus

### claude-code-context-menu.png
**Take:**
- A raised surface with rounded corners and hairline dividers between groups.
- Shortcuts right-aligned in dim text; submenu chevrons right-aligned.
- Destructive items (Delete) are the only colored text.
