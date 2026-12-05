//! DataFusion-backed `wasm-bindgen` engine module for DataScript (`M5-01`).
//!
//! Exposes a minimal handle ([`WasmEngine`]) for registering in-memory files and running queries
//! to Arrow IPC Stream bytes + v1 JSON diagnostics. The full `@datascript/wasm` JS/TS API, Web
//! Worker lifecycle, notebooks, and IDE endpoints are built on top of this in `M5-02`.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::{Arc, Once};

use arrow_ipc::writer::StreamWriter;
use datascript_datafusion::{DataFusionConfig, DataFusionEngine};
use datascript_diagnostics::{
    SourceMap, current_panic_context, enter_panic_context, panic_diagnostic, panic_payload_message,
    render_json,
};
use datascript_engine::{ExecContext, FixedClock, QueryResult, Session};
use js_sys::{Function, Uint8Array};
use wasm_bindgen::prelude::*;

static PANIC_HOOK_ONCE: Once = Once::new();

thread_local! {
    static PANIC_HANDLER: RefCell<Option<Function>> = const { RefCell::new(None) };
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(msg: &str);
}

#[cfg(not(target_arch = "wasm32"))]
fn console_error(_msg: &str) {}

/// Installs the `DS9001` panic hook once, chaining any previous hook (such as `wasm-bindgen-test`).
fn install_panic_hook() {
    PANIC_HOOK_ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let message = panic_payload_message(info.payload());
            dispatch_panic_diagnostic(message);
            prev(info);
        }));
    });
}

fn dispatch_panic_diagnostic(message: Option<&str>) {
    let what = current_panic_context();
    let diag = panic_diagnostic(None, what.as_deref(), message);
    let json = render_json(&[diag], &SourceMap::new());
    // Clone the JS callback handle and release the `RefCell` borrow before invoking JS, so a
    // handler that calls `set_panic_handler(...)` cannot trigger a re-entrant `BorrowMutError`.
    let handler = PANIC_HANDLER
        .try_with(|slot| slot.try_borrow().ok().and_then(|s| s.clone()))
        .ok()
        .flatten();
    if let Some(cb) = handler {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = cb.call1(&JsValue::NULL, &JsValue::from_str(&json));
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = cb;
        }
    } else {
        console_error(&json);
    }
}

/// Registers (or clears, with `None` / `null` / `undefined`) the synchronous JS callback invoked
/// with v1 `DS9001` JSON diagnostics before the Wasm instance aborts on a panic.
#[wasm_bindgen]
pub fn set_panic_handler(callback: Option<Function>) {
    install_panic_hook();
    PANIC_HANDLER.with(|slot| {
        *slot.borrow_mut() = callback;
    });
}

/// Test helper that runs the panic hook's `DS9001` formatting and JS callback dispatch without
/// aborting the Wasm test runner.
#[doc(hidden)]
pub fn simulate_panic_for_test(what: Option<&str>, message: Option<&str>) {
    install_panic_hook();
    let _guard = what.map(|w| enter_panic_context(w.to_owned()));
    dispatch_panic_diagnostic(message);
}

/// One query result returned by [`WasmEngine::run`].
#[derive(Debug, Clone)]
#[wasm_bindgen]
pub struct WasmQueryResult {
    ipc: Vec<u8>,
    render: Option<String>,
    truncated: bool,
}

#[wasm_bindgen]
impl WasmQueryResult {
    /// Complete Arrow IPC Stream bytes (Schema + RecordBatches + EOS marker).
    #[wasm_bindgen(getter)]
    pub fn ipc(&self) -> Uint8Array {
        Uint8Array::from(self.ipc.as_slice())
    }

    /// Optional camelCase `RenderSpec` JSON (ARCHITECTURE.md § Render layer, D-047).
    #[wasm_bindgen(getter)]
    pub fn render(&self) -> Option<String> {
        self.render.clone()
    }

    /// Whether rows were left out because of a row limit.
    #[wasm_bindgen(getter)]
    pub fn truncated(&self) -> bool {
        self.truncated
    }
}

impl WasmQueryResult {
    /// Raw Arrow IPC Stream bytes for Rust-side inspection in tests.
    pub fn ipc_bytes(&self) -> &[u8] {
        &self.ipc
    }
}

/// Combined diagnostics and per-query results returned by [`WasmEngine::run`].
#[derive(Debug, Clone)]
#[wasm_bindgen]
pub struct WasmRunOutput {
    diagnostics: String,
    results: Vec<WasmQueryResult>,
}

#[wasm_bindgen]
impl WasmRunOutput {
    /// v1 JSON diagnostics report (`datascript_diagnostics::JsonReport`).
    #[wasm_bindgen(getter)]
    pub fn diagnostics(&self) -> String {
        self.diagnostics.clone()
    }

    /// One [`WasmQueryResult`] per query statement in source order.
    #[wasm_bindgen(getter)]
    pub fn results(&self) -> Vec<WasmQueryResult> {
        self.results.clone()
    }
}

impl WasmRunOutput {
    /// Borrowed query results for Rust-side inspection in tests.
    pub fn query_results(&self) -> &[WasmQueryResult] {
        &self.results
    }
}

/// In-memory DataFusion-backed DataScript engine handle for JavaScript / WebAssembly.
#[derive(Debug)]
#[wasm_bindgen]
pub struct WasmEngine {
    engine: Arc<DataFusionEngine>,
    session: Session,
}

impl Default for WasmEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WasmEngine {
    /// Creates a new in-memory DataScript engine.
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmEngine {
        install_panic_hook();
        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        let session = Session::new(engine.clone(), Arc::new(FixedClock(0)));
        WasmEngine { engine, session }
    }

    /// Registers or replaces an in-memory file at the virtual POSIX `path` and invalidates cached
    /// schemas. Returns a JS `Error` if `path` is invalid.
    pub fn register_file(&self, path: &str, bytes: &[u8]) -> Result<(), JsValue> {
        self.engine
            .register_file(path, bytes.to_vec())
            .map_err(|e| js_error(&e.to_string()))?;
        self.session.invalidate_schemas();
        Ok(())
    }

    /// Removes the in-memory file at `path`, returning `true` if a file was present, and
    /// invalidates cached schemas when removed.
    pub fn remove_file(&self, path: &str) -> bool {
        let removed = self.engine.remove_file(path);
        if removed {
            self.session.invalidate_schemas();
        }
        removed
    }

    /// Sorted normalized virtual paths of every currently registered file.
    pub fn list_files(&self) -> Vec<String> {
        self.engine.registered_files()
    }

    /// Checks, plans, and runs every query in `text`, returning v1 JSON diagnostics and per-query
    /// Arrow IPC Stream bytes.
    ///
    /// `now_micros` is microseconds since the Unix epoch as a JS `number` (matching
    /// `WEB_UI_WIRE.md`). `base_dir`, when given, is the virtual directory relative paths resolve
    /// against.
    pub async fn run(
        &self,
        text: &str,
        now_micros: f64,
        base_dir: Option<String>,
    ) -> Result<WasmRunOutput, JsValue> {
        install_panic_hook();
        // `i64::MIN as f64` is exact (-2^63); `9_223_372_036_854_775_808.0` is exact 2^63, the
        // first f64 above `i64::MAX`.
        if !now_micros.is_finite()
            || now_micros < i64::MIN as f64
            || now_micros >= 9_223_372_036_854_775_808.0
        {
            return Err(js_error(
                "now_micros must be a finite 64-bit integer timestamp",
            ));
        }
        let now = now_micros.trunc() as i64;
        let ctx = ExecContext {
            now_micros: now,
            base_dir: PathBuf::from(base_dir.unwrap_or_default()),
            sandbox: None,
            row_limit: None,
        };
        let mut sources = SourceMap::new();
        let file = sources.add("query.ds", text);
        let src = sources.get(file).expect("source file just added");
        let output = self.session.run(src, file, &ctx).await;
        let diagnostics = render_json(&output.diagnostics, &sources);
        let mut results = Vec::with_capacity(output.results.len());
        for query_result in output.results {
            results.push(encode_query_result(query_result).map_err(|e| js_error(&e))?);
        }
        Ok(WasmRunOutput {
            diagnostics,
            results,
        })
    }
}

impl WasmEngine {
    /// Access to the underlying in-memory engine (for Rust tests and `M5-02`).
    pub fn inner_engine(&self) -> &Arc<DataFusionEngine> {
        &self.engine
    }

    /// Access to the underlying [`Session`] (for Rust tests and `M5-02`).
    pub fn session(&self) -> &Session {
        &self.session
    }
}

fn encode_query_result(result: QueryResult) -> Result<WasmQueryResult, String> {
    let mut ipc = Vec::new();
    {
        let mut writer = StreamWriter::try_new(&mut ipc, &result.schema)
            .map_err(|e| format!("failed to create Arrow IPC stream writer: {e}"))?;
        for batch in &result.batches {
            writer
                .write(batch)
                .map_err(|e| format!("failed to write Arrow IPC batch: {e}"))?;
        }
        writer
            .finish()
            .map_err(|e| format!("failed to finish Arrow IPC stream: {e}"))?;
    }
    let render = result
        .render
        .as_ref()
        .map(|spec| serde_json::to_string(spec).expect("RenderSpec always serializes"));
    Ok(WasmQueryResult {
        ipc,
        render,
        truncated: result.truncated,
    })
}

#[cfg(target_arch = "wasm32")]
fn js_error(message: &str) -> JsValue {
    js_sys::Error::new(message).into()
}

#[cfg(not(target_arch = "wasm32"))]
fn js_error(message: &str) -> JsValue {
    // `js_sys::Error::new` panics on non-wasm32 targets; returning a string JsValue is unreachable
    // outside wasm anyway, and keeps native builds warning-free.
    JsValue::from_str(message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_engine_register_list_remove_natively() {
        let engine = WasmEngine::new();
        engine.register_file("b.csv", b"n\n2\n").unwrap();
        engine.register_file("a.csv", b"n\n1\n").unwrap();
        assert_eq!(engine.list_files(), vec!["a.csv", "b.csv"]);
        assert!(engine.remove_file("a.csv"));
        assert!(!engine.remove_file("a.csv"));
        assert_eq!(engine.list_files(), vec!["b.csv"]);
    }

    #[test]
    fn panic_hook_chains_and_runs_without_double_panic() {
        install_panic_hook();
        let caught = std::panic::catch_unwind(|| {
            let _guard = enter_panic_context("running the program");
            panic!("synthetic engine panic");
        });
        assert!(caught.is_err());
    }
}
