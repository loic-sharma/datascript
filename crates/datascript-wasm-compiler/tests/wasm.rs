#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::rc::Rc;

use datascript_diagnostics::JsonReport;
use datascript_wasm_compiler::{check, set_panic_handler, simulate_panic_for_test};
use js_sys::{Function, JsString, Reflect};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_browser);

/// RAII guard that temporarily replaces `globalThis.console.error` with a capturing closure and
/// restores the original property on drop, even if an assertion panics.
struct ConsoleErrorSpy {
    console: JsValue,
    original: JsValue,
    _closure: Closure<dyn FnMut(JsValue)>,
}

impl ConsoleErrorSpy {
    fn install() -> (Self, Rc<RefCell<Vec<String>>>) {
        let console = Reflect::get(&js_sys::global(), &JsValue::from_str("console"))
            .expect("globalThis.console");
        let original =
            Reflect::get(&console, &JsValue::from_str("error")).expect("console.error property");
        let captured: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));
        let captured_cb = Rc::clone(&captured);
        let closure = Closure::<dyn FnMut(JsValue)>::new(move |val: JsValue| {
            if let Some(s) = val.as_string() {
                captured_cb.borrow_mut().push(s);
            }
        });
        Reflect::set(
            &console,
            &JsValue::from_str("error"),
            closure.as_ref().unchecked_ref::<Function>(),
        )
        .expect("override console.error");
        (
            Self {
                console,
                original,
                _closure: closure,
            },
            captured,
        )
    }
}

impl Drop for ConsoleErrorSpy {
    fn drop(&mut self) {
        let _ = Reflect::set(&self.console, &JsValue::from_str("error"), &self.original);
    }
}

#[wasm_bindgen_test]
fn check_valid_query_returns_empty_v1_report() {
    let json = check("let threshold = 100; from 'orders.csv' | where amount > threshold");
    let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
    assert_eq!(report.version, 1);
    assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
}

#[wasm_bindgen_test]
fn check_empty_and_comment_only_input_returns_empty_diagnostics() {
    for input in ["", "   \n\t\n", "// only a comment\n"] {
        let json = check(input);
        let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
        assert_eq!(report.version, 1);
        assert!(
            report.diagnostics.is_empty(),
            "input={input:?}, diagnostics={:?}",
            report.diagnostics
        );
    }
}

#[wasm_bindgen_test]
fn check_reports_syntax_error_with_utf16_span() {
    // Line 1: "from 'orders.csv'\n" -> 18 UTF-16 code units (indices 0..18).
    // Line 2: "| where msg == '🎉' and status = 'shipped'"
    //   "| where msg == '" = 16 UTF-16 units (1-based cols 1..17)
    //   '🎉'               = 2 UTF-16 units (4 UTF-8 bytes, 1 Unicode scalar; cols 17..19)
    //   "' and status "    = 13 UTF-16 units (cols 19..32)
    //   "="                = at UTF-16 offset 18 + 31 = 49..50, line 2, col 32..33.
    // (In UTF-8 bytes `=` would be at 51..52; in scalar chars it would be at 48..49.)
    let query = "from 'orders.csv'\n| where msg == '🎉' and status = 'shipped'";
    let json = check(query);
    let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
    assert_eq!(report.version, 1);
    assert_eq!(report.diagnostics.len(), 1);
    let d = &report.diagnostics[0];
    assert_eq!(d.code, "DS0110");

    let primary = d.primary.as_ref().expect("primary label");
    let span = &primary.span;
    assert_eq!(span.file, "query.ds");
    assert_eq!(span.start, 49);
    assert_eq!(span.end, 50);
    assert_eq!(span.line, 2);
    assert_eq!(span.column, 32);
    assert_eq!(span.end_line, 2);
    assert_eq!(span.end_column, 33);

    // JS string indexing uses UTF-16 code units directly.
    let js_query = JsString::from(query);
    assert_eq!(String::from(js_query.slice(span.start, span.end)), "=");

    // The machine-applicable suggestion edit uses the same UTF-16 span.
    assert!(!d.help.is_empty());
    let suggestion = d.help[0].suggestion.as_ref().expect("DS0110 suggestion");
    assert_eq!(suggestion.edits.len(), 1);
    assert_eq!(suggestion.edits[0].replacement, "==");
    assert_eq!(suggestion.edits[0].span.start, 49);
    assert_eq!(suggestion.edits[0].span.end, 50);
    assert_eq!(suggestion.edits[0].span.line, 2);
    assert_eq!(suggestion.edits[0].span.column, 32);
}

#[wasm_bindgen_test]
fn check_reports_semantic_error() {
    let json = check("let x = 1; let x = 2; from 'orders.csv'");
    let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
    assert_eq!(report.version, 1);
    assert_eq!(report.diagnostics.len(), 1);
    assert_eq!(report.diagnostics[0].code, "DS1003");
}

#[wasm_bindgen_test]
fn check_recovers_and_reports_multiple_independent_errors() {
    // Two independent syntax mistakes in one query.
    let syntax_json = check("from 'orders.csv' | where status = 'ok' and a && b");
    let syntax_report: JsonReport =
        serde_json::from_str(&syntax_json).expect("valid syntax JsonReport");
    assert_eq!(syntax_report.version, 1);
    let syntax_codes: Vec<&str> = syntax_report
        .diagnostics
        .iter()
        .map(|d| d.code.as_str())
        .collect();
    assert_eq!(syntax_codes, vec!["DS0110", "DS0111"]);

    // Two independent semantic errors across statements.
    let semantic_json = check("let x = 1; let x = 2; let y = 'a' + 1; from 'orders.csv'");
    let semantic_report: JsonReport =
        serde_json::from_str(&semantic_json).expect("valid semantic JsonReport");
    assert_eq!(semantic_report.version, 1);
    let semantic_codes: Vec<&str> = semantic_report
        .diagnostics
        .iter()
        .map(|d| d.code.as_str())
        .collect();
    assert_eq!(semantic_codes, vec!["DS1003", "DS2003"]);
}

/// RAII guard that clears the global panic handler on drop so an unexpected panic cannot leak
/// a test callback into later tests.
struct PanicHandlerReset;

impl Drop for PanicHandlerReset {
    fn drop(&mut self) {
        set_panic_handler(None);
    }
}

#[wasm_bindgen_test]
fn panic_handler_delivers_v1_ds9001_json_with_null_file() {
    let _reset = PanicHandlerReset;
    let captured: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));
    let captured_cb = Rc::clone(&captured);
    let closure = Closure::<dyn FnMut(String)>::new(move |json: String| {
        captured_cb.borrow_mut().push(json);
    });
    set_panic_handler(Some(closure.as_ref().unchecked_ref::<Function>().clone()));

    simulate_panic_for_test(
        Some("checking the program"),
        Some("synthetic crash\nline 2"),
    );

    set_panic_handler(None);
    drop(closure);

    let reports = captured.borrow();
    assert_eq!(reports.len(), 1);
    let report: JsonReport = serde_json::from_str(&reports[0]).expect("valid DS9001 JsonReport");
    assert_eq!(report.version, 1);
    assert_eq!(report.diagnostics.len(), 1);
    let d = &report.diagnostics[0];
    assert_eq!(d.code, "DS9001");
    assert_eq!(d.file, None);
    assert_eq!(
        d.message,
        "internal error: DataScript crashed while checking the program"
    );
    assert_eq!(
        d.notes,
        [
            "the crash said: synthetic crash",
            "this is a bug in DataScript; please report it",
        ]
    );

    // A throwing JS callback must not double-panic.
    let throwing = Function::new_no_args("throw new Error('callback boom')");
    set_panic_handler(Some(throwing));
    simulate_panic_for_test(Some("checking the program"), Some("inner crash"));

    // A callback that re-entrantly clears the panic handler must not trigger BorrowMutError.
    let reentrant = Closure::<dyn FnMut(String)>::new(|_json: String| {
        set_panic_handler(None);
    });
    set_panic_handler(Some(reentrant.as_ref().unchecked_ref::<Function>().clone()));
    simulate_panic_for_test(Some("checking the program"), Some("reentrant crash"));
    set_panic_handler(None);
    drop(reentrant);
}

#[wasm_bindgen_test]
fn panic_handler_without_context_or_message_and_console_fallback() {
    let _reset = PanicHandlerReset;
    // 1. Registered handler with `simulate_panic_for_test(None, None)`.
    let captured: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));
    let captured_cb = Rc::clone(&captured);
    let closure = Closure::<dyn FnMut(String)>::new(move |json: String| {
        captured_cb.borrow_mut().push(json);
    });
    set_panic_handler(Some(closure.as_ref().unchecked_ref::<Function>().clone()));
    simulate_panic_for_test(None, None);
    set_panic_handler(None);
    drop(closure);

    {
        let reports = captured.borrow();
        assert_eq!(reports.len(), 1);
        let report: JsonReport =
            serde_json::from_str(&reports[0]).expect("valid DS9001 JsonReport");
        assert_eq!(report.version, 1);
        assert_eq!(report.diagnostics.len(), 1);
        let d = &report.diagnostics[0];
        assert_eq!(d.code, "DS9001");
        assert_eq!(d.file, None);
        assert_eq!(d.message, "internal error: DataScript crashed");
        assert_eq!(d.notes, ["this is a bug in DataScript; please report it"]);
    }

    // 2. `set_panic_handler(None)` falls back to `console.error` with valid v1 DS9001 JSON.
    let (spy, console_msgs) = ConsoleErrorSpy::install();
    set_panic_handler(None);
    simulate_panic_for_test(Some("checking the program"), Some("fallback crash"));
    simulate_panic_for_test(None, None);
    drop(spy);

    let msgs = console_msgs.borrow();
    assert_eq!(msgs.len(), 2);

    let first: JsonReport =
        serde_json::from_str(&msgs[0]).expect("valid DS9001 JsonReport from console.error");
    assert_eq!(first.version, 1);
    assert_eq!(first.diagnostics.len(), 1);
    assert_eq!(first.diagnostics[0].code, "DS9001");
    assert_eq!(first.diagnostics[0].file, None);
    assert_eq!(
        first.diagnostics[0].message,
        "internal error: DataScript crashed while checking the program"
    );
    assert_eq!(
        first.diagnostics[0].notes,
        [
            "the crash said: fallback crash",
            "this is a bug in DataScript; please report it",
        ]
    );

    let second: JsonReport =
        serde_json::from_str(&msgs[1]).expect("valid DS9001 JsonReport from console.error");
    assert_eq!(second.version, 1);
    assert_eq!(second.diagnostics.len(), 1);
    assert_eq!(second.diagnostics[0].code, "DS9001");
    assert_eq!(second.diagnostics[0].file, None);
    assert_eq!(
        second.diagnostics[0].message,
        "internal error: DataScript crashed"
    );
    assert_eq!(
        second.diagnostics[0].notes,
        ["this is a bug in DataScript; please report it"]
    );
}
