//! End-to-end CLI tests for `.dsnb` notebooks (`ds check`, `ds run`, `ds explain`; M4-06).

use std::fs;
use std::path::{Path, PathBuf};

use assert_cmd::Command;
use predicates::prelude::*;
use predicates::str::contains;

fn repo_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn data_dir() -> PathBuf {
    repo_dir().join("tests/data")
}

fn copy_orders(dir: &Path) {
    fs::copy(data_dir().join("orders.csv"), dir.join("orders.csv")).unwrap();
}

fn ds() -> Command {
    let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_ds"));
    cmd.current_dir(data_dir()).env_remove("NO_COLOR");
    Command::from_std(cmd)
}

fn write_file(dir: &Path, name: &str, text: &str) -> PathBuf {
    let path = dir.join(name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&path, text).unwrap();
    path
}

// ---- ds check ----

#[test]
fn check_valid_notebook_with_cross_cell_lets_succeeds() {
    let dir = tempfile::tempdir().unwrap();
    copy_orders(dir.path());
    let nb = write_file(
        dir.path(),
        "analysis.dsnb",
        "\
---
title: Orders analysis
---

# Setup

  ```ds
  let threshold = 100;
  let big = from 'orders.csv' | where amount > threshold;
  ```

Let's inspect the filtered orders.

~~~datascript
from big
| summarize n = count() by customer_id
| sort by n desc, customer_id asc
| take 3
~~~
",
    );

    ds().args(["check", nb.to_str().unwrap()])
        .assert()
        .success()
        .stdout("")
        .stderr("");
}

#[test]
fn check_notebook_reports_exact_dsnb_lines_columns_and_cross_cell_ds1003() {
    let dir = tempfile::tempdir().unwrap();
    copy_orders(dir.path());
    // Line 1: # Header
    // Line 2: (blank)
    // Line 3:   ```ds
    // Line 4:   let cutoff = 100;
    // Line 5:   ```
    // Line 6: (blank)
    // Line 7: Middle prose
    // Line 8: (blank)
    // Line 9: ```ds
    // Line 10: let cutoff = 200;
    // Line 11: from 'orders.csv' | project amout
    // Line 12: ```
    let nb = write_file(
        dir.path(),
        "errors.dsnb",
        "\
# Header

  ```ds
  let cutoff = 100;
  ```

Middle prose

```ds
let cutoff = 200;
from 'orders.csv' | project amout
```
",
    );
    let nb_str = nb.to_str().unwrap();

    let output = ds()
        .args(["check", nb_str])
        .assert()
        .code(1)
        .stdout("")
        .get_output()
        .stderr
        .clone();
    let stderr = String::from_utf8(output).unwrap();

    // Cross-cell DS1003 points at line 10 (redeclaration) and line 4 (first definition, indented).
    assert!(stderr.contains("error[DS1003]"), "{stderr}");
    assert!(stderr.contains("errors.dsnb:10:5"), "{stderr}");
    assert!(stderr.contains("4 |   let cutoff = 100;"), "{stderr}");
    assert!(stderr.contains("10 | let cutoff = 200;"), "{stderr}");

    // Unknown column DS1001 points at line 11, column 29.
    assert!(stderr.contains("error[DS1001]"), "{stderr}");
    assert!(stderr.contains("errors.dsnb:11:29"), "{stderr}");
    assert!(
        stderr.contains("11 | from 'orders.csv' | project amout"),
        "{stderr}"
    );

    // JSON output reports exact 1-based UTF-16 `.dsnb` line and column numbers.
    let json_bytes = ds()
        .args(["check", nb_str, "--format", "json"])
        .assert()
        .code(1)
        .stderr("")
        .get_output()
        .stdout
        .clone();
    let report: serde_json::Value = serde_json::from_slice(&json_bytes).unwrap();
    let diags = report["diagnostics"].as_array().unwrap();
    let ds1003 = diags.iter().find(|d| d["code"] == "DS1003").unwrap();
    assert_eq!(ds1003["primary"]["span"]["line"], 10);
    assert_eq!(ds1003["primary"]["span"]["column"], 5);
    assert_eq!(ds1003["secondary"][0]["span"]["line"], 4);
    assert_eq!(ds1003["secondary"][0]["span"]["column"], 7);

    let ds1001 = diags.iter().find(|d| d["code"] == "DS1001").unwrap();
    assert_eq!(ds1001["primary"]["span"]["line"], 11);
    assert_eq!(ds1001["primary"]["span"]["column"], 29);
}

#[test]
fn check_notebook_deny_warnings_and_mixed_with_ds_script() {
    let dir = tempfile::tempdir().unwrap();
    copy_orders(dir.path());
    let nb = write_file(
        dir.path(),
        "warn.dsnb",
        "\
# Sort without direction

```ds
from 'orders.csv' | sort by order_id | take 1
```
",
    );
    let script = write_file(dir.path(), "ok.ds", "from 'orders.csv' | take 1\n");

    // Without --deny-warnings: exit 0, warning printed at line 4 of warn.dsnb.
    ds().args(["check", script.to_str().unwrap(), nb.to_str().unwrap()])
        .assert()
        .success()
        .stderr(contains("warning[DS2103]").and(contains("warn.dsnb:4:")));

    // With --deny-warnings: exit 1.
    ds().args(["check", nb.to_str().unwrap(), "--deny-warnings"])
        .assert()
        .code(1)
        .stderr(contains("warning[DS2103]").and(contains("warn.dsnb:4:")));
}

// ---- ds run ----

#[test]
fn run_notebook_executes_multiple_cells_with_cross_cell_lets_and_relative_paths() {
    let dir = tempfile::tempdir().unwrap();
    write_file(dir.path(), "data/items.csv", "id,price\na,10\nb,25\nc,40\n");
    // Relative path resolves against the `.dsnb` file's parent directory (`notebooks/`).
    // Line 1: # Report
    // Line 2: (blank)
    // Line 3: ```ds
    // Line 4: let min_price = 15;
    // Line 5: let filtered = from '../data/items.csv' | where price > min_price;
    // Line 6: ```
    // Line 7: (blank)
    // Line 8: ## Summary
    // Line 9: (blank)
    // Line 10: ```ds
    // Line 11: from filtered | count
    // Line 12: ```
    // Line 13: (blank)
    // Line 14: ```datascript
    // Line 15: from filtered | sort by id asc | project id, price
    // Line 16: ```
    let nb = write_file(
        dir.path(),
        "notebooks/report.dsnb",
        "\
# Report

```ds
let min_price = 15;
let filtered = from '../data/items.csv' | where price > min_price;
```

## Summary

```ds
from filtered | count
```

```datascript
from filtered | sort by id asc | project id, price
```
",
    );
    let nb_str = nb.to_str().unwrap();

    // Default table format prints both queries with exact `.dsnb` line numbers.
    ds().args(["run", nb_str])
        .assert()
        .success()
        .stderr("")
        .stdout(
            contains("== query 1 (line 11) ==")
                .and(contains("count\nlong"))
                .and(contains("== query 2 (line 15) =="))
                .and(contains("b      |    25"))
                .and(contains("c      |    40")),
        );

    // Single-result format without --statement lists exact `.dsnb` lines in the tip.
    ds().args(["run", nb_str, "--format", "csv"])
        .assert()
        .code(2)
        .stderr(contains("1 (line 11), 2 (line 15)"));

    // CSV with --statement 2.
    ds().args(["run", nb_str, "--statement", "2", "--format", "csv"])
        .assert()
        .success()
        .stdout("id,price\nb,25\nc,40\n");

    // JSON prints both results.
    let json_bytes = ds()
        .args(["run", nb_str, "--format", "json"])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let parsed: serde_json::Value = serde_json::from_slice(&json_bytes).unwrap();
    let results = parsed.as_array().unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["rows"][0]["count"], 2);
    assert_eq!(results[1]["rows"][0]["id"], "b");
    assert_eq!(results[1]["rows"][1]["id"], "c");

    // NDJSON with --statement 2.
    ds().args(["run", nb_str, "--statement", "2", "--format", "ndjson"])
        .assert()
        .success()
        .stdout("{\"id\":\"b\",\"price\":25}\n{\"id\":\"c\",\"price\":40}\n");

    // Arrow IPC to a file with --statement 2.
    let arrow_out = dir.path().join("out.arrow");
    ds().args([
        "run",
        nb_str,
        "--statement",
        "2",
        "--format",
        "arrow",
        "--output",
        arrow_out.to_str().unwrap(),
    ])
    .assert()
    .success();
    assert!(fs::metadata(&arrow_out).unwrap().len() > 0);
}

#[test]
fn run_notebook_shares_one_now_clock_across_cells() {
    let dir = tempfile::tempdir().unwrap();
    write_file(dir.path(), "one.csv", "k\n1\n");
    let nb = write_file(
        dir.path(),
        "clock.dsnb",
        "\
# Shared clock (D-015)

```ds
let t0 = now();
from 'one.csv' | project ts = t0
```

```ds
from 'one.csv' | project ts = now(), same = (now() == t0)
```
",
    );

    let json_bytes = ds()
        .args(["run", nb.to_str().unwrap(), "--format", "json"])
        .assert()
        .success()
        .stderr("")
        .get_output()
        .stdout
        .clone();
    let results: serde_json::Value = serde_json::from_slice(&json_bytes).unwrap();
    let ts1 = results[0]["rows"][0]["ts"].as_str().unwrap();
    let ts2 = results[1]["rows"][0]["ts"].as_str().unwrap();
    assert_eq!(
        ts1, ts2,
        "all cells in one `ds run` must see the same now()"
    );
    assert_eq!(results[1]["rows"][0]["same"], true);
}

#[test]
fn run_notebook_maps_render_info_runtime_error_and_empty_notebook_ds0004() {
    let dir = tempfile::tempdir().unwrap();
    write_file(dir.path(), "nums.csv", "label,x\na,1\nb,0\n");

    // Chart info DS5001 points at the exact `.dsnb` line of `render`.
    let chart_nb = write_file(
        dir.path(),
        "chart.dsnb",
        "\
# Chart

```ds
from 'nums.csv'
| project label, x
| render barchart
```
",
    );
    ds().args(["run", chart_nb.to_str().unwrap()])
        .assert()
        .success()
        .stderr(contains("info[DS5001]").and(contains("chart.dsnb:6:")));

    // Runtime division by zero DS4003 points at the exact `.dsnb` line.
    let runtime_nb = write_file(
        dir.path(),
        "div0.dsnb",
        "\
# Runtime failure

```ds
from 'nums.csv'
| extend bad = 10 / x
```
",
    );
    ds().args(["run", runtime_nb.to_str().unwrap()])
        .assert()
        .code(1)
        .stderr(contains("error[DS4003]").and(contains("div0.dsnb:5:")));

    // Markdown-only notebook warns DS0004 naming the `.dsnb` file.
    let empty_nb = write_file(dir.path(), "notes.dsnb", "# Only prose\n\nNo code yet.\n");
    ds().args(["run", empty_nb.to_str().unwrap()])
        .assert()
        .success()
        .stdout("")
        .stderr(contains("warning[DS0004]").and(contains("notes.dsnb")));
}

#[test]
fn run_notebook_refuses_to_execute_when_any_cell_has_an_error() {
    let dir = tempfile::tempdir().unwrap();
    write_file(dir.path(), "one.csv", "x\n1\n");
    let nb = write_file(
        dir.path(),
        "broken.dsnb",
        "\
# First cell is valid

```ds
from 'one.csv' | project x
```

# Second cell has an error

```ds
from 'one.csv' | project missing_col
```
",
    );

    ds().args(["run", nb.to_str().unwrap()])
        .assert()
        .code(1)
        .stdout("")
        .stderr(contains("error[DS1001]").and(contains("broken.dsnb:10:")));
}

// ---- ds explain ----

#[test]
fn explain_notebook_prints_plans_for_each_query_cell_and_maps_errors() {
    let dir = tempfile::tempdir().unwrap();
    write_file(dir.path(), "sales.csv", "region,amount\neu,10\nus,20\n");

    let nb = write_file(
        dir.path(),
        "plan.dsnb",
        "\
# Explain test

```ds
let big = from 'sales.csv' | where amount > 5;
```

```ds
from big | count
```

```ds
from big | project region | take 1
```
",
    );

    ds().args(["explain", nb.to_str().unwrap()])
        .assert()
        .success()
        .stderr("")
        .stdout(
            contains("Aggregate:")
                .and(contains("Limit: 1"))
                .and(contains("Filter:")),
        );

    let broken = write_file(
        dir.path(),
        "bad-plan.dsnb",
        "\
# Broken explain

```ds
from 'sales.csv' | project nope
```
",
    );
    ds().args(["explain", broken.to_str().unwrap()])
        .assert()
        .code(1)
        .stdout("")
        .stderr(contains("error[DS1001]").and(contains("bad-plan.dsnb:4:")));
}

#[test]
fn example_sales_analysis_notebook_checks_runs_and_explains() {
    let example = repo_dir().join("examples/sales_analysis.dsnb");

    ds().current_dir(std::env::temp_dir())
        .args(["check", "--deny-warnings"])
        .arg(&example)
        .assert()
        .success()
        .stdout("")
        .stderr("");

    ds().current_dir(std::env::temp_dir())
        .arg("run")
        .arg(&example)
        .assert()
        .success()
        .stderr("")
        .stdout(
            contains("== query 1")
                .and(contains("c-042       | Hana Sato"))
                .and(contains("== query 2"))
                .and(contains("JP      |      7 | 1250.5")),
        );

    ds().current_dir(std::env::temp_dir())
        .args(["run", "--statement", "1", "--format", "csv"])
        .arg(&example)
        .assert()
        .success()
        .stderr("")
        .stdout(contains(
            "customer_id,name,orders,revenue\nc-042,Hana Sato,7,1250.5\n",
        ));

    ds().current_dir(std::env::temp_dir())
        .arg("explain")
        .arg(&example)
        .assert()
        .success()
        .stderr("")
        .stdout(contains("Join:").and(contains("Aggregate:")));
}

#[test]
fn uppercase_dsnb_extension_supports_table_and_max_rows_flags() {
    let dir = tempfile::tempdir().unwrap();
    let nb = write_file(
        dir.path(),
        "REPORT.DSNB",
        "\
# Uppercase notebook

```ds
let top = from o | sort by order_id asc | project order_id;
```

```ds
from top
```
",
    );
    let nb_str = nb.to_str().unwrap();

    // `ds check` recognizes `.DSNB` case-insensitively and binds `--table`.
    ds().args(["check", nb_str, "--table", "o=orders.csv"])
        .assert()
        .success()
        .stdout("")
        .stderr("");

    // `ds run` honors `--table` and `--max-rows` on `.DSNB`.
    ds().args(["run", nb_str, "--table", "o=orders.csv", "--max-rows", "2"])
        .assert()
        .success()
        .stderr("")
        .stdout(
            contains("o-0001\n")
                .and(contains("o-0002\n"))
                .and(contains("… 48 more rows (show them with --max-rows 50)")),
        );

    // `ds explain` honors `--table` on `.DSNB`.
    ds().args(["explain", nb_str, "--table", "o=orders.csv"])
        .assert()
        .success()
        .stderr("")
        .stdout(contains("Scan: table `o`"));
}
