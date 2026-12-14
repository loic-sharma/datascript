//! Apache DataFusion backend for DataScript.
//!
//! [`DataFusionEngine`] implements [`Engine`]: it reads source schemas ([`sources`]), lowers the
//! IR to a DataFusion `LogicalPlan` ([`lower`]), and runs it. Scalar functions and checked
//! arithmetic are UDFs ([`udf`], [`udaf`]) that carry the span of their expression, so runtime
//! errors point at the expression that failed ([`errors`]).
//!
//! Features: `compression` (default) reads `.gz`, `.bz2`, `.xz` and `.zst` CSV, TSV and JSON
//! files. `wasm` is the set that builds for `wasm32-unknown-unknown`; use it with
//! `--no-default-features` (docs/spikes/datafusion-wasm.md).

#![cfg_attr(not(windows), forbid(unsafe_code))]

mod calendar;
mod checked;
mod dynamic;
mod errors;
mod json;
mod lower;
mod memory_store;
mod sandbox_store;
mod sources;
mod udaf;
mod udf;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use arrow_schema::SchemaRef;
use bytes::Bytes;
use datafusion::arrow::array::{ArrayRef, RecordBatch, RecordBatchOptions};
use datafusion::arrow::compute::cast;
use datafusion::datasource::object_store::ObjectStoreUrl;
use datafusion::execution::disk_manager::{DiskManagerBuilder, DiskManagerMode};
use datafusion::execution::runtime_env::RuntimeEnvBuilder;
use datafusion::prelude::{SessionConfig, SessionContext};
use datascript_compiler::capabilities::FunctionSupport;
use datascript_compiler::ir::{PlanNode, QueryPlan};
use datascript_compiler::{Capabilities, ReadProblem, SourceError, SourceRef};
use datascript_diagnostics::codes::DS3008;
use datascript_diagnostics::{Diagnostic, Span};
use datascript_engine::{Engine, ExecContext, ResultStream};
use futures::StreamExt;

use crate::lower::{Lowering, internal};
pub use crate::memory_store::RegisterFileError;
use crate::sources::Resolved;

/// Settings that make results deterministic in tests (D-017).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DataFusionConfig {
    pub target_partitions: usize,
    pub batch_size: usize,
}

impl Default for DataFusionConfig {
    fn default() -> Self {
        DataFusionConfig {
            target_partitions: 1,
            batch_size: 8192,
        }
    }
}

/// The key of a resolved source: relative paths depend on the base directory, and what may be
/// read on the sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SourceKey {
    base_dir: PathBuf,
    sandbox: Option<PathBuf>,
    source: SourceRef,
}

impl SourceKey {
    fn new(source: &SourceRef, ctx: &ExecContext) -> Self {
        SourceKey {
            base_dir: ctx.base_dir.clone(),
            sandbox: ctx.sandbox.clone(),
            source: source.clone(),
        }
    }
}

#[derive(Debug)]
enum Storage {
    #[cfg(not(target_arch = "wasm32"))]
    Filesystem,
    InMemory(Arc<memory_store::InMemoryFiles>),
}

#[derive(Debug, Default)]
struct ResolvedCache {
    generation: u64,
    entries: HashMap<SourceKey, Arc<Resolved>>,
}

impl ResolvedCache {
    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.clear();
    }
}

/// The DataFusion engine.
///
/// It remembers the files and per-file schemas it found for each source in `schema_of`, so the
/// scan reads exactly the files the program was checked against without inferring their schemas
/// again. Each `schema_of` call reads the source afresh and replaces what it remembered, so a
/// session that invalidates its schema cache also refreshes this one.
#[derive(Debug)]
pub struct DataFusionEngine {
    config: DataFusionConfig,
    capabilities: Capabilities,
    storage: Storage,
    /// Host tables (`--table name=path`, web UI drag-drop): name to source.
    tables: Mutex<BTreeMap<String, SourceRef>>,
    resolved: Mutex<ResolvedCache>,
}

/// What this backend supports: every join kind and format, the functions it has a mapping for
/// ([`lower::SUPPORTED`]), and no deviations (integer arithmetic is checked, D-014).
fn capabilities() -> Capabilities {
    Capabilities {
        functions: FunctionSupport::Only(lower::SUPPORTED.iter().map(|f| f.to_string()).collect()),
        ..Capabilities::full()
    }
}

impl DataFusionEngine {
    /// Creates an engine backed by the local filesystem on native targets, or an in-memory file
    /// store on `wasm32`.
    pub fn new(config: DataFusionConfig) -> Self {
        #[cfg(not(target_arch = "wasm32"))]
        {
            DataFusionEngine {
                config,
                capabilities: capabilities(),
                storage: Storage::Filesystem,
                tables: Mutex::new(BTreeMap::new()),
                resolved: Mutex::new(ResolvedCache::default()),
            }
        }
        #[cfg(target_arch = "wasm32")]
        {
            Self::new_in_memory(config)
        }
    }

    /// Creates an engine backed by an in-memory `ObjectStore` registered at `memory://`, with
    /// single-partition execution and DataFusion's disk manager disabled.
    ///
    /// Files are registered with [`register_file`](Self::register_file) and resolved against
    /// virtual POSIX paths. Available on both native targets and `wasm32`.
    pub fn new_in_memory(config: DataFusionConfig) -> Self {
        DataFusionEngine {
            config,
            capabilities: capabilities(),
            storage: Storage::InMemory(Arc::new(memory_store::InMemoryFiles::new())),
            tables: Mutex::new(BTreeMap::new()),
            resolved: Mutex::new(ResolvedCache::default()),
        }
    }

    /// Registers a host table: `from name` reads `source`, a path, glob or reader call. Its
    /// relative paths resolve against the run's base directory, like paths in the program.
    /// Registering a name again replaces it.
    ///
    /// The host checks the path's format first (`datascript_compiler::source::format_of_path`);
    /// a host table whose format cannot be told fails when it is read.
    pub fn with_table(self, name: impl Into<String>, source: SourceRef) -> Self {
        self.register_table(name, source);
        self
    }

    /// Registers or replaces a host table through a shared reference and invalidates cached
    /// resolved sources. Callers holding a [`datascript_engine::Session`] should also invalidate
    /// its schema cache.
    pub fn register_table(&self, name: impl Into<String>, source: SourceRef) {
        self.lock_tables().insert(name.into(), source);
        self.remembered().invalidate();
    }

    /// Removes a host table, returning `true` if it was registered, and invalidates cached
    /// resolved sources when removed.
    pub fn remove_table(&self, name: &str) -> bool {
        let removed = self.lock_tables().remove(name).is_some();
        if removed {
            self.remembered().invalidate();
        }
        removed
    }

    /// The registered host tables, sorted by name.
    pub fn tables(&self) -> Vec<(String, SourceRef)> {
        self.lock_tables()
            .iter()
            .map(|(name, source)| (name.clone(), source.clone()))
            .collect()
    }

    /// Registers or replaces an in-memory file at the virtual POSIX `path` and invalidates cached
    /// resolved sources. Callers holding a [`datascript_engine::Session`] should also invalidate
    /// its schema cache.
    ///
    /// Returns an error if the engine is not in in-memory mode or if `path` is empty, names a
    /// directory, contains a NUL byte, or escapes the virtual root.
    pub fn register_file(
        &self,
        path: &str,
        bytes: impl Into<Bytes>,
    ) -> Result<(), RegisterFileError> {
        match &self.storage {
            Storage::InMemory(files) => {
                files.register(path, bytes.into())?;
                self.remembered().invalidate();
                Ok(())
            }
            #[cfg(not(target_arch = "wasm32"))]
            Storage::Filesystem => Err(RegisterFileError::NotInMemory),
        }
    }

    /// Removes an in-memory file at the virtual POSIX `path`, returning `true` if a file was
    /// present, and invalidates cached resolved sources when removed.
    pub fn remove_file(&self, path: &str) -> bool {
        match &self.storage {
            Storage::InMemory(files) => {
                let removed = files.remove(path);
                if removed {
                    self.remembered().invalidate();
                }
                removed
            }
            #[cfg(not(target_arch = "wasm32"))]
            Storage::Filesystem => false,
        }
    }

    /// Sorted normalized virtual keys of every file currently registered in the in-memory store
    /// (empty in filesystem mode).
    pub fn registered_files(&self) -> Vec<String> {
        match &self.storage {
            Storage::InMemory(files) => files.list(),
            #[cfg(not(target_arch = "wasm32"))]
            Storage::Filesystem => Vec::new(),
        }
    }

    fn context(&self, ctx: &ExecContext) -> SessionContext {
        let (session, _) = self.context_with_store(ctx);
        session
    }

    fn in_memory_context(&self, files: &memory_store::InMemoryFiles) -> SessionContext {
        // Keep single-partition execution in wasm32 / in-memory mode (no background task spawns)
        // and disable spilling to a filesystem disk manager (docs/spikes/datafusion-wasm.md).
        let config = SessionConfig::new()
            .with_target_partitions(1)
            .with_batch_size(self.config.batch_size);
        let runtime = RuntimeEnvBuilder::new()
            .with_disk_manager_builder(
                DiskManagerBuilder::default().with_mode(DiskManagerMode::Disabled),
            )
            .build_arc()
            .expect("in-memory RuntimeEnv with disabled disk manager always builds");
        let session = SessionContext::new_with_config_rt(config, runtime);
        let url = ObjectStoreUrl::parse("memory://").expect("valid memory:// URL");
        session.register_object_store(url.as_ref(), files.object_store());
        session
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn context_with_store(
        &self,
        ctx: &ExecContext,
    ) -> (
        SessionContext,
        Option<Arc<sandbox_store::SandboxedObjectStore>>,
    ) {
        match &self.storage {
            Storage::InMemory(files) => (self.in_memory_context(files), None),
            Storage::Filesystem => {
                let config = SessionConfig::new()
                    .with_target_partitions(self.config.target_partitions)
                    .with_batch_size(self.config.batch_size);
                let session = SessionContext::new_with_config(config);
                let store = ctx.sandbox.as_ref().map(|root| {
                    let store = Arc::new(sandbox_store::SandboxedObjectStore::new(root));
                    session.register_object_store(
                        ObjectStoreUrl::local_filesystem().as_ref(),
                        Arc::clone(&store) as Arc<dyn datafusion::object_store::ObjectStore>,
                    );
                    store
                });
                (session, store)
            }
        }
    }

    #[cfg(target_arch = "wasm32")]
    fn context_with_store(&self, _ctx: &ExecContext) -> (SessionContext, Option<()>) {
        let Storage::InMemory(files) = &self.storage;
        (self.in_memory_context(files), None)
    }

    /// Reads `source` and remembers what was found unless a concurrent mutation invalidated the
    /// cache while resolution was in flight.
    async fn resolve(
        &self,
        session: &SessionContext,
        source: &SourceRef,
        ctx: &ExecContext,
    ) -> Result<Arc<Resolved>, SourceError> {
        let generation = self.remembered().generation;
        let tables = self.lock_tables().clone();
        let memory = match &self.storage {
            Storage::InMemory(files) => Some(files.as_ref()),
            #[cfg(not(target_arch = "wasm32"))]
            Storage::Filesystem => None,
        };
        let resolved = Arc::new(sources::resolve(session, source, &tables, memory, ctx).await?);
        let mut cache = self.remembered();
        if cache.generation == generation {
            cache
                .entries
                .insert(SourceKey::new(source, ctx), resolved.clone());
        }
        Ok(resolved)
    }

    /// What `schema_of` found for `source`, or a fresh read if it was never asked.
    async fn resolved(
        &self,
        session: &SessionContext,
        source: &SourceRef,
        ctx: &ExecContext,
    ) -> Result<Arc<Resolved>, SourceError> {
        let known = self
            .remembered()
            .entries
            .get(&SourceKey::new(source, ctx))
            .cloned();
        match known {
            Some(resolved) => Ok(resolved),
            None => self.resolve(session, source, ctx).await,
        }
    }

    fn lock_tables(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, SourceRef>> {
        self.tables.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn remembered(&self) -> std::sync::MutexGuard<'_, ResolvedCache> {
        // A panic while holding the lock leaves the cache consistent (updates are atomic).
        self.resolved.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Default for DataFusionEngine {
    fn default() -> Self {
        Self::new(DataFusionConfig::default())
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Engine for DataFusionEngine {
    fn name(&self) -> &str {
        "datafusion"
    }

    fn capabilities(&self) -> &Capabilities {
        &self.capabilities
    }

    async fn schema_of(
        &self,
        source: &SourceRef,
        ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        let resolved = self.resolve(&self.context(ctx), source, ctx).await?;
        Ok(resolved.widened.clone())
    }

    async fn execute(
        &self,
        plan: &QueryPlan,
        ctx: &ExecContext,
    ) -> Result<ResultStream, Diagnostic> {
        let (session, sandbox_store) = self.context_with_store(ctx);
        // Resolve every scan first: that reads files, lowering does not.
        let mut resolved = Vec::new();
        for scan in lower::scans(&plan.root) {
            let PlanNode::Scan { source } = &scan.node else {
                continue;
            };
            let r = self
                .resolved(&session, source, ctx)
                .await
                .map_err(|e| source_failed(scan.span, source, e))?;
            // DataFusion reads a listed file that no longer exists as no rows, which would print
            // an empty result instead of saying the file is gone. This runs before planning, so
            // a file deleted after it, before DataFusion opens it, still reads as no rows.
            for file in &r.files {
                match &self.storage {
                    Storage::InMemory(files) => {
                        let _ = &sandbox_store;
                        let key = file.path.to_string_lossy();
                        memory_store::check_virtual_key_sandbox(&key, ctx)
                            .map_err(|e| source_failed(scan.span, source, e))?;
                        if !files.contains(&key) {
                            return Err(file_gone(scan.span, &file.shown));
                        }
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    Storage::Filesystem => {
                        if let Some(root) = &ctx.sandbox {
                            // Re-verify through the same `SandboxedObjectStore` handle registered on
                            // `session` in case a file was swapped for an escaping symlink, deleted,
                            // or locked after its schema was cached (D-016).
                            if let Some(store) = &sandbox_store {
                                match store.open_path(&file.path) {
                                    Ok(_) => {}
                                    Err(sandbox_store::OpenError::OutsideSandbox) => {
                                        return Err(source_failed(
                                            scan.span,
                                            source,
                                            sources::outside_sandbox(root),
                                        ));
                                    }
                                    Err(sandbox_store::OpenError::NotFound) => {
                                        return Err(file_gone(scan.span, &file.shown));
                                    }
                                    Err(sandbox_store::OpenError::IsDirectory) => {
                                        return Err(unreadable(
                                            scan.span,
                                            &file.shown,
                                            &ReadProblem::IsDirectory,
                                        ));
                                    }
                                    Err(sandbox_store::OpenError::NotRegularFile) => {
                                        return Err(unreadable(
                                            scan.span,
                                            &file.shown,
                                            &ReadProblem::Io("not a regular file".into()),
                                        ));
                                    }
                                    Err(sandbox_store::OpenError::Io(e)) => {
                                        return Err(unreadable(
                                            scan.span,
                                            &file.shown,
                                            &sources::io_problem(&e),
                                        ));
                                    }
                                }
                            }
                        } else if let Err(e) = std::fs::metadata(&file.path) {
                            return Err(match e.kind() {
                                std::io::ErrorKind::NotFound => file_gone(scan.span, &file.shown),
                                _ => unreadable(scan.span, &file.shown, &sources::io_problem(&e)),
                            });
                        }
                    }
                }
            }
            resolved.push(r);
        }
        let mut lowering = Lowering::new(resolved, ctx.now_micros);
        let logical = lowering.plan(&plan.root)?;
        let errors = lowering.errors;
        let span = plan.root.span;
        let frame = session
            .execute_logical_plan(logical)
            .await
            .map_err(|e| errors.diagnostic(span, &e))?;
        let stream = frame
            .execute_stream()
            .await
            .map_err(|e| errors.diagnostic(span, &e))?;
        let schema = plan.output_schema.clone();
        let out = schema.clone();
        let batches = stream.map(move |batch| {
            let batch = batch.map_err(|e| errors.diagnostic(span, &e))?;
            conform(&out, &batch).map_err(|message| internal(span, &message))
        });
        Ok(ResultStream {
            schema,
            batches: Box::pin(batches),
        })
    }
}

/// The diagnostic for a source that fails when it is read again to run a query: its schema was
/// read while checking, so its files changed since. That is the user's doing, not a bug, except
/// for errors that only the checked program could have had.
fn source_failed(span: Span, source: &SourceRef, error: SourceError) -> Diagnostic {
    match error {
        SourceError::NotFound { .. } | SourceError::NoMatches => {
            file_gone(span, &lower::source_name(source))
        }
        SourceError::OutsideSandbox { root } => {
            datascript_compiler::source::outside_sandbox_diagnostic(span, source, &root)
        }
        SourceError::Unreadable { file, problem } => unreadable(span, &file, &problem),
        other => internal(
            span,
            &format!("the source changed while the query ran: {other:?}"),
        ),
    }
}

/// `DS3008` for a file that was checked but is gone when the query runs.
fn file_gone(span: Span, file: &str) -> Diagnostic {
    Diagnostic::error(DS3008, format!("cannot read `{file}`"))
        .primary(
            span,
            "this file was moved or deleted after the program was checked",
        )
        .help("restore the file, or check the program again with its sources reloaded")
}

/// `DS3008` for a file that was checked but cannot be read when the query runs.
fn unreadable(span: Span, file: &str, problem: &ReadProblem) -> Diagnostic {
    let d = Diagnostic::error(DS3008, format!("cannot read `{file}`"));
    match problem {
        ReadProblem::PermissionDenied => d
            .primary(span, "permission denied")
            .help("check that the file can be read by the user running DataScript"),
        ReadProblem::IsDirectory => d.primary(span, "a directory, not a file"),
        ReadProblem::Malformed(reason) => d
            .primary(span, "this file could not be read")
            .note(format!("the reader said: {reason}")),
        ReadProblem::Io(reason) => d
            .primary(span, "this file could not be read")
            .note(format!("the system said: {reason}")),
        _ => d.primary(span, "this file could not be read"),
    }
}

/// `batch` with the plan's output schema: the canonical types and the field metadata that
/// carries extension types (D-024). A column whose type differs is cast; a cast that fails is
/// a lowering bug.
fn conform(schema: &SchemaRef, batch: &RecordBatch) -> Result<RecordBatch, String> {
    if batch.num_columns() != schema.fields().len() {
        return Err(format!(
            "the engine returned {} columns for {} in the plan",
            batch.num_columns(),
            schema.fields().len()
        ));
    }
    let columns = batch
        .columns()
        .iter()
        .zip(schema.fields())
        .map(|(column, field)| {
            if column.data_type() == field.data_type() {
                Ok(column.clone())
            } else {
                cast(column, field.data_type()).map_err(|e| {
                    format!(
                        "column `{}` came back as {}, not {}: {e}",
                        field.name(),
                        column.data_type(),
                        field.data_type()
                    )
                })
            }
        })
        .collect::<Result<Vec<ArrayRef>, String>>()?;
    if columns.is_empty() {
        return RecordBatch::try_new_with_options(
            schema.clone(),
            columns,
            &RecordBatchOptions::new().with_row_count(Some(batch.num_rows())),
        )
        .map_err(|e| e.to_string());
    }
    RecordBatch::try_new(schema.clone(), columns).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_schema::{DataType, TimeUnit};
    use std::path::Path;

    fn fixtures() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/data")
    }

    #[test]
    fn strip_verbatim_removes_windows_prefixes() {
        let strip = |s: &str| {
            sources::strip_verbatim(Path::new(s))
                .to_string_lossy()
                .into_owned()
        };
        assert_eq!(strip(r"\\?\C:\data\orders.csv"), r"C:\data\orders.csv");
        assert_eq!(
            strip(r"\\?\UNC\server\share\orders.csv"),
            r"\\server\share\orders.csv"
        );
        assert_eq!(strip(r"C:\data\orders.csv"), r"C:\data\orders.csv");
        assert_eq!(strip("/data/orders.csv"), "/data/orders.csv");
        // Verbatim paths that are not disk or UNC paths have no plain form; leave them alone.
        assert_eq!(
            strip(r"\\?\Volume{abc}\orders.csv"),
            r"\\?\Volume{abc}\orders.csv"
        );
    }

    fn ctx() -> ExecContext {
        ExecContext {
            now_micros: 0,
            base_dir: fixtures(),
            sandbox: None,
            row_limit: None,
        }
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

    #[test]
    fn orders_csv_is_widened_to_datascript_types() {
        let engine = DataFusionEngine::default();
        let source = SourceRef::Path("orders.csv".into());
        let schema = block_on(engine.schema_of(&source, &ctx())).unwrap();
        let types: Vec<(&str, &DataType)> = schema
            .fields()
            .iter()
            .map(|f| (f.name().as_str(), f.data_type()))
            .collect();
        assert_eq!(
            types,
            [
                ("order_id", &DataType::Utf8),
                ("customer_id", &DataType::Utf8),
                ("amount", &DataType::Float64),
                (
                    "timestamp",
                    &DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into()))
                ),
            ]
        );
    }

    #[test]
    fn missing_file_lists_nearby_files() {
        let engine = DataFusionEngine::default();
        let source = SourceRef::Path("order.csv".into());
        let Err(SourceError::NotFound { nearby }) = block_on(engine.schema_of(&source, &ctx()))
        else {
            panic!("expected NotFound");
        };
        assert!(nearby.contains(&"orders.csv".to_string()), "{nearby:?}");
    }

    /// A fresh directory under the system temp directory, removed when dropped.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> TempDir {
            let dir =
                std::env::temp_dir().join(format!("datascript-df-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }

        fn write(&self, name: &str, contents: &str) -> PathBuf {
            let path = self.0.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, contents).unwrap();
            path
        }

        fn ctx(&self) -> ExecContext {
            ExecContext {
                base_dir: self.0.clone(),
                ..ctx()
            }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn schema_of(
        engine: &DataFusionEngine,
        source: SourceRef,
        ctx: &ExecContext,
    ) -> Result<SchemaRef, SourceError> {
        block_on(engine.schema_of(&source, ctx))
    }

    fn columns(schema: &SchemaRef) -> Vec<(String, DataType)> {
        schema
            .fields()
            .iter()
            .map(|f| (f.name().clone(), f.data_type().clone()))
            .collect()
    }

    #[test]
    fn a_directory_is_unreadable() {
        let dir = TempDir::new("isdir");
        std::fs::create_dir_all(dir.0.join("logs.csv")).unwrap();
        let err = schema_of(
            &DataFusionEngine::default(),
            SourceRef::Path("logs.csv".into()),
            &dir.ctx(),
        );
        assert_eq!(
            err,
            Err(SourceError::Unreadable {
                file: "logs.csv".into(),
                problem: datascript_compiler::ReadProblem::IsDirectory,
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn permission_denied_is_reported() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new("perm");
        let path = dir.write("secret.csv", "a\n1\n");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root can read anything; the check means nothing then.
        if std::fs::File::open(&path).is_ok() {
            return;
        }
        let err = schema_of(
            &DataFusionEngine::default(),
            SourceRef::Path("secret.csv".into()),
            &dir.ctx(),
        );
        assert_eq!(
            err,
            Err(SourceError::Unreadable {
                file: "secret.csv".into(),
                problem: datascript_compiler::ReadProblem::PermissionDenied,
            })
        );
    }

    #[test]
    fn sandbox_rejects_paths_outside_it() {
        let dir = TempDir::new("sandbox");
        dir.write("inside/a.csv", "a\n1\n");
        dir.write("outside.csv", "a\n1\n");
        let ctx = ExecContext {
            base_dir: dir.0.join("inside"),
            sandbox: Some(dir.0.join("inside")),
            ..ctx()
        };
        let engine = DataFusionEngine::default();
        assert!(schema_of(&engine, SourceRef::Path("a.csv".into()), &ctx).is_ok());
        for source in [
            SourceRef::Path("../outside.csv".into()),
            SourceRef::Path("../missing.csv".into()),
            SourceRef::Glob("../*.csv".into()),
        ] {
            assert!(
                matches!(
                    schema_of(&engine, source.clone(), &ctx),
                    Err(SourceError::OutsideSandbox { .. })
                ),
                "{source}"
            );
        }
    }

    #[test]
    fn null_columns_take_the_other_files_type() {
        let dir = TempDir::new("nullmerge");
        dir.write("a.csv", "id,x\n1,\n2,\n");
        dir.write("b.csv", "id,x\n3,4\n");
        dir.write("c.csv", "id,y\n5,\n");
        let engine = DataFusionEngine::default();
        let schema = schema_of(&engine, SourceRef::Glob("*.csv".into()), &dir.ctx()).unwrap();
        assert_eq!(
            columns(&schema),
            [
                ("id".into(), DataType::Int64),
                ("x".into(), DataType::Int64),
                ("y".into(), DataType::Utf8),
            ]
        );
    }

    #[test]
    fn conflicts_name_the_first_typed_file() {
        let dir = TempDir::new("conflict");
        dir.write("a.csv", "x\n\n");
        dir.write("b.csv", "x\n1\n");
        dir.write("c.csv", "x\ntrue\n");
        let err = schema_of(
            &DataFusionEngine::default(),
            SourceRef::Glob("*.csv".into()),
            &dir.ctx(),
        );
        assert_eq!(
            err,
            Err(SourceError::Conflict {
                column: "x".into(),
                first: datascript_compiler::FileType {
                    file: "b.csv".into(),
                    ty: "long".into()
                },
                second: datascript_compiler::FileType {
                    file: "c.csv".into(),
                    ty: "bool".into()
                },
            })
        );
    }

    #[test]
    fn host_tables_resolve_and_report_their_files() {
        let dir = TempDir::new("hosttables");
        dir.write("data/orders.csv", "id\n1\n");
        let engine = DataFusionEngine::default()
            .with_table("orders", SourceRef::Path("data/orders.csv".into()))
            .with_table("gone", SourceRef::Path("data/gone.csv".into()));
        let ctx = dir.ctx();
        assert!(schema_of(&engine, SourceRef::Table("orders".into()), &ctx).is_ok());
        assert_eq!(
            schema_of(&engine, SourceRef::Table("ordrs".into()), &ctx),
            Err(SourceError::NotFound {
                nearby: vec!["gone".into(), "orders".into()]
            })
        );
        assert!(matches!(
            schema_of(&engine, SourceRef::Table("gone".into()), &ctx),
            Err(SourceError::Unreadable { file, .. }) if file == "data/gone.csv"
        ));
    }

    #[test]
    fn globs_are_sorted_and_cross_directories_with_double_star() {
        let dir = TempDir::new("globs");
        dir.write("b.csv", "n\n2\n");
        dir.write("a.csv", "n\n1\n");
        dir.write("sub/deep/c.csv", "n,m\n3,x\n");
        let engine = DataFusionEngine::default();
        let ctx = dir.ctx();
        let flat = schema_of(&engine, SourceRef::Glob("*.csv".into()), &ctx).unwrap();
        assert_eq!(flat.fields().len(), 1);
        let deep = schema_of(&engine, SourceRef::Glob("**/*.csv".into()), &ctx).unwrap();
        assert_eq!(deep.fields().len(), 2);
        let key = SourceKey::new(&SourceRef::Glob("**/*.csv".into()), &ctx);
        let files: Vec<String> = engine.remembered().entries[&key]
            .files
            .iter()
            .map(|f| f.url.as_str().rsplit('/').next().unwrap().to_string())
            .collect();
        assert_eq!(files, ["a.csv", "b.csv", "c.csv"]);
    }

    #[test]
    fn globs_resolve_against_a_canonicalized_base_dir() {
        // On Windows `canonicalize` adds a verbatim `\\?\` prefix, which must not stop matches.
        let dir = TempDir::new("canonical");
        dir.write("data/a.csv", "n\n1\n");
        dir.write("cases/.keep", "");
        let ctx = ExecContext {
            base_dir: dir.0.join("cases").canonicalize().unwrap(),
            ..dir.ctx()
        };
        let engine = DataFusionEngine::default();
        let schema = schema_of(&engine, SourceRef::Glob("../data/*.csv".into()), &ctx).unwrap();
        assert_eq!(schema.fields().len(), 1);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn sandboxed_context_replaces_local_filesystem_store() {
        use datafusion::datasource::object_store::ObjectStoreUrl;

        let dir = TempDir::new("ctx-store");
        let engine = DataFusionEngine::default();
        let url = ObjectStoreUrl::local_filesystem();

        let unsandboxed = engine.context(&dir.ctx());
        let default_store = unsandboxed.runtime_env().object_store(&url).unwrap();
        assert!(
            default_store.to_string().starts_with("LocalFileSystem("),
            "got {default_store}"
        );

        let sandbox_ctx = ExecContext {
            sandbox: Some(dir.0.clone()),
            ..dir.ctx()
        };
        let sandboxed = engine.context(&sandbox_ctx);
        let sandbox_store = sandboxed.runtime_env().object_store(&url).unwrap();
        assert!(
            sandbox_store
                .to_string()
                .starts_with("SandboxedObjectStore("),
            "got {sandbox_store}"
        );
    }

    #[test]
    fn conform_casts_matching_columns_and_reports_structural_or_cast_errors() {
        use arrow_schema::{Field, Schema};
        use datafusion::arrow::array::{Array, Int32Array, Int64Array, ListArray};
        use datafusion::arrow::buffer::OffsetBuffer;

        // Happy path: compatible column cast (`Int32` -> `Int64`) preserves target field metadata.
        let src_schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int32, true)]));
        let src_batch = RecordBatch::try_new(
            src_schema,
            vec![Arc::new(Int32Array::from(vec![Some(1), None, Some(3)]))],
        )
        .unwrap();
        let target_field = Field::new("n", DataType::Int64, true)
            .with_metadata(HashMap::from([("k".to_string(), "v".to_string())]));
        let target_schema = Arc::new(Schema::new(vec![target_field]));
        let conformed = conform(&target_schema, &src_batch).unwrap();
        assert_eq!(conformed.schema(), target_schema);
        let col = conformed
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        assert_eq!(col.values(), &[1, 0, 3]);
        assert!(col.is_null(1));

        // Column count mismatch.
        let two_col_schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int64, true),
            Field::new("b", DataType::Int64, true),
        ]));
        let err = conform(&two_col_schema, &src_batch).unwrap_err();
        assert_eq!(err, "the engine returned 1 columns for 2 in the plan");

        // Unsupported cast (`List<Int32>` -> `Int64`).
        let item_field = Arc::new(Field::new_list_field(DataType::Int32, true));
        let list = ListArray::try_new(
            item_field.clone(),
            OffsetBuffer::new(vec![0i32, 1].into()),
            Arc::new(Int32Array::from(vec![1])),
            None,
        )
        .unwrap();
        let list_schema = Arc::new(Schema::new(vec![Field::new(
            "x",
            DataType::List(item_field),
            true,
        )]));
        let list_batch = RecordBatch::try_new(list_schema, vec![Arc::new(list)]).unwrap();
        let int_schema = Arc::new(Schema::new(vec![Field::new("x", DataType::Int64, true)]));
        let err = conform(&int_schema, &list_batch).unwrap_err();
        assert!(
            err.contains("column `x` came back as List(") && err.contains(", not Int64:"),
            "{err}"
        );

        // Non-nullable schema rejection (`RecordBatch::try_new` fails on a null in a non-null field).
        let non_null_schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let err = conform(&non_null_schema, &src_batch).unwrap_err();
        assert!(err.contains("non-nullable"), "{err}");

        // 0-column batch preserves its row count via `RecordBatch::try_new_with_options`.
        let empty_schema = Arc::new(Schema::empty());
        let zero_col = RecordBatch::try_new_with_options(
            empty_schema.clone(),
            vec![],
            &RecordBatchOptions::new().with_row_count(Some(3)),
        )
        .unwrap();
        let conformed_zero = conform(&empty_schema, &zero_col).unwrap();
        assert_eq!(conformed_zero.num_columns(), 0);
        assert_eq!(conformed_zero.num_rows(), 3);
    }

    #[test]
    fn resolved_cache_concurrent_invalidation_discards_stale_in_flight_resolution() {
        use datafusion::object_store::path::Path as ObjectPath;
        use datafusion::object_store::{
            CopyOptions, GetOptions, GetResult, ListResult, MultipartUpload, ObjectMeta,
            ObjectStore, PutMultipartOptions, PutOptions, PutPayload, PutResult, RenameOptions,
        };
        use futures::channel::oneshot;
        use futures::stream::BoxStream;
        use std::fmt;

        struct GateStore {
            inner: Arc<dyn ObjectStore>,
            started: Mutex<Option<oneshot::Sender<()>>>,
            release: Mutex<Option<oneshot::Receiver<()>>>,
        }

        impl fmt::Display for GateStore {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("GateStore")
            }
        }

        impl fmt::Debug for GateStore {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("GateStore")
            }
        }

        #[async_trait::async_trait]
        impl ObjectStore for GateStore {
            async fn put_opts(
                &self,
                location: &ObjectPath,
                payload: PutPayload,
                opts: PutOptions,
            ) -> datafusion::object_store::Result<PutResult> {
                self.inner.put_opts(location, payload, opts).await
            }

            async fn put_multipart_opts(
                &self,
                location: &ObjectPath,
                opts: PutMultipartOptions,
            ) -> datafusion::object_store::Result<Box<dyn MultipartUpload>> {
                self.inner.put_multipart_opts(location, opts).await
            }

            async fn get_opts(
                &self,
                location: &ObjectPath,
                options: GetOptions,
            ) -> datafusion::object_store::Result<GetResult> {
                if let Some(tx) = self.started.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let rx = self.release.lock().unwrap().take();
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                self.inner.get_opts(location, options).await
            }

            fn delete_stream(
                &self,
                locations: BoxStream<'static, datafusion::object_store::Result<ObjectPath>>,
            ) -> BoxStream<'static, datafusion::object_store::Result<ObjectPath>> {
                self.inner.delete_stream(locations)
            }

            fn list(
                &self,
                prefix: Option<&ObjectPath>,
            ) -> BoxStream<'static, datafusion::object_store::Result<ObjectMeta>> {
                self.inner.list(prefix)
            }

            async fn list_with_delimiter(
                &self,
                prefix: Option<&ObjectPath>,
            ) -> datafusion::object_store::Result<ListResult> {
                self.inner.list_with_delimiter(prefix).await
            }

            async fn copy_opts(
                &self,
                from: &ObjectPath,
                to: &ObjectPath,
                options: CopyOptions,
            ) -> datafusion::object_store::Result<()> {
                self.inner.copy_opts(from, to, options).await
            }

            async fn rename_opts(
                &self,
                from: &ObjectPath,
                to: &ObjectPath,
                options: RenameOptions,
            ) -> datafusion::object_store::Result<()> {
                self.inner.rename_opts(from, to, options).await
            }
        }

        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        engine.register_file("a.csv", "n\n1\n").unwrap();
        let vctx = ExecContext {
            now_micros: 0,
            base_dir: PathBuf::new(),
            sandbox: None,
            row_limit: None,
        };
        let Storage::InMemory(files) = &engine.storage else {
            unreachable!();
        };
        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let gate = Arc::new(GateStore {
            inner: files.object_store(),
            started: Mutex::new(Some(started_tx)),
            release: Mutex::new(Some(release_rx)),
        });

        let session = engine.context(&vctx);
        let url = ObjectStoreUrl::parse("memory://").unwrap();
        session.register_object_store(url.as_ref(), gate);

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let source = SourceRef::Path("a.csv".into());
            let mut resolve_fut = Box::pin(engine.resolve(&session, &source, &vctx));
            let mut started_rx = started_rx;

            // Poll `resolve_fut` alongside `started_rx`: once `GateStore::get_opts` runs,
            // `resolve` has captured `generation` and is suspended mid-flight.
            match futures::future::select(&mut started_rx, &mut resolve_fut).await {
                futures::future::Either::Left((res, _)) => {
                    res.expect("gate signaled start");
                }
                futures::future::Either::Right(_) => {
                    panic!("resolve completed before gate released");
                }
            }

            // Mutate the file while `resolve_fut` is suspended, bumping `ResolvedCache::generation`.
            engine.register_file("a.csv", "n,extra\n1,hi\n").unwrap();
            let _ = release_tx.send(());

            // The in-flight resolution returns its result, but must NOT populate the cache because
            // `generation` changed while it was in flight.
            let _ = resolve_fut.await.unwrap();
            assert!(
                engine.remembered().entries.is_empty(),
                "stale in-flight resolution must not be cached after concurrent invalidation"
            );

            // A subsequent `schema_of` reads and caches the updated 2-column schema.
            let fresh = engine.schema_of(&source, &vctx).await.unwrap();
            assert_eq!(fresh.fields().len(), 2);
            assert_eq!(fresh.field(1).name(), "extra");
        });
    }

    #[test]
    fn sources_merged_arrow_matches_or_conflicts_and_host_table_errors() {
        use arrow_schema::extension::EXTENSION_TYPE_NAME_KEY;
        use arrow_schema::{Field, Schema};
        use datafusion::arrow::array::{BinaryArray, FixedSizeBinaryArray, Int64Array};
        use parquet::arrow::ArrowWriter;

        let write_parquet = |path: &Path, schema: SchemaRef, cols: Vec<ArrayRef>| {
            let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
            let file = std::fs::File::create(path).unwrap();
            let mut writer = ArrowWriter::try_new(file, schema, None).unwrap();
            writer.write(&batch).unwrap();
            writer.close().unwrap();
        };

        // 1. Matching unsupported Arrow types (`Binary`, plus matching extension metadata) merge cleanly.
        let dir_match = TempDir::new("merged-arrow-ok");
        let uuid_meta = || {
            HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                "arrow.uuid".to_string(),
            )])
        };
        let make_schema = || {
            Arc::new(Schema::new(vec![
                Field::new("raw", DataType::Binary, true),
                Field::new("uid", DataType::FixedSizeBinary(16), true).with_metadata(uuid_meta()),
            ]))
        };
        let s = make_schema();
        let fixed_a =
            FixedSizeBinaryArray::try_from_iter([[1u8; 16].as_slice()].into_iter()).unwrap();
        let fixed_b =
            FixedSizeBinaryArray::try_from_iter([[2u8; 16].as_slice()].into_iter()).unwrap();
        write_parquet(
            &dir_match.0.join("a.parquet"),
            s.clone(),
            vec![
                Arc::new(BinaryArray::from(vec![Some(b"aa".as_slice())])),
                Arc::new(fixed_a),
            ],
        );
        write_parquet(
            &dir_match.0.join("b.parquet"),
            s,
            vec![
                Arc::new(BinaryArray::from(vec![Some(b"bb".as_slice())])),
                Arc::new(fixed_b),
            ],
        );
        let engine = DataFusionEngine::default();
        let merged = schema_of(
            &engine,
            SourceRef::Glob("*.parquet".into()),
            &dir_match.ctx(),
        )
        .unwrap();
        assert_eq!(merged.field(0).data_type(), &DataType::Binary);
        assert_eq!(merged.field(0).extension_type_name(), None);
        assert_eq!(merged.field(1).data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(merged.field(1).extension_type_name(), Some("arrow.uuid"));

        // 2. Conflicting unsupported Arrow types (`Binary` vs `Int64`) report `SourceError::Conflict`.
        let dir_conflict_dt = TempDir::new("merged-arrow-conflict-dt");
        write_parquet(
            &dir_conflict_dt.0.join("a.parquet"),
            Arc::new(Schema::new(vec![Field::new("x", DataType::Binary, true)])),
            vec![Arc::new(BinaryArray::from(vec![Some(b"aa".as_slice())]))],
        );
        write_parquet(
            &dir_conflict_dt.0.join("b.parquet"),
            Arc::new(Schema::new(vec![Field::new("x", DataType::Int64, true)])),
            vec![Arc::new(Int64Array::from(vec![1]))],
        );
        let err = schema_of(
            &engine,
            SourceRef::Glob("*.parquet".into()),
            &dir_conflict_dt.ctx(),
        );
        assert_eq!(
            err,
            Err(SourceError::Conflict {
                column: "x".into(),
                first: datascript_compiler::FileType {
                    file: "a.parquet".into(),
                    ty: "Binary".into(),
                },
                second: datascript_compiler::FileType {
                    file: "b.parquet".into(),
                    ty: "long".into(),
                },
            })
        );

        // 3. Same Arrow `DataType` with differing extension metadata also reports `Conflict`.
        let dir_conflict_ext = TempDir::new("merged-arrow-conflict-ext");
        let f_a = FixedSizeBinaryArray::try_from_iter([[1u8; 16].as_slice()].into_iter()).unwrap();
        let f_b = FixedSizeBinaryArray::try_from_iter([[2u8; 16].as_slice()].into_iter()).unwrap();
        write_parquet(
            &dir_conflict_ext.0.join("a.parquet"),
            Arc::new(Schema::new(vec![
                Field::new("x", DataType::FixedSizeBinary(16), true).with_metadata(uuid_meta()),
            ])),
            vec![Arc::new(f_a)],
        );
        write_parquet(
            &dir_conflict_ext.0.join("b.parquet"),
            Arc::new(Schema::new(vec![Field::new(
                "x",
                DataType::FixedSizeBinary(16),
                true,
            )])),
            vec![Arc::new(f_b)],
        );
        let err = schema_of(
            &engine,
            SourceRef::Glob("*.parquet".into()),
            &dir_conflict_ext.ctx(),
        );
        assert_eq!(
            err,
            Err(SourceError::Conflict {
                column: "x".into(),
                first: datascript_compiler::FileType {
                    file: "a.parquet".into(),
                    ty: "FixedSizeBinary(16) (extension type `arrow.uuid`)".into(),
                },
                second: datascript_compiler::FileType {
                    file: "b.parquet".into(),
                    ty: "FixedSizeBinary(16)".into(),
                },
            })
        );

        // 4. Chained host table (`SourceRef::Table` -> `SourceRef::Table`) and unknown-format host
        //    table both return descriptive `SourceError::Unreadable`.
        let dir_host = TempDir::new("host-table-edges");
        dir_host.write("notes.txt", "hello\n");
        let host_engine = DataFusionEngine::default()
            .with_table("alias", SourceRef::Table("orders".into()))
            .with_table("unknown_ext", SourceRef::Path("notes.txt".into()));
        assert_eq!(
            schema_of(
                &host_engine,
                SourceRef::Table("alias".into()),
                &dir_host.ctx()
            ),
            Err(SourceError::Unreadable {
                file: "orders".into(),
                problem: ReadProblem::Io("a host table cannot name another table".into()),
            })
        );
        assert_eq!(
            schema_of(
                &host_engine,
                SourceRef::Table("unknown_ext".into()),
                &dir_host.ctx()
            ),
            Err(SourceError::Unreadable {
                file: "notes.txt".into(),
                problem: ReadProblem::Io("the format cannot be told from the file name".into()),
            })
        );
    }
}
