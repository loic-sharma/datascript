//! Tests for `.dsnb` notebook parsing, lossless serialization, and source-position mapping (M4-13).

use datascript_compiler::notebook::{
    Cell, CellKind, FilePosition, LineEnding, normalize_cells, parse, serialize,
    serialize_with_base,
};
use datascript_diagnostics::{FileId, SourceFile};
use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Fixture-driven round-trip tests
// ---------------------------------------------------------------------------

#[test]
fn yaml_frontmatter_preserved_verbatim() {
    let src = "\
---
title: Monthly Revenue
author: Alice
tags: [finance, q4]
---

# Overview

```ds
from 'orders.csv' | take 5
```
";
    let nb = parse(src);
    let fm = nb.frontmatter.as_ref().expect("frontmatter present");
    assert_eq!(
        fm.raw,
        "---\ntitle: Monthly Revenue\nauthor: Alice\ntags: [finance, q4]\n---"
    );
    assert_eq!(fm.byte_range, 0..fm.raw.len());
    assert_eq!(
        nb.to_cells(),
        vec![
            Cell::markdown("# Overview"),
            Cell::datascript("from 'orders.csv' | take 5"),
        ]
    );

    // Unchanged save is byte-for-byte identical.
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);

    // Editing cell 1 keeps frontmatter and cell 0 verbatim.
    let edited = vec![
        Cell::markdown("# Overview"),
        Cell::datascript("from 'orders.csv' | take 10"),
    ];
    let saved = serialize_with_base(src, &edited);
    assert!(saved.starts_with(&fm.raw));
    assert_eq!(parse(&saved).frontmatter.as_ref().unwrap().raw, fm.raw);
    assert_eq!(parse(&saved).to_cells(), edited);

    // Deleting all cells still preserves frontmatter.
    let empty_saved = serialize_with_base(src, &[]);
    assert_eq!(empty_saved, format!("{}\n", fm.raw));
    assert_eq!(parse(&empty_saved).frontmatter.unwrap().raw, fm.raw);
    assert!(parse(&empty_saved).cells.is_empty());
}

#[test]
fn unclosed_frontmatter_is_markdown() {
    let src = "---\ntitle: Not closed\n";
    let nb = parse(src);
    assert!(nb.frontmatter.is_none());
    assert_eq!(
        nb.to_cells(),
        vec![Cell::markdown("---\ntitle: Not closed")]
    );
    // Saving an unchanged file with an unclosed leading `---` stays byte-identical.
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);
}

#[test]
fn unchanged_whitespace_and_delimiter_only_files_are_byte_identical() {
    for src in [
        "",
        "\n  \n\t\n",
        "<!-- ds:cell -->\n",
        "\u{FEFF}",
        "\u{FEFF}\n\n",
    ] {
        let nb = parse(src);
        assert!(nb.cells.is_empty());
        assert_eq!(serialize_with_base(src, &[]), src);
    }
}

#[test]
fn leading_utf8_bom_skipped_preserved_and_mapped() {
    // 1. BOM directly before a DataScript fence.
    let ds_src = "\u{FEFF}```ds\nfrom 'é😀.csv'\n```\n";
    let ds_nb = parse(ds_src);
    assert!(ds_nb.frontmatter.is_none());
    assert_eq!(ds_nb.to_cells(), vec![Cell::datascript("from 'é😀.csv'")]);
    assert_eq!(serialize_with_base(ds_src, &ds_nb.to_cells()), ds_src);

    // Position mapping after a BOM matches SourceFile (byte +3, UTF-16 +1).
    let sf = SourceFile::new("bom.dsnb", ds_src);
    let cell = &ds_nb.cells[0];
    for (off, ch) in cell.text.char_indices() {
        let pos = cell.file_position(off);
        assert_eq!(ds_src[pos.byte_offset..].chars().next(), Some(ch));
        assert_eq!(pos.line, sf.line_col(pos.byte_offset as u32).line);
        assert_eq!(pos.column, sf.line_col(pos.byte_offset as u32).column);
        assert_eq!(
            pos.utf16_column,
            sf.utf16_line_col(pos.byte_offset as u32).column
        );
        assert_eq!(pos.utf16_offset, sf.utf16_offset(pos.byte_offset as u32));
        assert_eq!(cell.cell_offset_from_file_byte(pos.byte_offset), Some(off));
    }

    // Editing and reordering cells keeps the BOM at byte 0 (never moved mid-file).
    let reordered = vec![
        Cell::markdown("# Prepended"),
        Cell::datascript("from 'é😀.csv'"),
    ];
    let saved = serialize_with_base(ds_src, &reordered);
    assert!(saved.starts_with('\u{FEFF}'));
    assert_eq!(saved.matches('\u{FEFF}').count(), 1);
    assert_eq!(parse(&saved).to_cells(), reordered);

    // 2. BOM directly before YAML frontmatter.
    let fm_src = "\u{FEFF}---\ntitle: BOM\n---\n\n# Heading\n";
    let fm_nb = parse(fm_src);
    let fm = fm_nb
        .frontmatter
        .as_ref()
        .expect("frontmatter recognized after BOM");
    assert_eq!(fm.raw, "---\ntitle: BOM\n---");
    assert_eq!(fm.byte_range, 3..3 + fm.raw.len());
    assert_eq!(fm_nb.to_cells(), vec![Cell::markdown("# Heading")]);
    assert_eq!(serialize_with_base(fm_src, &fm_nb.to_cells()), fm_src);

    let fm_edited = serialize_with_base(fm_src, &[Cell::markdown("# Edited")]);
    assert!(fm_edited.starts_with("\u{FEFF}---\ntitle: BOM\n---\n\n# Edited\n"));
    assert_eq!(parse(&fm_edited).frontmatter.unwrap().raw, fm.raw);
    assert_eq!(
        parse(&fm_edited).to_cells(),
        vec![Cell::markdown("# Edited")]
    );

    // Deleting all cells from a BOM + frontmatter file preserves BOM and frontmatter.
    let fm_cleared = serialize_with_base(fm_src, &[]);
    assert_eq!(fm_cleared, "\u{FEFF}---\ntitle: BOM\n---\n");

    // 3. BOM directly before a line-1 Markdown cell: column 2 on line 1, UTF-16 offset 1.
    let md_src = "\u{FEFF}# Title\n";
    let md_nb = parse(md_src);
    let md_sf = SourceFile::new("md_bom.dsnb", md_src);
    let md_pos = md_nb.cells[0].file_position(0);
    assert_eq!(md_pos.byte_offset, 3);
    assert_eq!(md_pos.line, 1);
    assert_eq!(md_pos.column, md_sf.line_col(3).column);
    assert_eq!(md_pos.utf16_column, md_sf.utf16_line_col(3).column);
    assert_eq!(md_pos.utf16_offset, md_sf.utf16_offset(3));

    // 4. Unified Cell type passes directly into StitchedProgram without conversion.
    let stitched = datascript_compiler::StitchedProgram::whole_notebook(&ds_nb.to_cells());
    assert_eq!(stitched.text(), "from 'é😀.csv'");
}

#[test]
fn crlf_and_lf_preservation_on_untouched_cells() {
    let src =
        "# Title\r\n\r\n~~~datascript\r\nfrom 'a.csv'\r\n~~~\r\n\r\n```ds\nfrom 'b.csv'\n```\r\n";
    let nb = parse(src);
    assert_eq!(nb.line_ending, LineEnding::CrLf);
    assert_eq!(
        nb.to_cells(),
        vec![
            Cell::markdown("# Title"),
            Cell::datascript("from 'a.csv'"),
            Cell::datascript("from 'b.csv'"),
        ]
    );

    // Exact round-trip with no edits.
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);

    // Edit only the first cell; cells 1 (CRLF tilde) and 2 (LF backtick) keep their exact bytes.
    let edited = vec![
        Cell::markdown("# Updated"),
        Cell::datascript("from 'a.csv'"),
        Cell::datascript("from 'b.csv'"),
    ];
    let saved = serialize_with_base(src, &edited);
    assert!(saved.contains("~~~datascript\r\nfrom 'a.csv'\r\n~~~"));
    assert!(saved.contains("```ds\nfrom 'b.csv'\n```"));
    assert_eq!(parse(&saved).to_cells(), edited);
}

#[test]
fn whitespace_only_gaps_and_empty_markdown_drop() {
    let src = "\n   \n\t\n```ds\nfrom 'a.csv'\n```\n\n   \t  \n\n```ds\nfrom 'b.csv'\n```\n   \n";
    let nb = parse(src);
    assert_eq!(
        nb.to_cells(),
        vec![
            Cell::datascript("from 'a.csv'"),
            Cell::datascript("from 'b.csv'"),
        ]
    );

    let with_empty_md = vec![
        Cell::markdown("   \n\t\n  "),
        Cell::datascript("from 'a.csv'"),
        Cell::markdown(""),
        Cell::datascript("from 'b.csv'"),
        Cell::markdown(" \t "),
    ];
    let serialized = serialize(&with_empty_md);
    assert_eq!(
        serialized,
        "```ds\nfrom 'a.csv'\n```\n\n```ds\nfrom 'b.csv'\n```\n"
    );
    assert_eq!(
        parse(&serialized).to_cells(),
        normalize_cells(&with_empty_md)
    );
}

#[test]
fn top_level_indent_stripping_0_to_3_spaces_and_4_space_indented_code() {
    let src = concat!(
        "   ```ds\n",
        "   from 'orders.csv'\n",
        "     | where amount > 10\n",
        " | take 5\n",
        "```\n",
        "\n",
        "    ```ds\n",
        "    not a top-level fence (4 spaces = indented code block)\n",
        "    ```\n",
    );
    let nb = parse(src);
    assert_eq!(nb.cells.len(), 2);
    assert_eq!(nb.cells[0].kind, CellKind::DataScript);
    // 3 spaces stripped -> line 1: 3 removed, line 2: 3 of 5 removed (2 left), line 3: 1 removed.
    assert_eq!(
        nb.cells[0].text,
        "from 'orders.csv'\n  | where amount > 10\n| take 5"
    );
    assert_eq!(nb.cells[1].kind, CellKind::Markdown);
    assert_eq!(
        nb.cells[1].text,
        "    ```ds\n    not a top-level fence (4 spaces = indented code block)\n    ```"
    );

    // Round-trip via serialize_with_base preserves the 3-space indent verbatim.
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);
}

#[test]
fn ds_fence_inside_blockquote_and_list_stays_markdown() {
    let src = "\
> Quote with code:
> ```ds
> from 'quoted.csv'
> ```

- Bullet item with 2-space indented fence:
  ```ds
  from 'bullet.csv'
  ```

1. Ordered item with 3-space indented fence:

   ```ds
   from 'ordered.csv'
   ```

- Inline fence on list marker: ```ds
  from 'inline.csv'
  ```

```ds
from 'real.csv'
```
";
    let nb = parse(src);
    assert_eq!(nb.cells.len(), 2);
    assert_eq!(nb.cells[0].kind, CellKind::Markdown);
    assert!(nb.cells[0].text.contains("> ```ds"));
    assert!(nb.cells[0].text.contains("  ```ds"));
    assert!(nb.cells[0].text.contains("   ```ds"));
    assert_eq!(nb.cells[1].kind, CellKind::DataScript);
    assert_eq!(nb.cells[1].text, "from 'real.csv'");

    // Canonical serialize + parse preserves the Markdown cell without escaping list/quote fences.
    let canonical = serialize(&nb.to_cells());
    assert!(!canonical.contains(":literal"));
    assert_eq!(parse(&canonical).to_cells(), nb.to_cells());

    // Lossless save is byte-identical.
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);
}

#[test]
fn datascript_tilde_fences_and_extra_info_tokens() {
    let src = "\
```datascript title=\"First\" fold=true
from 'a.csv'
```

~~~ds id=2
from 'b.csv'
~~~

~~~~datascript   extra=1
from 'c.csv'
~~~~
";
    let nb = parse(src);
    assert_eq!(
        nb.to_cells(),
        vec![
            Cell::datascript("from 'a.csv'"),
            Cell::datascript("from 'b.csv'"),
            Cell::datascript("from 'c.csv'"),
        ]
    );
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);

    // Edit middle cell: first and third keep their exact fences and extra info tokens.
    let edited = vec![
        Cell::datascript("from 'a.csv'"),
        Cell::datascript("from 'b_edited.csv'"),
        Cell::datascript("from 'c.csv'"),
    ];
    let saved = serialize_with_base(src, &edited);
    assert!(saved.contains("```datascript title=\"First\" fold=true\nfrom 'a.csv'\n```"));
    assert!(saved.contains("```ds\nfrom 'b_edited.csv'\n```"));
    assert!(saved.contains("~~~~datascript   extra=1\nfrom 'c.csv'\n~~~~"));
    assert_eq!(parse(&saved).to_cells(), edited);
}

#[test]
fn datascript_cell_containing_backtick_fences() {
    let cells = vec![
        Cell::datascript("from 'a.csv' | extend s = '```'"),
        Cell::datascript("from 'b.csv' | extend s = '````'"),
    ];
    let saved = serialize(&cells);
    assert!(saved.contains("````ds\nfrom 'a.csv' | extend s = '```'\n````"));
    assert!(saved.contains("`````ds\nfrom 'b.csv' | extend s = '````'\n`````"));
    assert_eq!(parse(&saved).to_cells(), cells);
}

#[test]
fn ds_fence_nested_inside_longer_non_ds_fence() {
    let src = "\
````markdown
Here is an example DataScript block:

```ds
from 'nested.csv'
```
````

```ds
from 'top.csv'
```
";
    let nb = parse(src);
    assert_eq!(nb.cells.len(), 2);
    assert_eq!(nb.cells[0].kind, CellKind::Markdown);
    assert!(nb.cells[0].text.contains("```ds\nfrom 'nested.csv'\n```"));
    assert_eq!(nb.cells[1].to_cell(), Cell::datascript("from 'top.csv'"));
    assert_eq!(serialize(&nb.to_cells()), src);
}

#[test]
fn unclosed_fence_to_eof() {
    let src = "# Notes\n\n```ds\nfrom 'orders.csv'\n| take 5";
    let nb = parse(src);
    assert_eq!(
        nb.to_cells(),
        vec![
            Cell::markdown("# Notes"),
            Cell::datascript("from 'orders.csv'\n| take 5"),
        ]
    );
    assert!(nb.cells[1].has_unclosed_fence());
    assert_eq!(serialize_with_base(src, &nb.to_cells()), src);
}

#[test]
fn adjacent_markdown_cells_and_stacking_literal_escapes() {
    let cells = vec![
        Cell::markdown("First paragraph"),
        Cell::markdown("Second paragraph"),
        Cell::markdown(
            "Has literal delimiter:\n<!-- ds:cell -->\nand escaped:\n<!-- ds:cell:literal -->\nand double:\n<!-- ds:cell:literal:literal -->",
        ),
    ];
    let saved = serialize(&cells);
    assert!(saved.contains("First paragraph\n\n<!-- ds:cell -->\n\nSecond paragraph"));
    assert!(saved.contains("<!-- ds:cell:literal -->"));
    assert!(saved.contains("<!-- ds:cell:literal:literal -->"));
    assert!(saved.contains("<!-- ds:cell:literal:literal:literal -->"));
    assert_eq!(parse(&saved).to_cells(), cells);

    // Round-trip through serialize_with_base preserves exact bytes.
    assert_eq!(serialize_with_base(&saved, &cells), saved);
}

#[test]
fn markdown_cell_holding_top_level_ds_fences() {
    let cells = vec![
        Cell::markdown(
            "Example:\n\n```ds\nfrom 'a.csv'\n```\n\nAnd literal:\n\n```ds:literal\nfrom 'b.csv'\n```\n\nAnd tilde:\n\n~~~datascript\nfrom 'c.csv'\n~~~",
        ),
        Cell::datascript("from 'real.csv'"),
    ];
    let saved = serialize(&cells);
    assert!(saved.contains("```ds:literal\nfrom 'a.csv'\n```"));
    assert!(saved.contains("```ds:literal:literal\nfrom 'b.csv'\n```"));
    assert!(saved.contains("~~~datascript:literal\nfrom 'c.csv'\n~~~"));
    assert_eq!(parse(&saved).to_cells(), cells);
}

#[test]
fn markdown_cell_with_unclosed_json_fence_followed_by_datascript_cell() {
    let cells = vec![
        Cell::markdown("```json\n{\"a\": 1}"),
        Cell::datascript("from 'orders.csv'"),
    ];
    let saved = serialize(&cells);
    assert_eq!(
        saved,
        "```json\n{\"a\": 1}\n```\n\n```ds\nfrom 'orders.csv'\n```\n"
    );
    let reparsed = parse(&saved).to_cells();
    assert_eq!(
        reparsed,
        vec![
            Cell::markdown("```json\n{\"a\": 1}\n```"),
            Cell::datascript("from 'orders.csv'"),
        ]
    );
}

#[test]
fn first_markdown_cell_starting_with_frontmatter_delimiter() {
    let cells = vec![
        Cell::markdown("---\nnot frontmatter\n---"),
        Cell::datascript("from 'a.csv'"),
    ];
    let saved = serialize(&cells);
    assert!(saved.starts_with("\n---\n"));
    let nb = parse(&saved);
    assert!(nb.frontmatter.is_none());
    assert_eq!(nb.to_cells(), cells);

    // Repeated save with base does not accumulate extra blank lines.
    let saved_again = serialize_with_base(&saved, &cells);
    assert_eq!(saved_again, saved);
}

#[test]
fn content_diff_partial_edits_duplicates_and_reorders() {
    let src = "\
~~~ds
from 'dup.csv'
~~~

```datascript
from 'middle.csv'
```

````ds
from 'dup.csv'
````
";
    // Duplicates pair in document order: first matches ~~~ds, second matches ````ds.
    let reordered = vec![
        Cell::datascript("from 'dup.csv'"),
        Cell::datascript("from 'dup.csv'"),
        Cell::datascript("from 'middle.csv'"),
    ];
    let saved = serialize_with_base(src, &reordered);
    let pos_tilde = saved.find("~~~ds").expect("first dup keeps ~~~ds");
    let pos_four = saved.find("````ds").expect("second dup keeps ````ds");
    let pos_mid = saved
        .find("```datascript")
        .expect("moved middle cell keeps ```datascript");
    assert!(pos_tilde < pos_four);
    assert!(pos_four < pos_mid);
    assert_eq!(parse(&saved).to_cells(), reordered);

    // Deleting the second duplicate leaves the first one matched to ~~~ds (document order).
    let one_dup = vec![
        Cell::datascript("from 'dup.csv'"),
        Cell::datascript("from 'middle.csv'"),
    ];
    let saved_one = serialize_with_base(src, &one_dup);
    assert!(saved_one.contains("~~~ds"));
    assert!(!saved_one.contains("````ds"));
    assert!(saved_one.contains("```datascript"));
    assert_eq!(parse(&saved_one).to_cells(), one_dup);
}

#[test]
fn lcs_duplicate_tie_breaking_in_document_order_both_sides() {
    // Base-side duplicates after a modified earlier cell: [W, dup1, dup2] -> [Z, dup]
    // Must pair `dup` with `dup1` (~~~ds), not `dup2` (````ds).
    let base1 = "\
~~~ds
from 'w.csv'
~~~

~~~ds
from 'dup.csv'
~~~

````ds
from 'dup.csv'
````
";
    let inc1 = vec![
        Cell::datascript("from 'z.csv'"),
        Cell::datascript("from 'dup.csv'"),
    ];
    let saved1 = serialize_with_base(base1, &inc1);
    assert!(
        saved1.contains("~~~ds\nfrom 'dup.csv'\n~~~"),
        "expected dup1 (~~~ds) to be preserved, got:\n{saved1}"
    );
    assert!(!saved1.contains("````ds"));
    assert_eq!(parse(&saved1).to_cells(), inc1);

    // Incoming-side duplicates after a modified earlier cell: [W, dup] -> [Z, dup1, dup2]
    // Must pair `dup1` (first incoming duplicate) with `dup` (~~~ds), and serialize `dup2` canonically.
    let base2 = "\
~~~ds
from 'w.csv'
~~~

~~~ds
from 'dup.csv'
~~~
";
    let inc2 = vec![
        Cell::datascript("from 'z.csv'"),
        Cell::datascript("from 'dup.csv'"),
        Cell::datascript("from 'dup.csv'"),
    ];
    let saved2 = serialize_with_base(base2, &inc2);
    let pos_z = saved2.find("from 'z.csv'").unwrap();
    let pos_tilde = saved2.find("~~~ds\nfrom 'dup.csv'\n~~~").unwrap();
    let pos_canon = saved2.find("```ds\nfrom 'dup.csv'\n```").unwrap();
    assert!(pos_z < pos_tilde);
    assert!(
        pos_tilde < pos_canon,
        "expected first incoming dup to keep ~~~ds before canonical second dup, got:\n{saved2}"
    );
    assert_eq!(parse(&saved2).to_cells(), inc2);
}

#[test]
fn indented_code_and_setext_heading_do_not_break_following_list_nested_ds_fence() {
    let cases = [
        concat!(
            "    indented code\n",
            "2. item\n",
            "   ```ds\n",
            "   from 'inside_list.csv'\n",
            "   ```\n",
        ),
        concat!(
            "    indented code\n",
            "-\n",
            "  ```ds\n",
            "  from 'inside_list.csv'\n",
            "  ```\n",
        ),
        concat!(
            "Heading\n",
            "===\n",
            "2. item\n",
            "   ```ds\n",
            "   from 'inside_list.csv'\n",
            "   ```\n",
        ),
    ];

    for src in cases {
        let nb = parse(src);
        assert_eq!(
            nb.cells.len(),
            1,
            "list-nested ds fence must stay inside Markdown cell for:\n{src}"
        );
        assert_eq!(nb.cells[0].kind, CellKind::Markdown);
        let canonical = serialize(&nb.to_cells());
        assert!(!canonical.contains(":literal"));
        assert_eq!(parse(&canonical).to_cells(), nb.to_cells());
    }
}

// ---------------------------------------------------------------------------
// Serialize-with-base boundary tests where only neighbours change
// ---------------------------------------------------------------------------

#[test]
fn boundary_delete_datascript_between_two_untouched_markdown_cells() {
    let src = "# Part 1\n\n```ds\nfrom 'a.csv'\n```\n\n# Part 2\n";
    let after_delete = vec![Cell::markdown("# Part 1"), Cell::markdown("# Part 2")];
    let saved = serialize_with_base(src, &after_delete);
    assert_eq!(saved, "# Part 1\n\n<!-- ds:cell -->\n\n# Part 2\n");
    assert_eq!(parse(&saved).to_cells(), after_delete);
}

#[test]
fn boundary_append_after_untouched_unclosed_datascript_fence() {
    let src = "~~~ds\r\nfrom 'a.csv'";
    let updated = vec![
        Cell::datascript("from 'a.csv'"),
        Cell::datascript("from 'b.csv'"),
    ];
    let saved = serialize_with_base(src, &updated);
    assert!(saved.starts_with("~~~ds\r\nfrom 'a.csv'\r\n~~~\r\n\r\n"));
    assert_eq!(parse(&saved).to_cells(), updated);
}

#[test]
fn boundary_append_after_untouched_unclosed_markdown_fence() {
    let src = "```json\n{\"k\": 1}";
    let updated = vec![
        Cell::markdown("```json\n{\"k\": 1}"),
        Cell::datascript("from 'b.csv'"),
    ];
    let saved = serialize_with_base(src, &updated);
    assert_eq!(
        saved,
        "```json\n{\"k\": 1}\n```\n\n```ds\nfrom 'b.csv'\n```\n"
    );
    assert_eq!(
        parse(&saved).to_cells(),
        vec![
            Cell::markdown("```json\n{\"k\": 1}\n```"),
            Cell::datascript("from 'b.csv'"),
        ]
    );
}

#[test]
fn boundary_move_untouched_markdown_starting_with_dashes_to_top() {
    let src = "# First\n\n```ds\nfrom 'a.csv'\n```\n\n---\nkey: val\n---\n";
    let moved = vec![
        Cell::markdown("---\nkey: val\n---"),
        Cell::markdown("# First"),
        Cell::datascript("from 'a.csv'"),
    ];
    let saved = serialize_with_base(src, &moved);
    let nb = parse(&saved);
    assert!(nb.frontmatter.is_none(), "must not be read as frontmatter");
    assert_eq!(nb.to_cells(), moved);
}

#[test]
fn boundary_move_indented_datascript_after_open_list_markdown() {
    let src = "  ```ds\n  from 'a.csv'\n  ```\n\n- bullet item\n";
    let moved = vec![
        Cell::markdown("- bullet item"),
        Cell::datascript("from 'a.csv'"),
    ];
    let saved = serialize_with_base(src, &moved);
    let nb = parse(&saved);
    assert_eq!(
        nb.to_cells(),
        moved,
        "indented ds cell must not be swallowed into preceding list item"
    );
}

#[test]
fn serialize_with_empty_base_inserting_cells() {
    let cells = vec![Cell::datascript(""), Cell::markdown("# New")];
    let saved = serialize_with_base("", &cells);
    assert_eq!(saved, "```ds\n```\n\n# New\n");
    assert_eq!(parse(&saved).to_cells(), cells);
}

// ---------------------------------------------------------------------------
// Repeated-save and CRLF tests
// ---------------------------------------------------------------------------

#[test]
fn repeated_save_preserves_untouched_crlf_tilde_cell() {
    let initial = "\
# Cell A\r\n\r\n\
~~~datascript title=\"keep\"\r\n\
from 'untouched.csv'\r\n\
~~~\r\n\r\n\
```ds\r\n\
from 'cell_b.csv'\r\n\
```\r\n";

    let mut cells = parse(initial).to_cells();
    assert_eq!(cells.len(), 3);

    // Save 1: edit cell A.
    cells[0].text = "# Cell A (edited)".to_string();
    let save1 = serialize_with_base(initial, &cells);
    assert!(save1.contains("~~~datascript title=\"keep\"\r\nfrom 'untouched.csv'\r\n~~~"));
    assert!(save1.contains("```ds\r\nfrom 'cell_b.csv'\r\n```"));
    assert_eq!(parse(&save1).to_cells(), cells);

    // Save 2: edit cell B against save1.
    cells[2].text = "from 'cell_b_v2.csv'".to_string();
    let save2 = serialize_with_base(&save1, &cells);
    assert!(save2.contains("~~~datascript title=\"keep\"\r\nfrom 'untouched.csv'\r\n~~~"));
    assert!(save2.contains("# Cell A (edited)"));
    assert!(save2.contains("from 'cell_b_v2.csv'"));
    assert_eq!(parse(&save2).to_cells(), cells);
}

#[test]
fn crlf_editor_lf_round_trip_preserves_untouched_crlf_cells() {
    let base = "\
---\r\n\
title: CRLF Notebook\r\n\
---\r\n\r\n\
# Intro\r\n\
Line two\r\n\r\n\
~~~ds\r\n\
let x = 1;\r\n\
from 'a.csv'\r\n\
~~~\r\n\r\n\
```datascript\r\n\
from 'b.csv'\r\n\
| take 5\r\n\
```\r\n";

    // Simulate an editor (CodeMirror) holding LF text for every cell and editing cell 1.
    let mut cells = parse(base).to_cells();
    for cell in &mut cells {
        assert!(!cell.text.contains('\r'));
    }
    cells[1].text = "let x = 2;\nfrom 'a.csv'".to_string();

    let saved = serialize_with_base(base, &cells);
    assert!(
        saved.starts_with("---\r\ntitle: CRLF Notebook\r\n---\r\n\r\n# Intro\r\nLine two\r\n\r\n")
    );
    assert!(saved.contains("```datascript\r\nfrom 'b.csv'\r\n| take 5\r\n```\r\n"));
    assert!(saved.contains("```ds\r\nlet x = 2;\r\nfrom 'a.csv'\r\n```"));
    assert_eq!(parse(&saved).to_cells(), cells);
}

// ---------------------------------------------------------------------------
// Position-mapping tests
// ---------------------------------------------------------------------------

#[test]
fn position_mapping_indented_tilde_crlf_and_multibyte() {
    // Line 1: # Café 😀\r\n
    // Line 2: \r\n
    // Line 3:   ~~~ds\r\n
    // Line 4:   from 'é😀.csv' | take 1\r\n
    // Line 5:  | where city == 'München'\r\n
    // Line 6:   ~~~\r\n
    let src = concat!(
        "# Café 😀\r\n",
        "\r\n",
        "  ~~~ds\r\n",
        "  from 'é😀.csv' | take 1\r\n",
        " | where city == 'München'\r\n",
        "  ~~~\r\n",
    );

    let nb = parse(src);
    let file = SourceFile::new("test.dsnb", src);
    assert_eq!(nb.cells.len(), 2);

    let ds = &nb.cells[1];
    assert_eq!(ds.kind, CellKind::DataScript);
    assert_eq!(
        ds.text,
        "from 'é😀.csv' | take 1\n| where city == 'München'"
    );

    // Check `take` on line 4 (2 spaces stripped from indent, `é` = 2B/1u16, `😀` = 4B/2u16).
    let take_cell_off = ds.text.find("take").unwrap();
    let take_pos = ds.file_position(take_cell_off);
    let take_file_off = src.find("take").unwrap();
    assert_eq!(take_pos.byte_offset, take_file_off);
    assert_eq!(take_pos.line, 4);
    assert_eq!(take_pos.column, file.line_col(take_file_off as u32).column);
    assert_eq!(
        take_pos.utf16_column,
        file.utf16_line_col(take_file_off as u32).column
    );
    assert_eq!(
        take_pos.utf16_offset,
        file.utf16_offset(take_file_off as u32)
    );
    // `  from 'é😀.csv' | ` => 18 chars (col 19), 19 UTF-16 units (utf16_col 20).
    assert_eq!(take_pos.column, 19);
    assert_eq!(take_pos.utf16_column, 20);

    // Check `München` on line 5 (1 space stripped, less than fence's 2-space indent).
    let mu_cell_off = ds.text.find("München").unwrap();
    let mu_pos = ds.file_position(mu_cell_off);
    let mu_file_off = src.find("München").unwrap();
    assert_eq!(mu_pos.byte_offset, mu_file_off);
    assert_eq!(mu_pos.line, 5);
    assert_eq!(mu_pos.column, file.line_col(mu_file_off as u32).column);
    assert_eq!(
        mu_pos.utf16_column,
        file.utf16_line_col(mu_file_off as u32).column
    );
    assert_eq!(mu_pos.utf16_offset, file.utf16_offset(mu_file_off as u32));

    // Check Span mapping and reverse lookup on every character boundary of both cells.
    for (cell_idx, cell) in nb.cells.iter().enumerate() {
        for (off, ch) in cell.text.char_indices() {
            if ch == '\n' {
                continue;
            }
            let pos = cell.file_position(off);
            assert_eq!(
                src[pos.byte_offset..].chars().next(),
                Some(ch),
                "cell {cell_idx} offset {off} mapped to wrong byte"
            );
            assert_eq!(pos.line, file.line_col(pos.byte_offset as u32).line);
            assert_eq!(pos.column, file.line_col(pos.byte_offset as u32).column);
            assert_eq!(
                pos.utf16_column,
                file.utf16_line_col(pos.byte_offset as u32).column
            );
            assert_eq!(pos.utf16_offset, file.utf16_offset(pos.byte_offset as u32));
            assert_eq!(cell.cell_offset_from_file_byte(pos.byte_offset), Some(off));
            assert_eq!(nb.cell_at_file_byte(pos.byte_offset), Some((cell_idx, off)));
        }
    }

    // Check `file_span` helper.
    let span = ds.file_span(take_cell_off..take_cell_off + 4, FileId(0));
    assert_eq!(&src[span.range()], "take");

    // Check empty DataScript cell position mapping.
    let empty_src = "```ds\r\n```\r\n";
    let empty_nb = parse(empty_src);
    assert_eq!(
        empty_nb.cells[0].file_position(0),
        FilePosition {
            byte_offset: 7,
            line: 2,
            column: 1,
            utf16_column: 1,
            utf16_offset: 7,
        }
    );
}

#[test]
fn position_mapping_unescaped_markdown_lines() {
    let src = "<!-- ds:cell:literal -->\n```ds:literal title=\"x\"\nfrom 'a.csv'\n```\n";
    let nb = parse(src);
    let file = SourceFile::new("esc.dsnb", src);
    let md = &nb.cells[0];
    assert_eq!(
        md.text,
        "<!-- ds:cell -->\n```ds title=\"x\"\nfrom 'a.csv'\n```"
    );

    // Offset pointing to `title` on line 2 accounts for the 8 removed bytes of `:literal`.
    let title_off = md.text.find("title").unwrap();
    let pos = md.file_position(title_off);
    let expected_byte = src.find("title").unwrap();
    assert_eq!(pos.byte_offset, expected_byte);
    assert_eq!(pos.line, 2);
    assert_eq!(pos.column, file.line_col(expected_byte as u32).column);
    assert_eq!(pos.utf16_offset, file.utf16_offset(expected_byte as u32));
    assert_eq!(
        md.cell_offset_from_file_byte(expected_byte),
        Some(title_off)
    );

    // Bytes inside the removed `:literal` suffix map cleanly to where it was stripped.
    let literal_file_byte = src.find(":literal").unwrap();
    let ds_end_in_md = md.text.find(" -->").unwrap();
    assert_eq!(
        md.cell_offset_from_file_byte(literal_file_byte + 3),
        Some(ds_end_in_md)
    );
}

#[test]
fn position_mapping_clamping_reverse_edges_and_empty_unclosed_fences() {
    let src = concat!(
        "  ```ds\r\n",
        "  from 'é😀.csv'\r\n",
        "  ```\r\n",
        "\r\n",
        "# Tail\r\n",
    );
    let nb = parse(src);
    let file = SourceFile::new("edge.dsnb", src);
    let ds = &nb.cells[0];

    // Out-of-range cell offset clamps to end of cell text.
    let eof_pos = ds.file_position(999);
    let expected_end = ds.file_position(ds.text.len());
    assert_eq!(eof_pos, expected_end);
    assert_eq!(eof_pos.byte_offset, src.find("\r\n  ```").unwrap());

    // Mid-character UTF-8 cell offset clamps back to the character's start boundary.
    let emoji_cell_off = ds.text.find('😀').unwrap();
    assert_eq!(
        ds.file_position(emoji_cell_off + 2),
        ds.file_position(emoji_cell_off)
    );

    // Reverse mapping: fence line and separator line return None.
    assert_eq!(ds.cell_offset_from_file_byte(0), None);
    assert_eq!(
        ds.cell_offset_from_file_byte(src.find("  ```").unwrap()),
        None
    );
    assert_eq!(nb.cell_at_file_byte(0), None);

    // Reverse mapping: stripped leading indentation clamps to line start (0).
    let line2_start = src.find("  from").unwrap();
    assert_eq!(ds.cell_offset_from_file_byte(line2_start), Some(0));
    assert_eq!(ds.cell_offset_from_file_byte(line2_start + 1), Some(0));

    // Reverse mapping: mid-character UTF-8 file byte clamps back to char boundary.
    let emoji_file_off = src.find('😀').unwrap();
    let mapped = ds.cell_offset_from_file_byte(emoji_file_off + 2).unwrap();
    assert!(ds.text.is_char_boundary(mapped));
    assert_eq!(mapped, emoji_cell_off);

    // Unclosed empty DataScript fences at EOF: without and with trailing CRLF.
    let unclosed_no_eol = "```ds";
    let nb1 = parse(unclosed_no_eol);
    let sf1 = SourceFile::new("u1.dsnb", unclosed_no_eol);
    let p1 = nb1.cells[0].file_position(0);
    assert_eq!(p1.byte_offset, 5);
    assert_eq!(p1.line, sf1.line_col(5).line);
    assert_eq!(p1.column, sf1.line_col(5).column);
    assert_eq!(p1.utf16_offset, sf1.utf16_offset(5));

    let unclosed_crlf = "```ds\r\n";
    let nb2 = parse(unclosed_crlf);
    let sf2 = SourceFile::new("u2.dsnb", unclosed_crlf);
    let p2 = nb2.cells[0].file_position(0);
    assert_eq!(p2.byte_offset, 7);
    assert_eq!(p2.line, sf2.line_col(7).line);
    assert_eq!(p2.column, sf2.line_col(7).column);
    assert_eq!(p2.utf16_offset, sf2.utf16_offset(7));

    // Confirm `\n` offset inside a multi-line cell maps to end of the line before `\r\n`.
    let multi = "```ds\r\nline1\r\nline2\r\n```\r\n";
    let nb3 = parse(multi);
    let sf3 = SourceFile::new("m.dsnb", multi);
    let nl_off = nb3.cells[0].text.find('\n').unwrap();
    let nl_pos = nb3.cells[0].file_position(nl_off);
    let expected_cr = multi.find("\r\nline2").unwrap();
    assert_eq!(nl_pos.byte_offset, expected_cr);
    assert_eq!(nl_pos.line, sf3.line_col(expected_cr as u32).line);
    assert_eq!(nl_pos.column, sf3.line_col(expected_cr as u32).column);
    assert_eq!(nl_pos.utf16_offset, sf3.utf16_offset(expected_cr as u32));
    assert_eq!(file.line_col(emoji_file_off as u32).line, 2);
}

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

/// Strips at most one trailing closing-fence line (`\n```+` or `\n~~~+`) that the serializer is
/// permitted to append when a cell left a top-level fence open before another cell.
fn equals_up_to_appended_closing_fence(expected: &Cell, actual: &Cell) -> bool {
    if expected.kind != actual.kind {
        return false;
    }
    if expected.text == actual.text {
        return true;
    }
    if expected.kind == CellKind::Markdown
        && let Some(suffix) = actual.text.strip_prefix(&expected.text)
        && let Some(rest) = suffix.strip_prefix('\n')
    {
        return rest.len() >= 3
            && (rest.bytes().all(|b| b == b'`') || rest.bytes().all(|b| b == b'~'));
    }
    false
}

fn line_strategy() -> impl Strategy<Value = String> {
    prop_oneof![
        3 => Just(String::new()),
        2 => Just("   ".to_string()),
        1 => Just("\t".to_string()),
        4 => Just("hello world".to_string()),
        2 => Just("# Heading".to_string()),
        2 => Just("---".to_string()),
        2 => Just("---   ".to_string()),
        1 => Just("----".to_string()),
        2 => Just("<!-- ds:cell -->".to_string()),
        2 => Just("<!-- ds:cell:literal -->".to_string()),
        2 => Just("  <!-- ds:cell -->  ".to_string()),
        2 => Just("<!-- ds:cell:literal:literal -->".to_string()),
        3 => Just("```ds".to_string()),
        2 => Just("  ```ds".to_string()),
        1 => Just("   ```ds".to_string()),
        1 => Just("    ```ds".to_string()),
        1 => Just("```ds`notafence".to_string()),
        2 => Just("```datascript extra=1".to_string()),
        2 => Just("```ds:literal".to_string()),
        2 => Just("~~~ds".to_string()),
        1 => Just("  ~~~ds".to_string()),
        1 => Just("~~~ds info`with`ticks".to_string()),
        2 => Just("~~~datascript:literal".to_string()),
        3 => Just("```".to_string()),
        2 => Just("````".to_string()),
        2 => Just("~~~".to_string()),
        2 => Just("```json".to_string()),
        2 => Just("````markdown".to_string()),
        1 => Just("    indented code".to_string()),
        1 => Just("===".to_string()),
        2 => Just("- item".to_string()),
        1 => Just("-".to_string()),
        1 => Just("- ```ds".to_string()),
        2 => Just("1. ordered".to_string()),
        1 => Just("2. ordered".to_string()),
        1 => Just("  - nested".to_string()),
        2 => Just("  ```ds".to_string()),
        2 => Just("> ```ds".to_string()),
        2 => Just("from 'orders.csv' | extend s = '```'".to_string()),
        2 => Just("Café 😀 naïve".to_string()),
    ]
}

fn cell_strategy() -> impl Strategy<Value = Cell> {
    (
        prop_oneof![Just(CellKind::DataScript), Just(CellKind::Markdown)],
        prop::collection::vec(line_strategy(), 0..6),
        prop_oneof![Just("\n"), Just("\r\n"), Just("\r")],
    )
        .prop_map(|(kind, lines, eol)| Cell {
            kind,
            text: lines.join(eol),
        })
}

#[derive(Debug, Clone)]
enum EditOp {
    Delete(usize),
    Insert(usize, Cell),
    Swap(usize, usize),
    Replace(usize, Cell),
}

fn edit_op_strategy() -> impl Strategy<Value = EditOp> {
    prop_oneof![
        (0usize..12).prop_map(EditOp::Delete),
        (0usize..12, cell_strategy()).prop_map(|(i, c)| EditOp::Insert(i, c)),
        (0usize..12, 0usize..12).prop_map(|(a, b)| EditOp::Swap(a, b)),
        (0usize..12, cell_strategy()).prop_map(|(i, c)| EditOp::Replace(i, c)),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(300))]

    #[test]
    fn prop_canonical_serialize_round_trips(cells in prop::collection::vec(cell_strategy(), 0..8)) {
        let normalized = normalize_cells(&cells);
        let serialized = serialize(&cells);
        let reparsed = parse(&serialized).to_cells();
        prop_assert_eq!(reparsed.len(), normalized.len(), "serialized:\n{:?}", serialized);
        for (exp, act) in normalized.iter().zip(reparsed.iter()) {
            prop_assert!(
                equals_up_to_appended_closing_fence(exp, act),
                "mismatch:\nexpected: {:?}\nactual:   {:?}\nserialized:\n{:?}",
                exp,
                act,
                serialized
            );
        }
    }

    #[test]
    fn prop_serialize_with_base_after_random_edits(
        initial in prop::collection::vec(cell_strategy(), 0..7),
        edits in prop::collection::vec(edit_op_strategy(), 1..6),
        use_crlf in any::<bool>(),
        with_frontmatter in any::<bool>(),
    ) {
        let mut base = serialize(&initial);
        if with_frontmatter {
            base = format!("---\ntitle: Test\n---\n\n{base}");
        }
        if use_crlf {
            base = base.replace('\n', "\r\n");
        }

        let mut target = parse(&base).to_cells();
        for op in edits {
            match op {
                EditOp::Delete(i) if !target.is_empty() => {
                    let idx = i % target.len();
                    target.remove(idx);
                }
                EditOp::Insert(i, c) => {
                    let idx = if target.is_empty() { 0 } else { i % (target.len() + 1) };
                    target.insert(idx, c);
                }
                EditOp::Swap(a, b) if !target.is_empty() => {
                    let len = target.len();
                    target.swap(a % len, b % len);
                }
                EditOp::Replace(i, c) if !target.is_empty() => {
                    let idx = i % target.len();
                    target[idx] = c;
                }
                _ => {}
            }
        }

        let expected = normalize_cells(&target);
        let saved = serialize_with_base(&base, &target);
        let reparsed_nb = parse(&saved);

        if with_frontmatter {
            prop_assert!(reparsed_nb.frontmatter.is_some());
        } else {
            prop_assert!(reparsed_nb.frontmatter.is_none());
        }

        let reparsed = reparsed_nb.to_cells();
        prop_assert_eq!(reparsed.len(), expected.len(), "base:\n{:?}\nsaved:\n{:?}", base, saved);
        for (exp, act) in expected.iter().zip(reparsed.iter()) {
            prop_assert!(
                equals_up_to_appended_closing_fence(exp, act),
                "mismatch:\nexpected: {:?}\nactual:   {:?}\nbase:\n{:?}\nsaved:\n{:?}",
                exp,
                act,
                base,
                saved
            );
        }

        // Verify position mapping matches SourceFile on every character, newline, and EOF of every reparsed cell.
        let sf = SourceFile::new("prop.dsnb", &saved);
        for cell in &reparsed_nb.cells {
            for (off, ch) in cell.text.char_indices() {
                let pos = cell.file_position(off);
                if ch != '\n' {
                    prop_assert_eq!(saved[pos.byte_offset..].chars().next(), Some(ch));
                }
                prop_assert_eq!(pos.line, sf.line_col(pos.byte_offset as u32).line);
                prop_assert_eq!(pos.column, sf.line_col(pos.byte_offset as u32).column);
                prop_assert_eq!(pos.utf16_column, sf.utf16_line_col(pos.byte_offset as u32).column);
                prop_assert_eq!(pos.utf16_offset, sf.utf16_offset(pos.byte_offset as u32));
            }
            let eof_pos = cell.file_position(cell.text.len());
            prop_assert_eq!(eof_pos.line, sf.line_col(eof_pos.byte_offset as u32).line);
            prop_assert_eq!(eof_pos.column, sf.line_col(eof_pos.byte_offset as u32).column);
            prop_assert_eq!(eof_pos.utf16_column, sf.utf16_line_col(eof_pos.byte_offset as u32).column);
            prop_assert_eq!(eof_pos.utf16_offset, sf.utf16_offset(eof_pos.byte_offset as u32));
        }
    }

    #[test]
    fn prop_arbitrary_raw_dsnb_parses_and_round_trips_under_edits(
        has_bom in any::<bool>(),
        raw_lines in prop::collection::vec(line_strategy(), 0..20),
        eols in prop::collection::vec(prop_oneof![Just("\n"), Just("\r\n"), Just("\r")], 0..20),
        trailing_eol in prop_oneof![Just(""), Just("\n"), Just("\r\n")],
        edits in prop::collection::vec(edit_op_strategy(), 0..5),
    ) {
        let mut base = String::new();
        if has_bom {
            base.push('\u{FEFF}');
        }
        for (i, line) in raw_lines.iter().enumerate() {
            base.push_str(line);
            if i + 1 < raw_lines.len() {
                let eol = eols.get(i).copied().unwrap_or("\n");
                base.push_str(eol);
            }
        }
        base.push_str(trailing_eol);

        let nb = parse(&base);
        let sf = SourceFile::new("raw.dsnb", &base);
        for cell in &nb.cells {
            prop_assert!(cell.raw_range().start <= cell.raw_range().end);
            prop_assert!(cell.raw_range().end <= base.len());
            prop_assert!(base.is_char_boundary(cell.raw_range().start));
            prop_assert!(base.is_char_boundary(cell.raw_range().end));
            prop_assert!(cell.content_range().start <= cell.content_range().end);
            prop_assert!(cell.content_range().end <= base.len());
            for (off, ch) in cell.text.char_indices() {
                let pos = cell.file_position(off);
                if ch != '\n' {
                    prop_assert_eq!(base[pos.byte_offset..].chars().next(), Some(ch));
                }
                prop_assert_eq!(pos.line, sf.line_col(pos.byte_offset as u32).line);
                prop_assert_eq!(pos.column, sf.line_col(pos.byte_offset as u32).column);
                prop_assert_eq!(pos.utf16_column, sf.utf16_line_col(pos.byte_offset as u32).column);
                prop_assert_eq!(pos.utf16_offset, sf.utf16_offset(pos.byte_offset as u32));
            }
            let eof_pos = cell.file_position(cell.text.len());
            prop_assert_eq!(eof_pos.line, sf.line_col(eof_pos.byte_offset as u32).line);
            prop_assert_eq!(eof_pos.column, sf.line_col(eof_pos.byte_offset as u32).column);
            prop_assert_eq!(eof_pos.utf16_column, sf.utf16_line_col(eof_pos.byte_offset as u32).column);
            prop_assert_eq!(eof_pos.utf16_offset, sf.utf16_offset(eof_pos.byte_offset as u32));
        }

        // Unedited save must be byte-for-byte identical to the base file.
        let untouched_cells = nb.to_cells();
        let untouched_saved = serialize_with_base(&base, &untouched_cells);
        prop_assert_eq!(&untouched_saved, &base);

        // Apply arbitrary edits against the non-canonical raw base.
        let mut target = nb.to_cells();
        for op in edits {
            match op {
                EditOp::Delete(i) if !target.is_empty() => {
                    let idx = i % target.len();
                    target.remove(idx);
                }
                EditOp::Insert(i, c) => {
                    let idx = if target.is_empty() { 0 } else { i % (target.len() + 1) };
                    target.insert(idx, c);
                }
                EditOp::Swap(a, b) if !target.is_empty() => {
                    let len = target.len();
                    target.swap(a % len, b % len);
                }
                EditOp::Replace(i, c) if !target.is_empty() => {
                    let idx = i % target.len();
                    target[idx] = c;
                }
                _ => {}
            }
        }
        let expected = normalize_cells(&target);
        let saved = serialize_with_base(&base, &target);
        let reparsed_nb = parse(&saved);
        prop_assert_eq!(
            reparsed_nb.frontmatter.as_ref().map(|f| &f.raw),
            nb.frontmatter.as_ref().map(|f| &f.raw),
            "base:\n{:?}\nsaved:\n{:?}",
            base,
            saved
        );
        let reparsed = reparsed_nb.to_cells();
        prop_assert_eq!(
            reparsed.len(),
            expected.len(),
            "base:\n{:?}\nsaved:\n{:?}",
            base,
            saved
        );
        for (exp, act) in expected.iter().zip(reparsed.iter()) {
            prop_assert!(
                equals_up_to_appended_closing_fence(exp, act),
                "mismatch:\nexpected: {:?}\nactual:   {:?}\nbase:\n{:?}\nsaved:\n{:?}",
                exp,
                act,
                base,
                saved
            );
        }
    }
}

#[test]
fn datascript_cell_at_file_byte_distinguishes_body_lines_from_fences_and_prose() {
    let src = concat!(
        "---\n",
        "title: Demo\n",
        "---\n",
        "\n",
        "# Heading\n",
        "\n",
        "  ```ds\n",
        "  let x = 1;\n",
        "  ```\n",
        "\n",
        "```ds\n",
        "```\n",
        "\n",
        "```ds\n",
        "\n",
        "```\n",
    );
    let nb = parse(src);

    // Frontmatter, Markdown prose, and fence lines return None.
    assert_eq!(nb.datascript_cell_at_file_byte(0), None);
    assert_eq!(
        nb.datascript_cell_at_file_byte(src.find("# Heading").unwrap()),
        None
    );
    assert_eq!(
        nb.datascript_cell_at_file_byte(src.find("  ```ds").unwrap()),
        None
    );
    assert_eq!(
        nb.datascript_cell_at_file_byte(src.find("  ```\n").unwrap()),
        None
    );

    // Inside indented DataScript cell body: both stripped indent and code map into cell 1.
    let indented_line = src.find("  let x = 1;").unwrap();
    assert_eq!(nb.datascript_cell_at_file_byte(indented_line), Some((1, 0)));
    assert_eq!(
        nb.datascript_cell_at_file_byte(indented_line + 2),
        Some((1, 0))
    );
    assert_eq!(
        nb.datascript_cell_at_file_byte(indented_line + 6),
        Some((1, 4))
    );

    // Zero-line closed fence ` ```ds\n``` `: closing fence start returns None.
    let zero_line_close = src.find("```ds\n```").unwrap() + "```ds\n".len();
    assert_eq!(nb.datascript_cell_at_file_byte(zero_line_close), None);

    // One empty body line ` ```ds\n\n``` `: the blank body line maps to (cell, 0).
    let blank_body_line = src.find("```ds\n\n```").unwrap() + "```ds\n".len();
    assert_eq!(
        nb.datascript_cell_at_file_byte(blank_body_line),
        Some((3, 0))
    );

    // Unclosed fence without trailing newline returns None; with trailing newline returns Some.
    let unclosed_no_eol = "```ds";
    assert_eq!(parse(unclosed_no_eol).datascript_cell_at_file_byte(5), None);
    let unclosed_with_eol = "```ds\n";
    assert_eq!(
        parse(unclosed_with_eol).datascript_cell_at_file_byte(6),
        Some((0, 0))
    );
}

#[test]
fn map_stitched_diagnostic_maps_cross_cell_ds1003_and_suggestions_to_dsnb_spans() {
    use datascript_compiler::{Capabilities, NoSchemas, StitchedProgram, check};
    use datascript_diagnostics::codes::{DS0004, DS1003};
    use datascript_diagnostics::{Diagnostic, FileId, SourceFile};

    let src = concat!(
        "# Notebook\r\n",
        "\r\n",
        "  ```ds\r\n",
        "  let threshold = 10;\r\n",
        "  ```\r\n",
        "\r\n",
        "Some prose with emoji 🚀.\r\n",
        "\r\n",
        "~~~datascript\r\n",
        "let threshold = 20;\r\n",
        "~~~\r\n",
    );
    let nb = parse(src);
    let cells = nb.to_cells();
    let stitched = StitchedProgram::whole_notebook(&cells);
    let stitched_src = stitched.source("demo.dsnb");
    let analysis = check(
        &stitched_src,
        StitchedProgram::FILE_ID,
        &NoSchemas,
        &Capabilities::full(),
    );

    let file = FileId(7);
    let mapped = nb.map_stitched_diagnostics(&stitched, analysis.diagnostics, file);
    let ds1003 = mapped
        .iter()
        .find(|d| d.code == DS1003)
        .expect("cross-cell DS1003");
    let raw_file = SourceFile::new("demo.dsnb", src);

    let primary = ds1003.primary.as_ref().expect("primary label");
    assert_eq!(primary.span.file, file);
    assert_eq!(&src[primary.span.range()], "threshold");
    assert_eq!(raw_file.line_col(primary.span.start).line, 10);
    assert_eq!(raw_file.line_col(primary.span.start).column, 5);

    let secondary = ds1003.secondary.first().expect("secondary label");
    assert_eq!(secondary.span.file, file);
    assert_eq!(&src[secondary.span.range()], "threshold");
    assert_eq!(raw_file.line_col(secondary.span.start).line, 4);
    assert_eq!(raw_file.line_col(secondary.span.start).column, 7);

    // Location-less DS0004 on a Markdown-only notebook maps to `file`.
    let md_only = parse("# Just prose\n");
    let md_cells = md_only.to_cells();
    let md_stitched = StitchedProgram::whole_notebook(&md_cells);
    let ds0004 = Diagnostic::warning(DS0004, "this program has no query to run")
        .in_file(StitchedProgram::FILE_ID);
    let mapped_ds0004 = md_only.map_stitched_diagnostic(&md_stitched, ds0004, file);
    assert_eq!(mapped_ds0004.file, Some(file));
}

#[test]
fn append_closing_fence_after_lone_cr_preserves_trailing_empty_line() {
    let base = "\n1. ordered\n~~~ds\n```json\n```json\n\n```json\n\r\r\n";
    let mut cells = parse(base).to_cells();
    cells.push(Cell::datascript(""));
    let saved = serialize_with_base(base, &cells);
    let reparsed = parse(&saved).to_cells();
    assert_eq!(reparsed, normalize_cells(&cells));
}
