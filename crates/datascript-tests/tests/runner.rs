//! Tests for the runner itself, with a fake driver, in a scratch directory.

use std::fs;
use std::path::{Path, PathBuf};

use datascript_tests::runner::{discover, prepare};
use datascript_tests::{CaseInput, Driver, DriverConfig, DriverResult, Drivers, Mode};

/// Supports `check` only. Echoes the query upper-cased, plus the absolute path of the case's
/// directory so path normalization is exercised.
struct Echo;

impl Driver for Echo {
    fn engine(&self) -> &str {
        "datafusion"
    }

    fn supports(&self, mode: Mode) -> bool {
        mode == Mode::Check
    }

    fn check(&self, input: &CaseInput<'_>) -> DriverResult {
        assert_eq!(input.config.target_partitions, 1);
        Ok(format!(
            "{}dir: {}\n",
            input.query.to_uppercase(),
            input.base_dir().join("data.csv").display()
        ))
    }
}

fn scratch(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("nested/deeper")).unwrap();
    dir.canonicalize().unwrap()
}

fn drivers() -> Drivers {
    Drivers::new(DriverConfig::default()).with(Echo)
}

fn run(path: &Path, root: &Path, bless: bool) -> Result<(), String> {
    let prepared = prepare(path.to_path_buf(), root, &drivers(), bless);
    assert!(!prepared.ignored, "{path:?} was ignored");
    (prepared.run)()
}

#[test]
fn discovers_recursively_and_sorted() {
    let root = scratch("discover");
    for p in [
        "b.dstest",
        "a.dstest",
        "nested/deeper/c.dstest",
        "nested/notes.md",
    ] {
        fs::write(root.join(p), "").unwrap();
    }
    let found: Vec<_> = discover(&root)
        .unwrap()
        .into_iter()
        .map(|p| {
            p.strip_prefix(&root)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect();
    assert_eq!(found, ["a.dstest", "b.dstest", "nested/deeper/c.dstest"]);
}

#[test]
fn discover_propagates_read_dir_errors() {
    let missing = scratch("discover_missing").join("does_not_exist");
    let err = discover(&missing).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
}

#[test]
fn non_run_modes_never_apply_any_order_sorting() {
    struct TableEcho;
    impl Driver for TableEcho {
        fn engine(&self) -> &str {
            "datafusion"
        }
        fn supports(&self, mode: Mode) -> bool {
            matches!(mode, Mode::Check | Mode::Run)
        }
        fn check(&self, _input: &CaseInput<'_>) -> DriverResult {
            Ok("x\nstring\n------\nb\na\n".to_string())
        }
        fn run(&self, _input: &CaseInput<'_>) -> DriverResult {
            Ok("x\nstring\n------\nb\na\n".to_string())
        }
    }

    let root = scratch("order_mode");
    let drivers = Drivers::new(DriverConfig::default()).with(TableEcho);

    // In `mode: check` (where `output_order_defined` returns `None`, which would default to
    // `Order::Any` in `mode: run`), lines are NOT reordered as table rows.
    let check_case = root.join("check.dstest");
    fs::write(
        &check_case,
        "mode: check\n---- query\nx\n---- expected\nx\nstring\n------\na\nb\n",
    )
    .unwrap();
    let prepared = prepare(check_case, &root, &drivers, false);
    let err = (prepared.run)().unwrap_err();
    assert!(
        err.contains("output does not match\n") && err.contains("+b\n a\n-b\n"),
        "expected a strict row-order diff without sorting, got:\n{err}"
    );
    assert!(
        !err.contains("rows sorted"),
        "mode: check should never sort rows, got:\n{err}"
    );

    // A `mode: check` case matching the exact row order (`b`, `a`) passes.
    let check_exact = root.join("check_exact.dstest");
    fs::write(
        &check_exact,
        "mode: check\n---- query\nx\n---- expected\nx\nstring\n------\nb\na\n",
    )
    .unwrap();
    let prepared = prepare(check_exact, &root, &drivers, false);
    (prepared.run)().unwrap();

    // In `mode: run`, table rows ARE sorted when order is `any`.
    let run_case = root.join("run.dstest");
    fs::write(
        &run_case,
        "mode: run\norder: any\n---- query\nx\n---- expected\nx\nstring\n------\na\nb\n",
    )
    .unwrap();
    let prepared = prepare(run_case, &root, &drivers, false);
    (prepared.run)().unwrap();
}

#[test]
fn any_order_sorts_render_like_data_cell_regardless_of_row_order() {
    let root = scratch("render_cell_order");
    fs::write(root.join("data.csv"), "msg\nzeta\nrender: table\n").unwrap();
    let drivers = Drivers::current();

    // Without `render`, `render: table` is a data cell and sorts even when it arrives last.
    let no_render = root.join("no_render.dstest");
    fs::write(
        &no_render,
        "mode: run\norder: any\n---- query\nfrom 'data.csv'\n---- expected\nmsg\nstring\n-------------\nrender: table\nzeta\n",
    )
    .unwrap();
    let prepared = prepare(no_render, &root, &drivers, false);
    (prepared.run)().unwrap();

    // With `| render table`, the footer stays pinned while the `render: table` data cell sorts.
    let with_render = root.join("with_render.dstest");
    fs::write(
        &with_render,
        "mode: run\norder: any\n---- query\nfrom 'data.csv' | render table\n---- expected\nmsg\nstring\n-------------\nrender: table\nzeta\nrender: table\n",
    )
    .unwrap();
    let prepared = prepare(with_render, &root, &drivers, false);
    (prepared.run)().unwrap();
}

#[test]
fn passing_case_with_normalized_path() {
    let root = scratch("pass");
    let case = root.join("nested/ok.dstest");
    fs::write(
        &case,
        "mode: check\n---- query\nt | take 1\n---- expected\nT | TAKE 1\ndir: <test>/data.csv\n",
    )
    .unwrap();
    run(&case, &root, false).unwrap();
}

#[test]
fn mismatch_shows_file_line_and_diff() {
    let root = scratch("mismatch");
    let case = root.join("bad.dstest");
    fs::write(
        &case,
        "mode: check\n---- query\nx\n---- expected\nY\ndir: <test>/data.csv\n",
    )
    .unwrap();
    let err = run(&case, &root, false).unwrap_err();
    assert_eq!(
        err,
        "bad.dstest:4: output does not match\n\
         --- expected\n+++ actual\n@@ -1,2 +1,2 @@\n-Y\n+X\n dir: <test>/data.csv\n\n\
         run with DS_BLESS=1 to accept the actual output"
    );
}

#[test]
fn missing_expected_section_asks_for_bless() {
    let root = scratch("missing");
    let case = root.join("new.dstest");
    fs::write(&case, "mode: check\n---- query\nx\n").unwrap();
    let err = run(&case, &root, false).unwrap_err();
    assert!(
        err.starts_with("new.dstest: no `---- expected` section; run with DS_BLESS=1"),
        "{err}"
    );
}

#[test]
fn malformed_file_fails_naming_file_and_line() {
    let root = scratch("malformed");
    let case = root.join("nested/broken.dstest");
    fs::write(&case, "# ok\nmode: check\nordr: any\n---- query\nx\n").unwrap();
    let prepared = prepare(case, &root, &drivers(), false);
    assert_eq!(prepared.kind, "invalid");
    assert!(!prepared.ignored);
    assert_eq!(
        (prepared.run)().unwrap_err(),
        "nested/broken.dstest:3: unknown header key `ordr` (did you mean `order`?)"
    );
}

#[test]
fn unknown_engine_names_the_header_line() {
    let root = scratch("engine");
    let case = root.join("e.dstest");
    fs::write(&case, "mode: check\nengine: datafusoin\n---- query\nx\n").unwrap();
    let prepared = prepare(case, &root, &drivers(), false);
    assert_eq!(
        (prepared.run)().unwrap_err(),
        "e.dstest:2: unknown engine `datafusoin` (did you mean `datafusion`?)"
    );
}

#[test]
fn unsupported_modes_and_skip_are_ignored() {
    let root = scratch("ignored");
    let run_case = root.join("run.dstest");
    fs::write(&run_case, "mode: run\n---- query\nx\n---- expected\ny\n").unwrap();
    let prepared = prepare(run_case, &root, &drivers(), false);
    assert!(prepared.ignored);
    assert_eq!(prepared.kind, "run");

    let skipped = root.join("skip.dstest");
    fs::write(&skipped, "mode: check\nskip: known bug\n---- query\nx\n").unwrap();
    assert!(prepare(skipped, &root, &drivers(), false).ignored);
}

#[test]
fn bless_rewrites_expected_and_is_idempotent() {
    let root = scratch("bless");
    let case = root.join("b.dstest");
    let original = "# Description stays.\nmode: check\n\n---- query\nq  \n---- expected\nstale\n";
    fs::write(&case, original).unwrap();

    run(&case, &root, true).unwrap();
    let blessed = fs::read_to_string(&case).unwrap();
    assert_eq!(
        blessed,
        "# Description stays.\nmode: check\n\n---- query\nq  \n---- expected\nQ  \ndir: <test>/data.csv\n"
    );

    run(&case, &root, true).unwrap();
    assert_eq!(fs::read_to_string(&case).unwrap(), blessed);
    run(&case, &root, false).unwrap();
}

#[test]
fn multi_engine_shared_per_engine_failure_labels_and_bless_splitting() {
    struct StaticDriver {
        name: &'static str,
        prefix: &'static str,
    }
    impl Driver for StaticDriver {
        fn engine(&self) -> &str {
            self.name
        }
        fn supports(&self, mode: Mode) -> bool {
            mode == Mode::Check
        }
        fn check(&self, input: &CaseInput<'_>) -> DriverResult {
            Ok(format!("{}{}", self.prefix, input.query))
        }
    }

    let same_drivers = Drivers::new(DriverConfig::default())
        .with(StaticDriver {
            name: "alpha",
            prefix: "ok: ",
        })
        .with(StaticDriver {
            name: "beta",
            prefix: "ok: ",
        });
    let diff_drivers = Drivers::new(DriverConfig::default())
        .with(StaticDriver {
            name: "alpha",
            prefix: "alpha: ",
        })
        .with(StaticDriver {
            name: "beta",
            prefix: "beta: ",
        });

    let root = scratch("multi_engine");

    // 1. Shared `---- expected` passes when both engines agree.
    let shared = root.join("shared.dstest");
    fs::write(
        &shared,
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected\nok: q\n",
    )
    .unwrap();
    let prepared = prepare(shared.clone(), &root, &same_drivers, false);
    assert!(!prepared.ignored);
    (prepared.run)().unwrap();

    // 2. Per-engine `---- expected[<engine>]` passes when engines legitimately differ.
    let per_engine = root.join("per_engine.dstest");
    fs::write(
        &per_engine,
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected[alpha]\nalpha: q\n---- expected[beta]\nbeta: q\n",
    )
    .unwrap();
    let prepared = prepare(per_engine.clone(), &root, &diff_drivers, false);
    (prepared.run)().unwrap();

    // 3. Mismatches include `[engine]` failure labels for each failing engine.
    let mismatch = root.join("mismatch.dstest");
    fs::write(
        &mismatch,
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected\nalpha: q\n",
    )
    .unwrap();
    let err = (prepare(mismatch.clone(), &root, &diff_drivers, false).run)().unwrap_err();
    assert!(
        err.contains("mismatch.dstest:5 [beta]: output does not match"),
        "expected `[beta]` failure label, got:\n{err}"
    );
    assert!(
        !err.contains("[alpha]"),
        "passing engine should not be reported as failed:\n{err}"
    );

    // 4. Multi-engine bless keeps the first engine as default `---- expected` and splits out
    //    `---- expected[beta]` when outputs differ, and collapses back to a single `---- expected`
    //    when they match.
    let bless_diff = root.join("bless_diff.dstest");
    fs::write(
        &bless_diff,
        "mode: check\nengine: alpha, beta\n---- query\nq\n",
    )
    .unwrap();
    (prepare(bless_diff.clone(), &root, &diff_drivers, true).run)().unwrap();
    assert_eq!(
        fs::read_to_string(&bless_diff).unwrap(),
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected\nalpha: q\n---- expected[beta]\nbeta: q\n"
    );
    (prepare(bless_diff.clone(), &root, &diff_drivers, false).run)().unwrap();

    let bless_same = root.join("bless_same.dstest");
    fs::write(
        &bless_same,
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected[alpha]\nold1\n---- expected[beta]\nold2\n",
    )
    .unwrap();
    (prepare(bless_same.clone(), &root, &same_drivers, true).run)().unwrap();
    assert_eq!(
        fs::read_to_string(&bless_same).unwrap(),
        "mode: check\nengine: alpha, beta\n---- query\nq\n---- expected\nok: q\n"
    );
    (prepare(bless_same, &root, &same_drivers, false).run)().unwrap();
}
