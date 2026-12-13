//! Reading sources: from a [`SourceRef`] to the files it names, each file's own schema, and the
//! merged, widened schema the compiler sees (LANGUAGE.md §3.1, §5.1, D-012, D-023).
//!
//! A source resolves to a [`Resolved`]: its files, sorted by path, with the schema DataFusion
//! infers for each one. Files are merged **by name**, never by position, so CSV files whose
//! headers list the same columns in another order read correctly. A column missing from a file is
//! null there; one whose types differ is widened by `Type::common` (LANGUAGE.md §4.2), or the
//! source fails with [`SourceError::Conflict`].
//!
//! The scan (in `lib.rs`) reads each file with its own schema and casts every column to the
//! merged type, so it never depends on DataFusion applying one table schema to every file.

use std::collections::BTreeMap;
#[cfg(not(target_arch = "wasm32"))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;

use arrow_schema::{DataType, Field, Schema, SchemaRef};
use datafusion::datasource::file_format::FileFormat;
use datafusion::datasource::file_format::csv::CsvFormat;
use datafusion::datasource::file_format::file_compression_type::FileCompressionType;
use datafusion::datasource::file_format::parquet::ParquetFormat;
use datafusion::datasource::listing::{ListingOptions, ListingTableUrl};
use datafusion::error::DataFusionError;
use datafusion::prelude::SessionContext;
use datascript_compiler::arrow::{from_arrow_source, to_arrow};
use datascript_compiler::capabilities::SourceFormat;
use datascript_compiler::source::{COMPRESSION_SUFFIXES, format_of_path};
use datascript_compiler::{FileType, OptionValue, ReadProblem, SourceError, SourceRef, Type};
use datascript_engine::ExecContext;
use futures::{StreamExt, TryStreamExt};

use crate::json::{DataScriptJsonFormat, JsonLayout, JsonReadError, SampledSchema, sample_object};
use crate::memory_store::{self, InMemoryFiles};
use crate::sandbox_store::OutsideSandboxError;

/// How many files of a glob have their schemas read at once.
const INFER_CONCURRENCY: usize = 16;

/// The default of `infer_rows` for `read_csv` and `read_json` (LANGUAGE.md §3.1).
const DEFAULT_INFER_ROWS: usize = 1000;

/// A source with its files and schemas.
#[derive(Debug)]
pub(crate) struct Resolved {
    pub reader: Reader,
    /// The matching files, sorted by path. Never empty.
    pub files: Vec<SourceFile>,
    /// The merged schema, widened to DataScript types (what `schema_of` returns). Columns with
    /// no DataScript type keep their Arrow type.
    pub widened: SchemaRef,
}

impl Resolved {
    /// Whether every file has the same schema, so one DataFusion table can read them all.
    pub fn uniform(&self) -> bool {
        self.files.windows(2).all(|w| w[0].raw == w[1].raw)
    }

    /// The schema of the one DataFusion table that reads every file of this source, or `None`
    /// when each file needs its own table.
    ///
    /// Files with the same schema are read with it. Parquet files whose schemas differ are read
    /// with the merged schema (D-094): DataFusion maps each file's columns to it by name, fills
    /// a column a file lacks with nulls, and casts the rest. CSV cannot be: DataFusion applies a
    /// table schema to CSV files by position. Neither can Parquet columns that the scan converts
    /// itself: `UInt64`, whose check names the column (`DS4003`), and nested columns, which
    /// become `dynamic`.
    pub fn one_table_schema(&self) -> Option<SchemaRef> {
        if self.uniform() {
            return Some(self.files[0].raw.clone());
        }
        let adaptable = |field: &arrow_schema::FieldRef| {
            !matches!(
                field.data_type(),
                DataType::UInt64
                    | DataType::Struct(_)
                    | DataType::List(_)
                    | DataType::LargeList(_)
                    | DataType::FixedSizeList(_, _)
                    | DataType::ListView(_)
                    | DataType::LargeListView(_)
                    | DataType::Map(_, _)
            )
        };
        let parquet = matches!(self.reader, Reader::Parquet);
        if !parquet
            || !self
                .files
                .iter()
                .all(|f| f.raw.fields().iter().all(adaptable))
        {
            return None;
        }
        // Nullable, since a file may lack the column.
        let fields: Vec<Field> = self
            .widened
            .fields()
            .iter()
            .map(|f| f.as_ref().clone().with_nullable(true))
            .collect();
        Some(Arc::new(Schema::new_with_metadata(
            fields,
            self.widened.metadata().clone(),
        )))
    }
}

/// One file of a source.
#[derive(Debug)]
pub(crate) struct SourceFile {
    pub url: ListingTableUrl,
    /// The file on disk, and its name as the user wrote it (for messages).
    pub path: PathBuf,
    pub shown: String,
    /// The schema DataFusion infers for this file alone.
    pub raw: SchemaRef,
}

/// How to read the files of a source: the format and its options.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Reader {
    Csv(CsvReader),
    Json(JsonReader),
    Parquet,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct JsonReader {
    layout: JsonLayout,
    infer_rows: usize,
    compression: FileCompressionType,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CsvReader {
    delimiter: u8,
    header: bool,
    quote: u8,
    escape: Option<u8>,
    /// Read by the scan: DataFusion 55 applies `null_regex` when it infers the schema but not
    /// when it reads rows, so the scan reads text and turns this value into null itself.
    pub null_value: Option<String>,
    infer_rows: usize,
    compression: FileCompressionType,
}

impl Reader {
    /// The text that means null, if `read_csv`'s `null_value` gave one.
    pub fn null_value(&self) -> Option<&str> {
        match self {
            Reader::Csv(csv) => csv.null_value.as_deref(),
            _ => None,
        }
    }

    /// The DataFusion listing options for files read this way.
    pub fn listing_options(&self) -> ListingOptions {
        let format: Arc<dyn FileFormat> = match self {
            Reader::Csv(csv) => Arc::new(
                CsvFormat::default()
                    .with_has_header(csv.header)
                    .with_delimiter(csv.delimiter)
                    .with_quote(csv.quote)
                    .with_escape(csv.escape)
                    .with_null_regex(csv.null_value.as_deref().map(exact_regex))
                    .with_schema_infer_max_rec(csv.infer_rows)
                    .with_newlines_in_values(true)
                    .with_file_compression_type(csv.compression),
            ),
            Reader::Json(json) => Arc::new(DataScriptJsonFormat::new(
                json.layout,
                json.infer_rows,
                json.compression,
            )),
            // Without view types, columns keep the types the file has (`Binary`, not
            // `BinaryView`), which is what DS2008 shows the user. Keep Arrow schema metadata so
            // canonical extension types (`arrow.json`, `arrow.uuid`) survive Parquet round-trips.
            Reader::Parquet => Arc::new(
                ParquetFormat::default()
                    .with_force_view_types(false)
                    .with_skip_metadata(false),
            ),
        };
        // Each table lists exactly the files resolved here, so no extension filter is needed
        // (and a filter would have to know about compression suffixes).
        ListingOptions::new(format).with_file_extension("")
    }
}

/// A regex that matches exactly `text`, for `null_value`.
fn exact_regex(text: &str) -> String {
    format!("^{}$", regex::escape(text))
}

/// What a `SourceRef` names once host tables are looked up.
struct Request<'a> {
    /// The path or glob as written.
    path: &'a str,
    glob: bool,
    format: SourceFormat,
    options: &'a [(String, OptionValue)],
}

/// Resolves `source` and reads the schema of every file it names.
///
/// `tables` are the host's tables. A host table's own failures are reported as the file's, since
/// [`SourceError::NotFound`] for a table means there is no table of that name.
pub(crate) async fn resolve(
    session: &SessionContext,
    source: &SourceRef,
    tables: &BTreeMap<String, SourceRef>,
    memory: Option<&InMemoryFiles>,
    ctx: &ExecContext,
) -> Result<Resolved, SourceError> {
    let (source, host_table) = match source {
        SourceRef::Table(name) => match tables.get(name) {
            Some(inner) => (inner, true),
            None => {
                return Err(SourceError::NotFound {
                    nearby: tables.keys().cloned().collect(),
                });
            }
        },
        other => (other, false),
    };
    let request = match source {
        SourceRef::Path(path) | SourceRef::Glob(path) => {
            let glob = matches!(source, SourceRef::Glob(_));
            // Enforce the sandbox before rejecting an unknown extension so paths such as
            // `'/etc/passwd'` fail with DS3007 instead of DS3002 (D-016).
            if memory.is_some() {
                if glob {
                    memory_store::check_virtual_glob_sandbox(path, ctx)?;
                } else {
                    memory_store::check_virtual_sandbox(path, ctx)?;
                }
            } else {
                #[cfg(not(target_arch = "wasm32"))]
                if glob {
                    check_glob_sandbox(path, ctx)?;
                } else {
                    check_sandbox(&resolve_path(path, &ctx.base_dir), ctx)?;
                }
            }
            Request {
                path,
                glob,
                format: format_of_path(path).ok_or_else(|| unknown_format(path))?,
                options: &[],
            }
        }
        SourceRef::Reader(call) => Request {
            path: &call.path,
            glob: datascript_compiler::source::is_glob(&call.path),
            format: call.format(),
            options: &call.options,
        },
        // Hosts register files, not other tables.
        SourceRef::Table(name) => {
            return Err(SourceError::Unreadable {
                file: name.clone(),
                problem: ReadProblem::Io("a host table cannot name another table".into()),
            });
        }
    };
    let result = read(session, &request, memory, ctx).await;
    match result {
        Err(SourceError::NotFound { .. }) if host_table => Err(SourceError::Unreadable {
            file: request.path.to_string(),
            problem: ReadProblem::Io("the file registered for this table does not exist".into()),
        }),
        other => other,
    }
}

/// The error for a host table whose path has no known extension. The binder reports `DS3002`
/// for paths in the program, so this only happens for a host that registers such a table.
fn unknown_format(path: &str) -> SourceError {
    SourceError::Unreadable {
        file: path.to_string(),
        problem: ReadProblem::Io("the format cannot be told from the file name".into()),
    }
}

async fn read(
    session: &SessionContext,
    request: &Request<'_>,
    memory: Option<&InMemoryFiles>,
    ctx: &ExecContext,
) -> Result<Resolved, SourceError> {
    let paths = match memory {
        Some(files) => {
            if request.glob {
                memory_store::glob_files_in_memory(request.path, files, ctx)?
            } else {
                vec![memory_store::single_file_in_memory(
                    request.path,
                    files,
                    ctx,
                )?]
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        None => {
            if request.glob {
                glob_files(request.path, ctx)?
            } else {
                vec![single_file(request.path, ctx)?]
            }
        }
        #[cfg(target_arch = "wasm32")]
        None => unreachable!("wasm32 always uses in-memory storage"),
    };
    let compression = compression(request)?;
    let infer_rows = match option(request, "infer_rows") {
        Some(OptionValue::Long(n)) => usize::try_from(*n).unwrap_or(usize::MAX),
        _ => DEFAULT_INFER_ROWS,
    };
    let csv = |delimiter: u8| -> Result<Reader, SourceError> {
        let char_option = |name: &str| match option(request, name) {
            Some(OptionValue::String(s)) => s.bytes().next(),
            _ => None,
        };
        Ok(Reader::Csv(CsvReader {
            delimiter: char_option("delimiter").unwrap_or(delimiter),
            header: !matches!(option(request, "header"), Some(OptionValue::Bool(false))),
            quote: char_option("quote").unwrap_or(b'"'),
            escape: char_option("escape"),
            null_value: match option(request, "null_value") {
                Some(OptionValue::String(s)) => Some(s.clone()),
                _ => None,
            },
            infer_rows,
            compression,
        }))
    };
    let reader = match request.format {
        SourceFormat::Csv => csv(b',')?,
        SourceFormat::Tsv => csv(b'\t')?,
        SourceFormat::Parquet => Reader::Parquet,
        SourceFormat::Ndjson => Reader::Json(JsonReader {
            layout: JsonLayout::Ndjson,
            infer_rows,
            compression,
        }),
        SourceFormat::Json => {
            let layout = match option(request, "format") {
                Some(OptionValue::String(f)) if f == "array" => JsonLayout::Array,
                Some(OptionValue::String(f)) if f == "ndjson" => JsonLayout::Ndjson,
                _ => JsonLayout::Auto,
            };
            Reader::Json(JsonReader {
                layout,
                infer_rows,
                compression,
            })
        }
    };

    let state = session.state();
    let url_for = |path: &PathBuf, shown: &str| -> Result<ListingTableUrl, SourceError> {
        match memory {
            Some(_) => memory_store::memory_url_for_key(&path.to_string_lossy(), shown),
            #[cfg(not(target_arch = "wasm32"))]
            None => file_url(path, shown),
            #[cfg(target_arch = "wasm32")]
            None => unreachable!("wasm32 always uses in-memory storage"),
        }
    };
    // JSON sources infer one joined schema over every file's sample, skip `merge`, and never
    // report `DS3005`. Every file shares that schema, so `Resolved::uniform` is always true and
    // one `ListingTable` reads the whole glob without post-read casts.
    if let Reader::Json(ref json) = reader {
        let mut parsed = Vec::with_capacity(paths.len());
        let mut combined = SampledSchema::default();
        for (path, shown) in paths {
            let url = url_for(&path, &shown)?;
            let store = state
                .runtime_env()
                .object_store(&url)
                .map_err(|e| infer_error(&shown, &e))?;
            let sample = sample_object(
                &store,
                url.prefix(),
                &shown,
                json.layout,
                json.compression,
                json.infer_rows,
            )
            .await
            .map_err(|e| infer_error(&shown, &e))?;
            combined.merge(sample);
            parsed.push((url, path, shown));
        }
        let schema = combined.into_schema();
        let files = parsed
            .into_iter()
            .map(|(url, path, shown)| SourceFile {
                url,
                path,
                shown,
                raw: schema.clone(),
            })
            .collect();
        return Ok(Resolved {
            reader,
            files,
            widened: schema,
        });
    }

    // Several files at once (D-094); `buffered` keeps path order, so the first file that fails
    // in that order is the one reported.
    let options = &reader.listing_options();
    let (state, url_for) = (&state, &url_for);
    let files: Vec<SourceFile> = futures::stream::iter(paths)
        .map(|(path, shown)| async move {
            let url = url_for(&path, &shown)?;
            let raw = options
                .infer_schema(state, &url)
                .await
                .map_err(|e| infer_error(&shown, &e))?;
            Ok::<_, SourceError>(SourceFile {
                url,
                path,
                shown,
                raw,
            })
        })
        .buffered(INFER_CONCURRENCY)
        .try_collect()
        .await?;
    let widened = merge(&files)?;
    Ok(Resolved {
        reader,
        files,
        widened,
    })
}

fn option<'a>(request: &'a Request<'_>, name: &str) -> Option<&'a OptionValue> {
    request
        .options
        .iter()
        .find(|(n, _)| n == name)
        .map(|(_, v)| v)
}

/// The compression from the `compression` option, else from the path's suffix.
fn compression(request: &Request<'_>) -> Result<FileCompressionType, SourceError> {
    let name = match option(request, "compression") {
        Some(OptionValue::String(name)) => name.as_str(),
        _ => {
            let lower = request.path.to_ascii_lowercase();
            match COMPRESSION_SUFFIXES.iter().find(|s| lower.ends_with(*s)) {
                Some(&".gz") => "gzip",
                Some(&".bz2") => "bzip2",
                Some(&".xz") => "xz",
                Some(&".zst") => "zstd",
                _ => return Ok(FileCompressionType::UNCOMPRESSED),
            }
        }
    };
    let compression = match name {
        "gzip" => FileCompressionType::GZIP,
        "bzip2" => FileCompressionType::BZIP2,
        "xz" => FileCompressionType::XZ,
        _ => FileCompressionType::ZSTD,
    };
    if cfg!(feature = "compression") {
        Ok(compression)
    } else {
        Err(SourceError::Unreadable {
            file: request.path.to_string(),
            problem: ReadProblem::Io("this build cannot read compressed files".into()),
        })
    }
}

/// Maps a DataFusion error during schema inference, preserving sandbox escapes as
/// [`SourceError::OutsideSandbox`] (`DS3007`).
fn infer_error(shown: &str, error: &DataFusionError) -> SourceError {
    if let Some(escape) = crate::errors::find_cause::<OutsideSandboxError>(error) {
        return SourceError::OutsideSandbox {
            root: escape.root.clone(),
        };
    }
    SourceError::Unreadable {
        file: shown.to_string(),
        problem: read_problem(error),
    }
}

/// Classifies an error from schema inference.
fn read_problem(error: &DataFusionError) -> ReadProblem {
    if let Some(json_err) = crate::errors::find_cause::<JsonReadError>(error) {
        return ReadProblem::Malformed(json_err.to_string());
    }
    if let DataFusionError::IoError(io) = error.find_root() {
        return io_problem(io);
    }
    ReadProblem::Malformed(error.strip_backtrace())
}

pub(crate) fn io_problem(error: &std::io::Error) -> ReadProblem {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => ReadProblem::PermissionDenied,
        std::io::ErrorKind::IsADirectory => ReadProblem::IsDirectory,
        _ => ReadProblem::Io(error.to_string()),
    }
}

/// Builds a concrete `file://` [`ListingTableUrl`] with no glob pattern so literal `[`, `?`, `*`,
/// or `%` characters in a resolved filesystem path are never interpreted as a glob.
#[cfg(not(target_arch = "wasm32"))]
fn file_url(path: &Path, shown: &str) -> Result<ListingTableUrl, SourceError> {
    use std::fmt::Write as _;
    let obj_path = datafusion::object_store::path::Path::from_filesystem_path(strip_verbatim(path))
        .map_err(|e| SourceError::Unreadable {
            file: shown.to_string(),
            problem: ReadProblem::Io(e.to_string()),
        })?;
    let mut uri = String::from("file:///");
    for &b in obj_path.as_ref().as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/' | b':') {
            uri.push(char::from(b));
        } else {
            let _ = write!(uri, "%{b:02X}");
        }
    }
    ListingTableUrl::parse(&uri).map_err(|e| SourceError::Unreadable {
        file: shown.to_string(),
        problem: ReadProblem::Io(e.strip_backtrace()),
    })
}

/// A merged column's type so far.
#[derive(Debug, Clone, PartialEq)]
enum Merged {
    /// Only nulls so far (for example an all-empty CSV column). It takes the type of the other
    /// files, and is `string` if none has one.
    Null,
    Typed(Type),
    /// No DataScript type: merges only with the same Arrow type and extension metadata.
    Arrow(DataType, Option<String>),
}

impl Merged {
    fn of(field: &Field) -> Merged {
        if field.data_type() == &DataType::Null {
            return Merged::Null;
        }
        match from_arrow_source(field) {
            Ok(ty) => Merged::Typed(ty),
            Err(_) => Merged::Arrow(
                field.data_type().clone(),
                field.extension_type_name().map(str::to_string),
            ),
        }
    }

    fn name(&self) -> String {
        match self {
            Merged::Null => "null".to_string(),
            Merged::Typed(ty) => ty.to_string(),
            Merged::Arrow(dt, Some(ext)) => format!("{dt} (extension type `{ext}`)"),
            Merged::Arrow(dt, None) => dt.to_string(),
        }
    }

    fn merge(&self, other: &Merged) -> Option<Merged> {
        match (self, other) {
            (Merged::Null, x) | (x, Merged::Null) => Some(x.clone()),
            (Merged::Typed(a), Merged::Typed(b)) => a.common(*b).map(Merged::Typed),
            (Merged::Arrow(a, ea), Merged::Arrow(b, eb)) if a == b && ea == eb => {
                Some(self.clone())
            }
            _ => None,
        }
    }

    fn field(&self, name: &str) -> Field {
        match self {
            Merged::Null => to_arrow(name, Type::String),
            Merged::Typed(ty) => to_arrow(name, *ty),
            Merged::Arrow(dt, Some(ext)) => Field::new(name, dt.clone(), true).with_metadata(
                [(
                    arrow_schema::extension::EXTENSION_TYPE_NAME_KEY.to_string(),
                    ext.clone(),
                )]
                .into_iter()
                .collect(),
            ),
            Merged::Arrow(dt, None) => Field::new(name, dt.clone(), true),
        }
    }
}

/// Merges the files' schemas by name: columns in order of first appearance, each widened to its
/// DataScript type and to a common type across files.
fn merge(files: &[SourceFile]) -> Result<SchemaRef, SourceError> {
    struct Column {
        name: String,
        ty: Merged,
        /// The first file whose type for the column is not null.
        first: FileType,
    }
    let mut columns: Vec<Column> = Vec::new();
    for file in files {
        for field in file.raw.fields() {
            let ty = Merged::of(field);
            let this = FileType {
                file: file.shown.clone(),
                ty: ty.name(),
            };
            let Some(column) = columns.iter_mut().find(|c| &c.name == field.name()) else {
                columns.push(Column {
                    name: field.name().clone(),
                    ty,
                    first: this,
                });
                continue;
            };
            let merged = column.ty.merge(&ty).ok_or_else(|| SourceError::Conflict {
                column: field.name().clone(),
                first: column.first.clone(),
                second: this.clone(),
            })?;
            if column.ty == Merged::Null {
                column.first = this;
            }
            column.ty = merged;
        }
    }
    Ok(Arc::new(Schema::new(
        columns
            .iter()
            .map(|c| c.ty.field(&c.name))
            .collect::<Vec<_>>(),
    )))
}

// --- Paths ---

pub(crate) const GLOB_OPTIONS: glob::MatchOptions = glob::MatchOptions {
    case_sensitive: true,
    require_literal_separator: true,
    require_literal_leading_dot: false,
};

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use fs_paths::*;

#[cfg(not(target_arch = "wasm32"))]
mod fs_paths {
    use std::collections::{HashSet, VecDeque};
    use std::ffi::{OsStr, OsString};
    use std::path::{Component, Path, PathBuf};

    use datascript_compiler::{ReadProblem, SourceError};
    use datascript_engine::ExecContext;

    use super::{GLOB_OPTIONS, io_problem};

    /// The file at `path`, resolved against the base directory, with the name to show for it.
    pub(super) fn single_file(
        path: &str,
        ctx: &ExecContext,
    ) -> Result<(PathBuf, String), SourceError> {
        let resolved = resolve_path(path, &ctx.base_dir);
        check_sandbox(&resolved, ctx)?;
        let shown = path.to_string();
        if let Some(root) = &ctx.sandbox {
            return match crate::sandbox_store::open_in_sandbox(root, &resolved) {
                Ok(_) => Ok((resolved, shown)),
                Err(crate::sandbox_store::OpenError::OutsideSandbox) => Err(outside_sandbox(root)),
                Err(crate::sandbox_store::OpenError::IsDirectory) => Err(SourceError::Unreadable {
                    file: shown,
                    problem: ReadProblem::IsDirectory,
                }),
                Err(crate::sandbox_store::OpenError::NotRegularFile) => {
                    Err(SourceError::Unreadable {
                        file: shown,
                        problem: ReadProblem::Io("not a regular file".into()),
                    })
                }
                Err(crate::sandbox_store::OpenError::NotFound) => Err(SourceError::NotFound {
                    nearby: crate::sandbox_store::list_nearby_files_in_sandbox(root, &resolved),
                }),
                Err(crate::sandbox_store::OpenError::Io(e)) => Err(SourceError::Unreadable {
                    file: shown,
                    problem: io_problem(&e),
                }),
            };
        }
        match std::fs::metadata(&resolved) {
            Ok(meta) if meta.is_dir() => Err(SourceError::Unreadable {
                file: shown,
                problem: ReadProblem::IsDirectory,
            }),
            Ok(_) => {
                // Opening the file finds permission problems before DataFusion's less clear errors.
                std::fs::File::open(&resolved).map_err(|e| SourceError::Unreadable {
                    file: shown.clone(),
                    problem: io_problem(&e),
                })?;
                Ok((resolved, shown))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(SourceError::NotFound {
                nearby: nearby_files(&resolved),
            }),
            Err(e) => Err(SourceError::Unreadable {
                file: shown,
                problem: io_problem(&e),
            }),
        }
    }

    /// The files matching `pattern`, sorted by path, with the names to show for them: as the
    /// pattern spells them (relative to the base directory when the pattern is relative), with `/`
    /// as the separator.
    pub(super) fn glob_files(
        pattern: &str,
        ctx: &ExecContext,
    ) -> Result<Vec<(PathBuf, String)>, SourceError> {
        check_glob_sandbox(pattern, ctx)?;
        // Check the pattern as written, so the position the error names is in the user's text.
        if let Err(e) = glob::Pattern::new(pattern) {
            return Err(SourceError::BadPattern {
                reason: e.msg.to_string(),
                position: e.pos,
            });
        }
        if let Some(root) = &ctx.sandbox {
            return glob_files_sandboxed(pattern, ctx, root);
        }
        let pattern_path = Path::new(pattern);
        let has_root = pattern_path.has_root();
        let relative = !has_root;
        // A verbatim prefix (`\\?\C:\`, from `canonicalize` on Windows) would be escaped to `\\[?]\`,
        // which `glob` no longer reads as a prefix, so nothing would match.
        let base_dir = strip_verbatim(&ctx.base_dir);
        let full = if relative {
            let base = glob::Pattern::escape(&base_dir.to_string_lossy());
            format!("{base}/{pattern}")
        } else if !pattern_path.is_absolute() {
            // Windows root-relative pattern such as `/outside/*.csv`: prepend `base_dir`'s drive.
            match base_dir.components().next() {
                Some(Component::Prefix(p)) => {
                    let prefix = glob::Pattern::escape(&p.as_os_str().to_string_lossy());
                    format!("{prefix}{pattern}")
                }
                _ => pattern.to_string(),
            }
        } else {
            pattern.to_string()
        };
        let matches =
            glob::glob_with(&full, GLOB_OPTIONS).map_err(|e| SourceError::BadPattern {
                reason: e.msg.to_string(),
                position: e.pos,
            })?;
        let mut files = Vec::new();
        for entry in matches {
            // A directory that cannot be listed is skipped, as a shell would.
            let Ok(path) = entry else { continue };
            if !path.is_file() {
                continue;
            }
            let shown = match path.strip_prefix(&base_dir) {
                Ok(rest) if relative => rest.to_string_lossy().into_owned(),
                _ => path.to_string_lossy().into_owned(),
            };
            files.push((path, shown.replace('\\', "/")));
        }
        if files.is_empty() {
            return Err(SourceError::NoMatches);
        }
        files.sort_by(|a, b| a.1.cmp(&b.1));
        Ok(files)
    }

    /// Walks a glob pattern while enforcing `root` before descending into any directory or symlink, so
    /// wildcards before an escaping directory symlink (`*/nope*.csv`, `**/*.nope`) fail with `DS3007`
    /// without ever listing directories outside `root`.
    fn glob_files_sandboxed(
        pattern: &str,
        ctx: &ExecContext,
        root: &Path,
    ) -> Result<Vec<(PathBuf, String)>, SourceError> {
        let (prefix, rest) = split_glob_pattern(pattern);
        let relative = !Path::new(pattern).has_root();
        let base_dir = strip_verbatim(&ctx.base_dir);
        let start = if prefix.as_os_str().is_empty() {
            base_dir.clone()
        } else if prefix.is_absolute() {
            strip_verbatim(&prefix)
        } else {
            base_dir.join(&prefix)
        };
        let root_real = resolve_real(root).map_err(|()| outside_sandbox(root))?;

        let mut segments = Vec::with_capacity(rest.len());
        for component in rest {
            match component {
                Component::CurDir => segments.push(GlobSegment::CurDir),
                Component::ParentDir => segments.push(GlobSegment::ParentDir),
                Component::Normal(s) if s == "**" => segments.push(GlobSegment::Recursive),
                Component::Normal(s) if is_glob_component(s) => {
                    let s_str = s.to_string_lossy();
                    let compiled =
                        glob::Pattern::new(&s_str).map_err(|e| SourceError::BadPattern {
                            reason: e.msg.to_string(),
                            position: e.pos,
                        })?;
                    segments.push(GlobSegment::Pattern {
                        pattern: compiled,
                        leading_dot: s_str.starts_with('.'),
                    });
                }
                Component::Normal(s) => segments.push(GlobSegment::Literal(s.to_os_string())),
                Component::Prefix(_) | Component::RootDir => {}
            }
        }

        let mut walker = SandboxedGlob {
            root,
            root_real: &root_real,
            base_dir: &base_dir,
            relative,
            segments,
            visited: HashSet::new(),
            seen_files: HashSet::new(),
            files: Vec::new(),
        };
        walker.walk(&start, 0)?;
        if walker.files.is_empty() {
            return Err(SourceError::NoMatches);
        }
        walker.files.sort_by(|a, b| a.1.cmp(&b.1));
        Ok(walker.files)
    }

    enum GlobSegment {
        CurDir,
        ParentDir,
        Recursive,
        Literal(OsString),
        Pattern {
            pattern: glob::Pattern,
            leading_dot: bool,
        },
    }

    struct SandboxedGlob<'a> {
        root: &'a Path,
        root_real: &'a Path,
        base_dir: &'a Path,
        relative: bool,
        segments: Vec<GlobSegment>,
        /// Memoized `(canonical_dir, segment_index)` states already explored, preventing both symlink
        /// cycles and polynomial blowup on repeated `**` segments (e.g. `**/**/**/**/*.csv`).
        visited: HashSet<(PathBuf, usize)>,
        seen_files: HashSet<PathBuf>,
        files: Vec<(PathBuf, String)>,
    }

    impl SandboxedGlob<'_> {
        fn check_path(&self, path: &Path) -> Result<PathBuf, SourceError> {
            let real = resolve_real(path).map_err(|()| outside_sandbox(self.root))?;
            if real.starts_with(self.root_real) {
                Ok(real)
            } else {
                Err(outside_sandbox(self.root))
            }
        }

        fn record_file(&mut self, path: &Path, canon: PathBuf) {
            if self.seen_files.insert(canon) {
                let shown = match path.strip_prefix(self.base_dir) {
                    Ok(rest) if self.relative => rest.to_string_lossy().into_owned(),
                    _ => path.to_string_lossy().into_owned(),
                };
                self.files
                    .push((path.to_path_buf(), shown.replace('\\', "/")));
            }
        }

        fn walk(&mut self, dir: &Path, idx: usize) -> Result<(), SourceError> {
            let dir_canon = self.check_path(dir)?;
            if idx == self.segments.len() {
                if dir.is_file() {
                    self.record_file(dir, dir_canon);
                }
                return Ok(());
            }
            if !self.visited.insert((dir_canon, idx)) {
                return Ok(());
            }
            let is_last = idx + 1 == self.segments.len();
            match &self.segments[idx] {
                GlobSegment::CurDir => self.walk(dir, idx + 1),
                GlobSegment::ParentDir => {
                    let next = dir.join("..");
                    self.check_path(&next)?;
                    self.walk(&next, idx + 1)
                }
                GlobSegment::Literal(name) => {
                    let next = dir.join(name);
                    if std::fs::symlink_metadata(&next).is_ok() {
                        self.check_path(&next)?;
                        self.walk(&next, idx + 1)?;
                    }
                    Ok(())
                }
                GlobSegment::Pattern {
                    pattern,
                    leading_dot,
                } => {
                    let pattern = pattern.clone();
                    let leading_dot = *leading_dot;
                    if leading_dot {
                        if pattern.matches_with("..", GLOB_OPTIONS) {
                            let next = dir.join("..");
                            self.check_path(&next)?;
                            self.walk(&next, idx + 1)?;
                        }
                        if pattern.matches_with(".", GLOB_OPTIONS) {
                            self.walk(dir, idx + 1)?;
                        }
                    }
                    for name in sorted_dir_entries(dir) {
                        if !pattern.matches_with(&name.to_string_lossy(), GLOB_OPTIONS) {
                            continue;
                        }
                        let next = dir.join(&name);
                        let is_symlink =
                            std::fs::symlink_metadata(&next).is_ok_and(|m| is_link(&next, &m));
                        if is_last {
                            let is_file = next.is_file();
                            if is_file || is_symlink {
                                let canon = self.check_path(&next)?;
                                if is_file {
                                    self.record_file(&next, canon);
                                }
                            }
                        } else {
                            let is_dir = next.is_dir();
                            if is_dir || is_symlink {
                                self.check_path(&next)?;
                            }
                            if is_dir {
                                self.walk(&next, idx + 1)?;
                            }
                        }
                    }
                    Ok(())
                }
                GlobSegment::Recursive => {
                    // Match zero directory levels.
                    self.walk(dir, idx + 1)?;
                    for name in sorted_dir_entries(dir) {
                        let next = dir.join(&name);
                        let is_dir = next.is_dir();
                        if is_dir {
                            self.check_path(&next)?;
                            self.walk(&next, idx)?;
                        } else {
                            let is_symlink =
                                std::fs::symlink_metadata(&next).is_ok_and(|m| is_link(&next, &m));
                            let is_file = is_last && next.is_file();
                            if is_file || is_symlink {
                                let canon = self.check_path(&next)?;
                                if is_file {
                                    self.record_file(&next, canon);
                                }
                            }
                        }
                    }
                    Ok(())
                }
            }
        }
    }

    fn sorted_dir_entries(dir: &Path) -> Vec<OsString> {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut names: Vec<OsString> = entries
            .filter_map(Result::ok)
            .map(|e| e.file_name())
            .collect();
        names.sort();
        names
    }

    pub(crate) fn resolve_path(path: &str, base_dir: &Path) -> PathBuf {
        let path = Path::new(path);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            base_dir.join(path)
        }
    }

    /// Returns `true` when `path` is a symlink or (on Windows) a directory junction / mount point,
    /// without treating non-link reparse points such as OneDrive placeholders as links.
    fn is_link(path: &Path, meta: &std::fs::Metadata) -> bool {
        crate::sandbox_store::is_symlink_or_junction(path, meta)
    }

    /// Maximum number of symbolic links followed while resolving a path (exceeds POSIX 40 and
    /// Windows's 63-hop reparse limit).
    pub(crate) const MAX_SYMLINK_HOPS: usize = 64;

    /// `OutsideSandbox` if `ctx` has a sandbox and `path` is not inside it (D-016). Paths are
    /// compared after resolving symbolic links (including intermediate and dangling ones) and `..`.
    pub(crate) fn check_sandbox(path: &Path, ctx: &ExecContext) -> Result<(), SourceError> {
        let Some(root) = &ctx.sandbox else {
            return Ok(());
        };
        let Ok(root_real) = resolve_real(root) else {
            return Err(outside_sandbox(root));
        };
        let Ok(path_real) = resolve_real(path) else {
            return Err(outside_sandbox(root));
        };
        if path_real.starts_with(&root_real) {
            Ok(())
        } else {
            Err(outside_sandbox(root))
        }
    }

    /// Splits a glob pattern at the first component containing a wildcard (`*`, `?`, `[`).
    fn split_glob_pattern(pattern: &str) -> (PathBuf, Vec<Component<'_>>) {
        let mut prefix = PathBuf::new();
        let mut rest = Vec::new();
        let mut in_wildcard = false;
        for component in Path::new(pattern).components() {
            if !in_wildcard && matches!(component, Component::Normal(s) if is_glob_component(s)) {
                in_wildcard = true;
            }
            if in_wildcard {
                rest.push(component);
            } else {
                prefix.push(component);
            }
        }
        (prefix, rest)
    }

    /// Rejects a glob pattern whose non-wildcard prefix resolves outside the sandbox, or whose `..`
    /// (or leading-dot wildcard that can match `..`, such as `.?` or `.*`) after a wildcard could
    /// traverse above the sandbox root (D-016).
    ///
    /// Checked before any directory traversal so an escaping glob that matches nothing still fails
    /// with `DS3007` instead of `DS3004` and never lists directories outside the root.
    pub(super) fn check_glob_sandbox(pattern: &str, ctx: &ExecContext) -> Result<(), SourceError> {
        let Some(root) = &ctx.sandbox else {
            return Ok(());
        };
        let (prefix, rest) = split_glob_pattern(pattern);
        let resolved_prefix = if prefix.as_os_str().is_empty() {
            ctx.base_dir.clone()
        } else if prefix.is_absolute() {
            prefix
        } else {
            ctx.base_dir.join(&prefix)
        };
        let Ok(root_real) = resolve_real(root) else {
            return Err(outside_sandbox(root));
        };
        let Ok(prefix_real) = resolve_real(&resolved_prefix) else {
            return Err(outside_sandbox(root));
        };
        let Ok(rel) = prefix_real.strip_prefix(&root_real) else {
            return Err(outside_sandbox(root));
        };
        // Track minimum possible depth below the sandbox root across wildcards (`**` can match zero
        // segments, and a leading-dot pattern like `.?` or `.*` can match `.` or `..`).
        let mut min_depth = rel.components().count();
        for component in rest {
            match component {
                Component::CurDir => {}
                Component::Normal(s) if s == "**" => {}
                Component::Normal(s) => {
                    let s_str = s.to_string_lossy();
                    if s_str.starts_with('.')
                        && let Ok(pat) = glob::Pattern::new(&s_str)
                    {
                        if pat.matches_with("..", GLOB_OPTIONS) {
                            if min_depth == 0 {
                                return Err(outside_sandbox(root));
                            }
                            min_depth -= 1;
                        } else if !pat.matches_with(".", GLOB_OPTIONS) {
                            min_depth += 1;
                        }
                    } else {
                        min_depth += 1;
                    }
                }
                Component::ParentDir => {
                    if min_depth == 0 {
                        return Err(outside_sandbox(root));
                    }
                    min_depth -= 1;
                }
                Component::Prefix(_) | Component::RootDir => {}
            }
        }
        Ok(())
    }

    fn is_glob_component(s: &OsStr) -> bool {
        s.to_string_lossy().contains(['*', '?', '['])
    }

    pub(crate) fn outside_sandbox_root_display(root: &Path) -> String {
        let shown = if root.is_absolute() {
            strip_verbatim(root)
        } else {
            resolve_real(root).unwrap_or_else(|()| strip_verbatim(root))
        };
        shown.display().to_string()
    }

    pub(crate) fn outside_sandbox(root: &Path) -> SourceError {
        SourceError::OutsideSandbox {
            root: outside_sandbox_root_display(root),
        }
    }

    /// One owned path component for left-to-right symlink expansion.
    enum Step {
        Prefix(OsString),
        RootDir,
        ParentDir,
        Normal(OsString),
    }

    fn push_components_front(queue: &mut VecDeque<Step>, path: &Path) {
        let steps: Vec<Step> = path
            .components()
            .filter_map(|c| match c {
                Component::Prefix(p) => Some(Step::Prefix(p.as_os_str().to_os_string())),
                Component::RootDir => Some(Step::RootDir),
                Component::CurDir => None,
                Component::ParentDir => Some(Step::ParentDir),
                Component::Normal(s) => Some(Step::Normal(s.to_os_string())),
            })
            .collect();
        for step in steps.into_iter().rev() {
            queue.push_front(step);
        }
    }

    /// Resolves `path` as far as the filesystem allows:
    ///
    /// 1. Makes relative paths absolute against the current directory.
    /// 2. When the target exists, `std::fs::canonicalize` resolves every symlink, `..`, and platform
    ///    casing in one call.
    /// 3. Otherwise (missing file, missing ancestor, or dangling symlink), walks components
    ///    left-to-right following symlinks (including dangling ones via `read_link`) before applying
    ///    `..`, then canonicalizes the deepest existing ancestor and appends the remaining tail.
    ///
    /// Returns `Err(())` if symlink/junction expansion hits [`MAX_SYMLINK_HOPS`] with further path
    /// components still pending (so `..` can never pop an unfollowed link) or if reading the target
    /// of a verified symlink/junction fails.
    pub(crate) fn resolve_real(path: &Path) -> Result<PathBuf, ()> {
        let abs = if path.is_absolute() {
            path.to_path_buf()
        } else if let Ok(cwd) = std::env::current_dir() {
            cwd.join(path)
        } else {
            path.to_path_buf()
        };

        if let Ok(canon) = std::fs::canonicalize(&abs) {
            return Ok(strip_verbatim(&canon));
        }

        let mut current = PathBuf::new();
        let mut pending = VecDeque::new();
        push_components_front(&mut pending, &abs);
        let mut hops = 0usize;

        while let Some(step) = pending.pop_front() {
            match step {
                Step::Prefix(p) => {
                    // On Windows, a drive-relative path (`D:../outside.csv`) has a `Prefix` without a
                    // following `RootDir`. Resolve the drive's current directory before processing any
                    // subsequent `..` so `ParentDir` pops real components instead of being a no-op.
                    if !matches!(pending.front(), Some(Step::RootDir))
                        && let Ok(canon) = std::fs::canonicalize(Path::new(&p))
                    {
                        current.push(strip_verbatim(&canon));
                    } else {
                        current.push(p);
                    }
                }
                Step::RootDir => current.push(Component::RootDir.as_os_str()),
                Step::ParentDir => {
                    current.pop();
                }
                Step::Normal(name) => {
                    current.push(&name);
                    if let Ok(meta) = std::fs::symlink_metadata(&current)
                        && is_link(&current, &meta)
                    {
                        if hops >= MAX_SYMLINK_HOPS {
                            if pending.iter().any(|s| matches!(s, Step::ParentDir)) {
                                return Err(());
                            }
                            continue;
                        }
                        let Ok(raw_target) = std::fs::read_link(&current) else {
                            return Err(());
                        };
                        let target = strip_verbatim(&raw_target);
                        hops += 1;
                        if target.is_absolute() {
                            current.clear();
                        } else if target.has_root() {
                            // Windows root-relative target (`\foo`): keep only the drive/UNC prefix.
                            let prefix = current.components().next().and_then(|c| match c {
                                Component::Prefix(p) => Some(p.as_os_str().to_os_string()),
                                _ => None,
                            });
                            current.clear();
                            if let Some(p) = prefix {
                                current.push(p);
                            }
                        } else {
                            current.pop();
                        }
                        push_components_front(&mut pending, &target);
                    }
                }
            }
        }

        Ok(canonicalize_deepest_ancestor(&current))
    }

    /// Canonicalizes the deepest existing ancestor of `path` and appends the non-existent tail, so
    /// platform aliases (such as macOS `/var` -> `/private/var`) and filesystem casing match
    /// `canonicalize(root)`.
    fn canonicalize_deepest_ancestor(path: &Path) -> PathBuf {
        for ancestor in path.ancestors() {
            if ancestor.as_os_str().is_empty() {
                break;
            }
            if let Ok(canon) = std::fs::canonicalize(ancestor) {
                let mut out = strip_verbatim(&canon);
                if let Ok(tail) = path.strip_prefix(ancestor) {
                    out.push(tail);
                }
                return out;
            }
        }
        strip_verbatim(path)
    }

    /// `path` without a Windows verbatim prefix: `\\?\C:\x` becomes `C:\x` and
    /// `\\?\UNC\server\share\x` becomes `\\server\share\x`.
    ///
    /// `canonicalize` returns verbatim paths on Windows, and `ListingTableUrl` (through the `url`
    /// crate) cannot turn one into a `file://` URL that maps back to an absolute path. Other paths,
    /// and every path on other platforms, come back unchanged.
    pub(crate) fn strip_verbatim(path: &Path) -> PathBuf {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{rest}"))
        } else if let Some(rest) = s.strip_prefix(r"\\?\")
            && rest.as_bytes().get(1) == Some(&b':')
        {
            PathBuf::from(rest)
        } else {
            path.to_path_buf()
        }
    }

    /// File names in the directory of `path`, sorted, for a did-you-mean.
    fn nearby_files(path: &Path) -> Vec<String> {
        let Some(dir) = path.parent() else {
            return Vec::new();
        };
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut names: Vec<String> = entries
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        names.sort();
        names
    }
} // mod fs_paths
