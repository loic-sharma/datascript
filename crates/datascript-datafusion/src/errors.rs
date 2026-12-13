//! Runtime errors that know where they come from, and the mapping from DataFusion errors to
//! diagnostics (DIAGNOSTICS.md rule 10).
//!
//! Every UDF and UDAF this backend lowers to carries the span of the expression it computes. When
//! it fails, it returns a [`RuntimeError`] with that span inside a `DataFusionError::External`, so
//! the diagnostic points at the expression that failed, whether DataFusion ran it while folding
//! constants or while executing.

use std::error::Error;
use std::fmt;

use datafusion::arrow::error::ArrowError;
use datafusion::error::DataFusionError;
use datascript_compiler::SourceRef;
use datascript_diagnostics::codes::{DS3008, DS4002, DS4003, DS4004};
use datascript_diagnostics::{Diagnostic, Span};

use crate::checked::ValueOutOfRange;
use crate::json::{JsonReadError, JsonReadErrorKind};
use crate::sandbox_store::OutsideSandboxError;

/// Why a computation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Fail {
    /// The result does not fit its type.
    Overflow,
    /// Integer division or modulo by zero, or timespan division by zero.
    DivisionByZero,
    /// An argument value the function cannot use: `message` is the diagnostic message,
    /// `note` the detail (the regex error, the valid values).
    Invalid {
        message: String,
        note: Option<String>,
    },
}

impl fmt::Display for Fail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Fail::Overflow => f.write_str("overflow"),
            Fail::DivisionByZero => f.write_str("division by zero"),
            Fail::Invalid { message, .. } => f.write_str(message),
        }
    }
}

impl Error for Fail {}

impl Fail {
    pub(crate) fn invalid(message: impl Into<String>, note: impl Into<String>) -> Fail {
        Fail::Invalid {
            message: message.into(),
            note: Some(note.into()),
        }
    }
}

/// A [`Fail`] at the expression `span`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RuntimeError {
    pub span: Span,
    /// What was computed, for messages: an operator symbol in backticks or a function name.
    pub what: String,
    /// The DataScript type of the result, for overflow messages.
    pub ty: &'static str,
    pub fail: Fail,
}

impl fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} failed: {:?}", self.what, self.fail)
    }
}

impl Error for RuntimeError {}

impl RuntimeError {
    pub(crate) fn into_datafusion(self) -> DataFusionError {
        DataFusionError::External(Box::new(self))
    }

    fn diagnostic(&self) -> Diagnostic {
        match &self.fail {
            Fail::Overflow => {
                let d = Diagnostic::error(
                    DS4003,
                    format!(
                        "the result of {} does not fit in a `{}`",
                        self.what, self.ty
                    ),
                )
                .primary(self.span, "this overflowed");
                match self.ty {
                    "long" => d.note(format!(
                        "a `long` holds whole numbers from {} to {}",
                        i64::MIN,
                        i64::MAX
                    )),
                    "datetime" | "timespan" => d.note(
                        "datetimes and timespans are counted in microseconds and hold about \
                         ±292,000 years",
                    ),
                    _ => d,
                }
            }
            Fail::DivisionByZero => {
                let (op, sym) = if self.what.contains('%') {
                    ("modulo", "%")
                } else {
                    ("division", "/")
                };
                let subject = if self.ty == "timespan" {
                    "timespan"
                } else {
                    "integer"
                };
                let d = Diagnostic::error(DS4003, format!("{subject} {op} by zero"))
                    .primary(self.span, "the divisor is zero for at least one row");
                let d = if self.ty == "timespan" || sym == "%" {
                    // A timespan has no `inf`, and `%` is only defined on integers, so
                    // converting to `real` is no way out.
                    d.help("filter out the zero divisors with `where`")
                } else {
                    d.help(
                        "convert to `real` to get `inf` or `NaN` instead, or filter out the zero \
                         divisors with `where`",
                    )
                };
                d.help(format!(
                    "to keep all rows, guard the divisor with `iff(b == 0, null, a {sym} b)`"
                ))
            }
            Fail::Invalid { message, note } => {
                let d = Diagnostic::error(DS4004, message.clone())
                    .primary(self.span, format!("in this call of {}", self.what));
                match note {
                    Some(note) => d.note(note.clone()),
                    None => d,
                }
            }
        }
    }
}

/// Metadata recorded for each lowered scan so runtime source errors can point at the right span
/// and source.
#[derive(Debug, Clone)]
pub(crate) struct ScanInfo {
    pub span: Span,
    pub source: SourceRef,
    pub display: String,
    /// Concrete object-store paths (`ListingTableUrl::prefix`) belonging to this scan.
    pub urls: Vec<String>,
}

/// Where errors that carry no span are reported.
#[derive(Debug, Clone)]
pub(crate) struct ErrorContext {
    pub scans: Vec<ScanInfo>,
}

impl ErrorContext {
    /// The diagnostic for a DataFusion error.
    ///
    /// A [`RuntimeError`] points at its expression, a sandbox escape from
    /// [`crate::sandbox_store::SandboxedObjectStore`] becomes `DS3007` at the offending scan, and
    /// a `UInt64` out of range points at the scan (or `fallback` when there are several scans).
    /// Read problems become `DS3008` at the scan when the query reads one source or at `fallback`
    /// when there are several; every other error becomes `DS4002` at `fallback`.
    pub(crate) fn diagnostic(&self, fallback: Span, error: &DataFusionError) -> Diagnostic {
        if let Some(e) = find_cause::<RuntimeError>(error) {
            return e.diagnostic();
        }
        if let Some(escape) = find_cause::<OutsideSandboxError>(error) {
            let matched = escape
                .location
                .as_deref()
                .and_then(|loc| self.scans.iter().find(|s| s.urls.iter().any(|u| u == loc)))
                .or(match self.scans.as_slice() {
                    [only] => Some(only),
                    _ => None,
                });
            if let Some(scan) = matched {
                return datascript_compiler::source::outside_sandbox_diagnostic(
                    scan.span,
                    &scan.source,
                    &escape.root,
                );
            }
            return datascript_compiler::source::outside_sandbox_unknown_source_diagnostic(
                fallback,
                &escape.root,
            );
        }
        if let Some(out_of_range) = find_cause::<ValueOutOfRange>(error) {
            let span = match self.scans.as_slice() {
                [scan] => scan.span,
                _ => fallback,
            };
            return Diagnostic::error(
                DS4003,
                format!("a value in column `{}` is too large", out_of_range.column),
            )
            .primary(span, "while reading this source")
            .note(format!(
                "the file has {}, but the largest `long` is {}",
                out_of_range.value,
                i64::MAX
            ));
        }
        if let Some(problem) = read_problem(error) {
            let mut d = match self.scans.as_slice() {
                [scan] => Diagnostic::error(DS3008, format!("cannot read `{}`", scan.display))
                    .primary(scan.span, problem.label),
                // Several sources: DataFusion does not say which one failed.
                _ => Diagnostic::error(DS3008, "cannot read one of the query's sources")
                    .primary(fallback, problem.multi_label),
            }
            .note(format!("DataFusion said: {}", strip(error)));
            if let Some(help) = problem.help {
                d = d.help(help);
            }
            return d;
        }
        Diagnostic::error(DS4002, "the query failed while running")
            .primary(fallback, "this step failed")
            .note(format!("DataFusion said: {}", strip(error)))
    }
}

fn strip(error: &DataFusionError) -> String {
    error.strip_backtrace()
}

/// A problem reading a file: single-scan label, multi-scan label, and an optional help.
struct ReadProblem {
    label: &'static str,
    multi_label: &'static str,
    help: Option<&'static str>,
}

const INVALID_DATA_MULTI_LABEL: &str = "a file read by this query has data that is not valid";

/// What is wrong with the data, if `error` is a problem reading a file.
fn read_problem(error: &DataFusionError) -> Option<ReadProblem> {
    let mut found = None;
    walk(error, &mut |e| {
        if found.is_some() {
            return;
        }
        if let Some(json_err) = e.downcast_ref::<JsonReadError>() {
            found = Some(match &json_err.kind {
                JsonReadErrorKind::Syntax { .. } | JsonReadErrorKind::NonObject { .. } => {
                    ReadProblem {
                        label: "a value in this source is not valid JSON",
                        multi_label: INVALID_DATA_MULTI_LABEL,
                        help: None,
                    }
                }
                JsonReadErrorKind::TypeMismatch { .. } => ReadProblem {
                    label: "a value in this source does not match its column's type",
                    multi_label: INVALID_DATA_MULTI_LABEL,
                    help: Some(
                        "column types are inferred from the first rows of each file; \
                         `read_json(..., infer_rows = n)` reads more rows to infer them",
                    ),
                },
            });
        }
        if let Some(arrow) = e.downcast_ref::<ArrowError>() {
            found = match arrow {
                ArrowError::CsvError(_) => Some(ReadProblem {
                    label: "a row of this source is not valid CSV",
                    multi_label: INVALID_DATA_MULTI_LABEL,
                    help: None,
                }),
                ArrowError::JsonError(_) => Some(ReadProblem {
                    label: "a value in this source is not valid JSON",
                    multi_label: INVALID_DATA_MULTI_LABEL,
                    help: None,
                }),
                ArrowError::ParseError(_) => Some(ReadProblem {
                    label: "a value in this source does not match its column's type",
                    multi_label: INVALID_DATA_MULTI_LABEL,
                    help: Some(
                        "column types are inferred from the first rows of each file; \
                         `read_csv(..., infer_rows = n)` reads more rows to infer them",
                    ),
                }),
                ArrowError::ParquetError(_) => Some(ReadProblem {
                    label: "the Parquet data in this source could not be read",
                    multi_label: INVALID_DATA_MULTI_LABEL,
                    help: None,
                }),
                _ => None,
            };
        }
        if matches!(
            e.downcast_ref::<DataFusionError>(),
            Some(DataFusionError::ParquetError(_))
        ) || e
            .downcast_ref::<datafusion::parquet::errors::ParquetError>()
            .is_some()
        {
            found = Some(ReadProblem {
                label: "the Parquet data in this source could not be read",
                multi_label: INVALID_DATA_MULTI_LABEL,
                help: None,
            });
        }
        if let Some(DataFusionError::ObjectStore(_)) = e.downcast_ref::<DataFusionError>() {
            found = Some(ReadProblem {
                label: "this source could not be read",
                multi_label: "a file read by this query could not be read",
                help: None,
            });
        }
    });
    found
}

/// The first `T` in `error`'s chain. DataFusion and Arrow wrap external errors at several levels
/// (`External`, `Shared`, `ArrowError::ExternalError`, `Context`), so this walks all of them.
pub(crate) fn find_cause<T: Error + 'static>(error: &DataFusionError) -> Option<&T> {
    let mut found: Option<&T> = None;
    walk(error, &mut |e| {
        if found.is_none() {
            found = e.downcast_ref::<T>();
        }
    });
    found
}

fn walk<'a>(error: &'a (dyn Error + 'static), visit: &mut dyn FnMut(&'a (dyn Error + 'static))) {
    visit(error);
    if let Some(df) = error.downcast_ref::<DataFusionError>() {
        match df {
            DataFusionError::External(inner) => return walk(inner.as_ref(), visit),
            DataFusionError::Shared(inner) => return walk(inner.as_ref(), visit),
            DataFusionError::ArrowError(inner, _) => return walk(inner.as_ref(), visit),
            DataFusionError::Context(_, inner) => return walk(inner.as_ref(), visit),
            DataFusionError::Collection(errors) => {
                for e in errors {
                    walk(e, visit);
                }
                return;
            }
            _ => {}
        }
    }
    if let Some(ArrowError::ExternalError(inner)) = error.downcast_ref::<ArrowError>() {
        return walk(inner.as_ref(), visit);
    }
    if let Some(source) = error.source() {
        walk(source, visit);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use datascript_diagnostics::FileId;
    use datascript_diagnostics::codes::DS3007;

    fn scan(span: Span, path: &str, url: &str) -> ScanInfo {
        ScanInfo {
            span,
            source: SourceRef::Path(path.into()),
            display: path.into(),
            urls: vec![url.into()],
        }
    }

    #[test]
    fn unmatched_multi_scan_escape_uses_shared_fallback_ds3007() {
        let span = Span::new(FileId(0), 0, 10);
        let ctx = ErrorContext {
            scans: vec![
                scan(span, "a.csv", "root/a.csv"),
                scan(span, "b.csv", "root/b.csv"),
            ],
        };
        let err =
            DataFusionError::ObjectStore(Box::new(datafusion::object_store::Error::Generic {
                store: "SandboxedObjectStore",
                source: Box::new(OutsideSandboxError {
                    root: "/sandbox".into(),
                    location: Some("root/other_prefix".into()),
                }),
            }));
        let d = ctx.diagnostic(span, &err);
        assert_eq!(d.code, DS3007);
        assert_eq!(d.message, "a source is outside the allowed root directory");
        assert_eq!(d.notes, ["only files inside `/sandbox` can be read"]);
    }

    #[test]
    fn multi_scan_read_problems_report_generic_ds3008_at_fallback() {
        let s1 = Span::new(FileId(0), 5, 12);
        let s2 = Span::new(FileId(0), 20, 27);
        let fallback = Span::new(FileId(0), 0, 35);
        let ctx = ErrorContext {
            scans: vec![
                scan(s1, "a.csv", "root/a.csv"),
                scan(s2, "b.csv", "root/b.csv"),
            ],
        };

        let parse_err =
            DataFusionError::ArrowError(Box::new(ArrowError::ParseError("bad int".into())), None);
        let d = ctx.diagnostic(fallback, &parse_err);
        assert_eq!(d.code, DS3008);
        assert_eq!(d.message, "cannot read one of the query's sources");
        let primary = d.primary.as_ref().expect("primary label");
        assert_eq!(primary.span, fallback);
        assert_eq!(primary.message, INVALID_DATA_MULTI_LABEL);
        assert!(
            d.help.iter().any(|h| h.message.contains("infer_rows")),
            "{d:#?}"
        );

        let obj_err =
            DataFusionError::ObjectStore(Box::new(datafusion::object_store::Error::Generic {
                store: "LocalFileSystem",
                source: Box::new(std::io::Error::other("io failed")),
            }));
        let d = ctx.diagnostic(fallback, &obj_err);
        assert_eq!(d.code, DS3008);
        assert_eq!(d.message, "cannot read one of the query's sources");
        let primary = d.primary.as_ref().expect("primary label");
        assert_eq!(primary.span, fallback);
        assert_eq!(
            primary.message,
            "a file read by this query could not be read"
        );
    }

    #[test]
    fn value_out_of_range_uses_scan_span_for_single_and_fallback_for_multi_scan() {
        let s1 = Span::new(FileId(0), 5, 16);
        let s2 = Span::new(FileId(0), 25, 36);
        let fallback = Span::new(FileId(0), 0, 40);

        let err = DataFusionError::ArrowError(
            Box::new(ArrowError::ExternalError(Box::new(ValueOutOfRange {
                column: "big".into(),
                value: u64::MAX,
            }))),
            None,
        );

        let single = ErrorContext {
            scans: vec![scan(s1, "u.parquet", "root/u.parquet")],
        };
        let d1 = single.diagnostic(fallback, &err);
        assert_eq!(d1.code, DS4003);
        assert_eq!(d1.message, "a value in column `big` is too large");
        assert_eq!(d1.primary.as_ref().unwrap().span, s1);
        assert!(d1.notes[0].contains(&u64::MAX.to_string()));

        let multi = ErrorContext {
            scans: vec![
                scan(s1, "a.parquet", "root/a.parquet"),
                scan(s2, "b.parquet", "root/b.parquet"),
            ],
        };
        let d2 = multi.diagnostic(fallback, &err);
        assert_eq!(d2.code, DS4003);
        assert_eq!(d2.message, "a value in column `big` is too large");
        assert_eq!(d2.primary.as_ref().unwrap().span, fallback);
    }

    #[test]
    fn runtime_parquet_error_maps_to_ds3008() {
        let s1 = Span::new(FileId(0), 5, 18);
        let s2 = Span::new(FileId(0), 25, 38);
        let fallback = Span::new(FileId(0), 0, 45);
        let err = DataFusionError::ParquetError(Box::new(
            datafusion::parquet::errors::ParquetError::General("corrupt data page".into()),
        ));
        let arrow_wrapped = DataFusionError::ArrowError(
            Box::new(ArrowError::ParquetError("corrupt data page".into())),
            None,
        );
        let external_wrapped = DataFusionError::External(Box::new(
            datafusion::parquet::errors::ParquetError::General("corrupt data page".into()),
        ));

        let single = ErrorContext {
            scans: vec![scan(s1, "bad.parquet", "root/bad.parquet")],
        };
        for err in [&err, &arrow_wrapped, &external_wrapped] {
            let d1 = single.diagnostic(fallback, err);
            assert_eq!(d1.code, DS3008);
            assert_eq!(d1.message, "cannot read `bad.parquet`");
            let primary = d1.primary.as_ref().unwrap();
            assert_eq!(primary.span, s1);
            assert_eq!(
                primary.message,
                "the Parquet data in this source could not be read"
            );
            assert!(d1.notes[0].contains("corrupt data page"), "{d1:#?}");
        }

        let multi = ErrorContext {
            scans: vec![
                scan(s1, "a.parquet", "root/a.parquet"),
                scan(s2, "b.parquet", "root/b.parquet"),
            ],
        };
        for err in [&err, &arrow_wrapped, &external_wrapped] {
            let d2 = multi.diagnostic(fallback, err);
            assert_eq!(d2.code, DS3008);
            assert_eq!(d2.message, "cannot read one of the query's sources");
            assert_eq!(d2.primary.as_ref().unwrap().span, fallback);
            assert_eq!(
                d2.primary.as_ref().unwrap().message,
                INVALID_DATA_MULTI_LABEL
            );
        }
    }

    #[test]
    fn generic_execution_error_maps_to_ds4002_at_fallback() {
        let s1 = Span::new(FileId(0), 5, 12);
        let fallback = Span::new(FileId(0), 0, 30);
        let ctx = ErrorContext {
            scans: vec![scan(s1, "a.csv", "root/a.csv")],
        };
        let err = DataFusionError::Execution("unexpected operator state".into());
        let d = ctx.diagnostic(fallback, &err);
        assert_eq!(d.code, DS4002);
        assert_eq!(d.message, "the query failed while running");
        let primary = d.primary.as_ref().unwrap();
        assert_eq!(primary.span, fallback);
        assert_eq!(primary.message, "this step failed");
        assert!(d.notes[0].contains("unexpected operator state"), "{d:#?}");
    }
}
