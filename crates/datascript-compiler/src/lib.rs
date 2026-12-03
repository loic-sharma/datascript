//! Binder, type system, function catalog and logical plan IR for DataScript.
//!
//! - [`types`]: the scalar [`Type`]s and implicit conversions (LANGUAGE.md §4.2, §5).
//! - [`arrow`]: mapping between DataScript and Arrow types (LANGUAGE.md §5, §5.1).
//! - [`operators`]: operator typing (LANGUAGE.md §4.1), `DS2003` and `DS2009`.
//! - [`catalog`]: the [`FunctionCatalog`], overload resolution, `DS2002` and `DS2006`.
//! - [`capabilities`]: what a backend supports ([`Capabilities`]).
//! - [`source`]: [`SourceRef`], [`SchemaProvider`] and [`SourceError`] (D-022, D-023).
//! - [`hir`]: the typed HIR the binder produces.
//! - [`ir`]: the logical plan IR and its `explain` printout.
//! - [`lints`]: warnings for programs that run but probably not as intended (M1-14).
//! - [`check`] and [`compile`]: the entry points that parse, bind and plan a program.
//! - [`ide`]: completion, hover, signature help, `let` navigation/rename, document symbols and
//!   semantic tokens (M3-02, M3-03).
//! - [`notebook`]: `.dsnb` Markdown notebook parser, lossless serializer and position mapping
//!   (M4-13).
//! - [`stitch`]: [`StitchedProgram`] segment stitching, span mapping, and notebook `DS1085`
//!   diagnostics (M4-08).
//!
//! This crate does not depend on DataFusion, tokio or the filesystem, and builds for
//! `wasm32-unknown-unknown`.

pub mod arg_values;
pub mod arrow;
mod binder;
mod builtins;
pub mod capabilities;
pub mod catalog;
pub mod hir;
pub mod ide;
pub mod ir;
pub mod lints;
pub mod notebook;
pub mod operators;
mod plan;
mod render;
pub mod source;
pub mod stitch;
pub mod types;

pub use binder::{LetRef, StageSchema};
pub use capabilities::Capabilities;
pub use catalog::{FunctionCatalog, FunctionDef, FunctionKind};
pub use ir::Program;
pub use notebook::{Cell, CellKind};
pub use source::{
    FileType, NoSchemas, OptionValue, ReadProblem, ReaderCall, SchemaLookup, SchemaProvider,
    SourceError, SourceRef,
};
pub use stitch::{
    CellDiagnostic, CellHelp, CellLabel, CellMode, CellRunPlan, CellSuggestion, CellTextEdit,
    CellUtf16Span, LetColumn, LetSummary, LetSummaryKind, StitchError, StitchedProgram,
};
pub use types::Type;

use datascript_diagnostics::codes::DS9001;
use datascript_diagnostics::{
    Diagnostic, DiagnosticSink, Diagnostics, FileId, MAX_ERRORS_PER_FILE, SourceFile,
};

/// What [`check`] found out about a program.
#[derive(Debug, Clone, PartialEq)]
pub struct Analysis {
    /// The bound program: every name resolved, every expression typed.
    pub hir: hir::Hir,
    /// Syntax and semantic diagnostics, sorted and capped.
    pub diagnostics: Vec<Diagnostic>,
    /// The schema after each pipeline stage (and each `extend` item) whose schema is known.
    pub stage_schemas: Vec<StageSchema>,
    /// Sources the provider answered [`SchemaLookup::Pending`] for, sorted. The session fetches
    /// them and checks again (D-022).
    pub pending_sources: Vec<SourceRef>,
    /// The rules of LANGUAGE.md the engine does not follow, from [`Capabilities::deviations`],
    /// for frontends to show. They produce no diagnostic.
    pub deviations: Vec<capabilities::Deviation>,
    /// Every `let` reference resolved by the binder, in binding order (M4-11).
    pub let_refs: Vec<LetRef>,
    /// Uncapped sorted/deduplicated diagnostics, populated only when the per-file error cap
    /// (`MAX_ERRORS_PER_FILE`) truncated `diagnostics`, so notebook cell stitching can drop
    /// upstream errors before capping target-cell errors.
    pub(crate) uncapped_diagnostics: Option<Vec<Diagnostic>>,
}

impl Analysis {
    /// Builds an [`Analysis`] holding a single error diagnostic (for example, a caught panic).
    pub fn from_error(diagnostic: Diagnostic, deviations: Vec<capabilities::Deviation>) -> Self {
        Analysis {
            hir: hir::Hir::default(),
            diagnostics: vec![diagnostic],
            stage_schemas: Vec::new(),
            pending_sources: Vec::new(),
            deviations,
            let_refs: Vec::new(),
            uncapped_diagnostics: None,
        }
    }

    /// Whether any diagnostic is an error.
    pub fn has_errors(&self) -> bool {
        self.diagnostics.iter().any(Diagnostic::is_error)
    }

    /// Every sorted, deduplicated diagnostic before the per-file error cap was applied.
    pub(crate) fn uncapped_diagnostics(&self) -> &[Diagnostic] {
        self.uncapped_diagnostics
            .as_deref()
            .unwrap_or(&self.diagnostics)
    }
}

/// Parses and binds `src`, the text of file `file` (diagnostic spans point into it).
///
/// Schemas come from `schemas`. A source it answers `Pending` for is listed in
/// [`Analysis::pending_sources`] without a diagnostic, and its columns cause no errors.
///
/// Whatever `caps` says the engine cannot do (a function, a `join` kind, a file format) is
/// `DS4001` at the place it is used; `caps.deviations` are copied to
/// [`Analysis::deviations`].
pub fn check(
    src: &SourceFile,
    file: FileId,
    schemas: &dyn SchemaProvider,
    caps: &Capabilities,
) -> Analysis {
    let parse = datascript_syntax::parse(src.text(), file);
    let program = parse.program();
    let mut binder = binder::Binder::new(file, src.text(), schemas, caps, &program, &parse.errors);
    let hir = binder.bind_program(&program);
    let lints = lints::run(&hir, file, src.text());
    let mut diagnostics = Diagnostics::new();
    for d in parse
        .errors
        .into_iter()
        .chain(binder.diagnostics)
        .chain(lints)
    {
        diagnostics.emit(d);
    }
    let uncapped = diagnostics.finish_uncapped();
    let error_count = uncapped.iter().filter(|d| d.is_error()).count();
    let (diagnostics, uncapped_diagnostics) = if error_count > MAX_ERRORS_PER_FILE {
        (Diagnostics::cap_errors(uncapped.clone()), Some(uncapped))
    } else {
        (uncapped, None)
    };
    Analysis {
        hir,
        diagnostics,
        stage_schemas: binder.stage_schemas,
        pending_sources: binder.pending.into_iter().collect(),
        deviations: caps.deviations.iter().cloned().collect(),
        let_refs: binder.let_refs,
        uncapped_diagnostics,
    }
}

/// Checks `src` and, if it has no errors, plans it.
///
/// Every source must be known to `schemas`: a pending source is an internal error (`DS9001`),
/// because the session resolves sources before compiling.
pub fn compile(
    src: &SourceFile,
    file: FileId,
    schemas: &dyn SchemaProvider,
    caps: &Capabilities,
) -> Result<Program, Vec<Diagnostic>> {
    let analysis = check(src, file, schemas, caps);
    program_of(analysis, file)
}

/// The program of an analysis without errors or pending sources; otherwise its diagnostics.
pub fn program_of(analysis: Analysis, file: FileId) -> Result<Program, Vec<Diagnostic>> {
    let mut diagnostics = analysis.diagnostics;
    if let Some(source) = analysis.pending_sources.first() {
        diagnostics.push(
            Diagnostic::error(
                DS9001,
                format!("internal error: the schema of {source} was never looked up"),
            )
            .in_file(file)
            .note("this is a bug in DataScript; please report it"),
        );
    }
    if diagnostics.iter().any(Diagnostic::is_error) {
        return Err(diagnostics);
    }
    let mut queries = Vec::new();
    let mut internal = Vec::new();
    for query in analysis.hir.queries() {
        match plan::plan_query(query) {
            Ok(plan) => queries.push(plan),
            Err(d) => internal.push(d),
        }
    }
    if !internal.is_empty() {
        return Err(internal);
    }
    Ok(Program { queries })
}

#[cfg(test)]
mod binder_tests;
#[cfg(test)]
mod catalog_tests;
#[cfg(test)]
mod plan_tests;
#[cfg(test)]
mod stitch_tests;
