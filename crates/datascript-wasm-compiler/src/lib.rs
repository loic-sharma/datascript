//! Small `wasm-bindgen` compiler module for DataScript (`M5-01`).
//!
//! Depends only on `datascript-diagnostics`, `datascript-syntax`, and `datascript-compiler` so
//! syntax checking and diagnostics load immediately before the larger DataFusion engine module.

use std::cell::RefCell;
use std::sync::Once;

use datascript_compiler::{Capabilities, NoSchemas};
use datascript_diagnostics::{
    SourceMap, current_panic_context, enter_panic_context, panic_diagnostic, panic_payload_message,
    render_json,
};
use js_sys::Function;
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

/// Builds a v1 JSON `DS9001` diagnostic from the active panic context and invokes the registered
/// JS panic handler (or `console.error` when unset). Never panics even if the callback throws or
/// re-entrantly calls `set_panic_handler`.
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

/// Parses and checks `text` without reading any external file schemas, returning a v1 JSON
/// diagnostics report (`datascript_diagnostics::JsonReport`).
#[wasm_bindgen]
pub fn check(text: &str) -> String {
    install_panic_hook();
    let _guard = enter_panic_context("checking the program");
    let mut sources = SourceMap::new();
    let file = sources.add("query.ds", text);
    let src = sources.get(file).expect("source file just added");
    let analysis = datascript_compiler::check(src, file, &NoSchemas, &Capabilities::full());
    render_json(&analysis.diagnostics, &sources)
}

/// Test helper that runs the panic hook's `DS9001` formatting and JS callback dispatch without
/// aborting the Wasm test runner.
#[doc(hidden)]
pub fn simulate_panic_for_test(what: Option<&str>, message: Option<&str>) {
    install_panic_hook();
    let _guard = what.map(|w| enter_panic_context(w.to_owned()));
    dispatch_panic_diagnostic(message);
}

#[cfg(test)]
mod tests {
    use datascript_diagnostics::JsonReport;

    use super::*;

    #[test]
    fn check_reports_valid_syntax_and_semantic_diagnostics() {
        let valid: JsonReport = serde_json::from_str(&check("let x = 1; from 'a.csv'")).unwrap();
        assert_eq!(valid.version, 1);
        assert!(valid.diagnostics.is_empty());

        let syntax: JsonReport =
            serde_json::from_str(&check("from 'a.csv' | where x = 1")).unwrap();
        assert_eq!(syntax.diagnostics[0].code, "DS0110");

        let semantic: JsonReport =
            serde_json::from_str(&check("let x = 1; let x = 2; from 'a.csv'")).unwrap();
        assert_eq!(semantic.diagnostics[0].code, "DS1003");
    }

    #[test]
    fn panic_hook_chains_and_runs_without_double_panic() {
        install_panic_hook();
        let caught = std::panic::catch_unwind(|| {
            let _guard = enter_panic_context("checking the program");
            panic!("synthetic panic");
        });
        assert!(caught.is_err());
    }
}
