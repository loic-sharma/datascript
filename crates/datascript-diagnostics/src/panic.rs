//! Shared `DS9001` internal-error panic helpers and scoped operation tracking.
//!
//! Native frontends catch panics with `catch_unwind`; WASM builds use `panic = "abort"`, where a
//! panic hook builds the same `DS9001` diagnostic from the active operation description recorded
//! via [`enter_panic_context`] before the Wasm instance traps.

use std::any::Any;
use std::borrow::Cow;
use std::cell::RefCell;

use crate::codes::DS9001;
use crate::{Diagnostic, FileId};

thread_local! {
    static PANIC_CONTEXT: RefCell<Vec<Cow<'static, str>>> = const { RefCell::new(Vec::new()) };
}

/// Scope guard returned by [`enter_panic_context`]. Pops the recorded operation description on
/// drop.
#[must_use = "dropping the guard immediately clears the panic context"]
#[derive(Debug)]
pub struct PanicContextGuard {
    pushed: bool,
}

impl Drop for PanicContextGuard {
    fn drop(&mut self) {
        if self.pushed {
            let _ = PANIC_CONTEXT.try_with(|stack| {
                if let Ok(mut stack) = stack.try_borrow_mut() {
                    stack.pop();
                }
            });
        }
    }
}

/// Records `what` (e.g. `"checking the program"`) as the active operation for the lifetime of the
/// returned guard, so a panic hook can include it in its `DS9001` diagnostic.
///
/// Async code should enter the guard inside `Future::poll` or `Stream::poll_next` rather than
/// holding it across an `.await` point.
pub fn enter_panic_context(what: impl Into<Cow<'static, str>>) -> PanicContextGuard {
    let what = what.into();
    let pushed = PANIC_CONTEXT
        .try_with(|stack| {
            if let Ok(mut stack) = stack.try_borrow_mut() {
                stack.push(what);
                true
            } else {
                false
            }
        })
        .unwrap_or(false);
    PanicContextGuard { pushed }
}

/// The innermost operation description active on this thread, if any.
///
/// Never panics, so it is safe to call from a panic hook.
pub fn current_panic_context() -> Option<String> {
    PANIC_CONTEXT
        .try_with(|stack| {
            stack
                .try_borrow()
                .ok()
                .and_then(|s| s.last().map(|w| w.as_ref().to_owned()))
        })
        .ok()
        .flatten()
}

/// The first line of a panic payload's message, if it is a non-empty `&str` or `String`.
pub fn panic_payload_message(payload: &dyn Any) -> Option<&str> {
    let message = payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))?;
    first_non_empty_line(message)
}

/// Builds a `DS9001` internal-error diagnostic for a caught panic or panic hook.
///
/// Pass `file: None` when no [`SourceMap`](crate::SourceMap) entry exists for the active file
/// (for example in a WASM panic hook), so JSON output has `"file": null` rather than
/// `"<unknown file>"`.
pub fn panic_diagnostic(
    file: Option<FileId>,
    what: Option<&str>,
    message: Option<&str>,
) -> Diagnostic {
    let headline = match what.filter(|w| !w.is_empty()) {
        Some(what) => format!("internal error: DataScript crashed while {what}"),
        None => "internal error: DataScript crashed".to_string(),
    };
    let mut diagnostic = Diagnostic::error(DS9001, headline);
    if let Some(file) = file {
        diagnostic = diagnostic.in_file(file);
    }
    if let Some(line) = message.and_then(first_non_empty_line) {
        diagnostic = diagnostic.note(format!("the crash said: {line}"));
    }
    diagnostic.note("this is a bug in DataScript; please report it")
}

fn first_non_empty_line(text: &str) -> Option<&str> {
    text.lines().next().filter(|line| !line.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JsonReport, SourceMap, render_json};

    #[test]
    fn context_stack_pushes_nests_and_pops() {
        assert_eq!(current_panic_context(), None);
        {
            let _outer = enter_panic_context("checking the program");
            assert_eq!(
                current_panic_context().as_deref(),
                Some("checking the program")
            );
            {
                let _inner = enter_panic_context("running the program");
                assert_eq!(
                    current_panic_context().as_deref(),
                    Some("running the program")
                );
            }
            assert_eq!(
                current_panic_context().as_deref(),
                Some("checking the program")
            );
        }
        assert_eq!(current_panic_context(), None);
    }

    #[test]
    fn panic_diagnostic_matches_ds9001_format_and_json() {
        let diag = panic_diagnostic(
            None,
            Some("checking the program"),
            Some("boom\nsecond line"),
        );
        assert_eq!(diag.code, DS9001);
        assert_eq!(
            diag.message,
            "internal error: DataScript crashed while checking the program"
        );
        assert_eq!(diag.file, None);
        assert_eq!(
            diag.notes,
            [
                "the crash said: boom",
                "this is a bug in DataScript; please report it",
            ]
        );

        let json = render_json(&[diag], &SourceMap::new());
        let report: JsonReport = serde_json::from_str(&json).unwrap();
        assert_eq!(report.version, 1);
        assert_eq!(report.diagnostics.len(), 1);
        assert_eq!(report.diagnostics[0].code, "DS9001");
        assert_eq!(report.diagnostics[0].file, None);
    }

    #[test]
    fn panic_diagnostic_without_context_or_message() {
        let diag = panic_diagnostic(None, None, Some(""));
        assert_eq!(diag.message, "internal error: DataScript crashed");
        assert_eq!(
            diag.notes,
            ["this is a bug in DataScript; please report it"]
        );
    }

    #[test]
    fn panic_payload_message_handles_str_string_and_other() {
        let s: Box<dyn Any> = Box::new("hello\nworld");
        assert_eq!(panic_payload_message(s.as_ref()), Some("hello"));
        let owned: Box<dyn Any> = Box::new(String::from("owned"));
        assert_eq!(panic_payload_message(owned.as_ref()), Some("owned"));
        let num: Box<dyn Any> = Box::new(42u32);
        assert_eq!(panic_payload_message(num.as_ref()), None);
    }
}
