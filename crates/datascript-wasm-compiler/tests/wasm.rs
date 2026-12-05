#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::rc::Rc;

use datascript_diagnostics::JsonReport;
use datascript_wasm_compiler::{check, set_panic_handler, simulate_panic_for_test};
use js_sys::Function;
use wasm_bindgen::JsCast;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_browser);

#[wasm_bindgen_test]
fn check_valid_query_returns_empty_v1_report() {
    let json = check("let threshold = 100; from 'orders.csv' | where amount > threshold");
    let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
    assert_eq!(report.version, 1);
    assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
}

#[wasm_bindgen_test]
fn check_reports_syntax_error_with_utf16_span() {
    let json = check("from 'orders.csv' | where status = 'shipped'");
    let report: JsonReport = serde_json::from_str(&json).expect("valid JsonReport");
    assert_eq!(report.version, 1);
    assert_eq!(report.diagnostics.len(), 1);
    let d = &report.diagnostics[0];
    assert_eq!(d.code, "DS0110");
    assert!(d.primary.is_some());
    assert!(!d.help.is_empty());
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
fn panic_handler_delivers_v1_ds9001_json_with_null_file() {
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
