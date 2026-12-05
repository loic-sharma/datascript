//! The panic boundary (ARCHITECTURE.md § Engine abstraction): a bug in the compiler or an engine
//! becomes a `DS9001` diagnostic instead of taking down the LSP or `ds ui`.
//!
//! On native targets this is `catch_unwind`. On wasm32 panics abort, so nothing is caught here;
//! each boundary enters [`datascript_diagnostics::enter_panic_context`] for the duration of the
//! call or poll so the WASM panic hook can report `DS9001` with the active operation before the
//! instance traps.

use std::any::Any;
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::{Pin, pin};
use std::task::{Context, Poll};

use arrow_array::RecordBatch;
use datascript_diagnostics::{
    Diagnostic, FileId, enter_panic_context, panic_diagnostic as build_panic_diagnostic,
    panic_payload_message,
};
use futures::{FutureExt, Stream, StreamExt};

use crate::BatchStream;

/// Runs `f`, turning a panic into `DS9001`. `what` says what was being done, as in "checking
/// the program", and `file` names the file the diagnostic belongs to.
///
/// Callers must not reuse state that `f` may have left half-updated; the session's only shared
/// state is its schema cache, which `f` updates with single inserts.
pub fn catch_panic<T>(
    file: Option<FileId>,
    what: &str,
    f: impl FnOnce() -> T,
) -> Result<T, Diagnostic> {
    let _guard = enter_panic_context(what.to_owned());
    catch_unwind(AssertUnwindSafe(f)).map_err(|payload| panic_diagnostic(file, what, &*payload))
}

/// [`catch_panic`] for a future: a panic while it is polled becomes `DS9001`.
///
/// The panic context is entered for each `Future::poll` rather than held across `.await`, so
/// concurrent futures never observe a suspended future's operation description.
pub async fn catch_panic_async<F: Future>(
    file: Option<FileId>,
    what: &str,
    future: F,
) -> Result<F::Output, Diagnostic> {
    let mut future = pin!(future);
    let guarded = futures::future::poll_fn(|cx| {
        let _guard = enter_panic_context(what.to_owned());
        future.as_mut().poll(cx)
    });
    AssertUnwindSafe(guarded)
        .catch_unwind()
        .await
        .map_err(|payload| panic_diagnostic(file, what, &*payload))
}

/// `batches`, with a panic while producing one turned into a `DS9001` item that ends the stream,
/// and with the panic context scoped to each `Stream::poll_next`.
pub(crate) fn guard_panics(file: FileId, batches: BatchStream) -> BatchStream {
    let stream = PanicContextStream {
        what: "running the program",
        inner: batches,
    };
    Box::pin(
        AssertUnwindSafe(stream)
            .catch_unwind()
            .map(move |item| match item {
                Ok(item) => item,
                Err(payload) => Err(panic_diagnostic(
                    Some(file),
                    "running the program",
                    &*payload,
                )),
            }),
    )
}

struct PanicContextStream {
    what: &'static str,
    inner: BatchStream,
}

impl Stream for PanicContextStream {
    type Item = Result<RecordBatch, Diagnostic>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let _guard = enter_panic_context(self.what);
        self.inner.as_mut().poll_next(cx)
    }
}

pub(crate) fn panic_diagnostic(
    file: Option<FileId>,
    what: &str,
    payload: &(dyn Any + Send),
) -> Diagnostic {
    build_panic_diagnostic(file, Some(what), panic_payload_message(payload))
}

#[cfg(test)]
mod tests {
    use std::task::{Context, Poll};

    use arrow_schema::Schema;
    use datascript_diagnostics::current_panic_context;
    use futures::task::noop_waker_ref;

    use super::*;

    #[test]
    fn catch_panic_sets_and_clears_context() {
        assert_eq!(current_panic_context(), None);
        let seen = catch_panic(None, "checking the program", current_panic_context).unwrap();
        assert_eq!(seen.as_deref(), Some("checking the program"));
        assert_eq!(current_panic_context(), None);
    }

    #[test]
    fn catch_panic_async_scopes_context_per_poll() {
        let mut polled = 0usize;
        let fut = futures::future::poll_fn(|_| {
            polled += 1;
            assert_eq!(
                current_panic_context().as_deref(),
                Some("compiling the program")
            );
            if polled == 1 {
                Poll::Pending
            } else {
                Poll::Ready(7usize)
            }
        });
        let mut wrapped = Box::pin(catch_panic_async(None, "compiling the program", fut));
        let mut cx = Context::from_waker(noop_waker_ref());

        assert_eq!(current_panic_context(), None);
        assert!(matches!(wrapped.as_mut().poll(&mut cx), Poll::Pending));
        // Must not stay active across a Pending yield.
        assert_eq!(current_panic_context(), None);
        let res = match wrapped.as_mut().poll(&mut cx) {
            Poll::Ready(r) => r.unwrap(),
            Poll::Pending => panic!("expected Ready"),
        };
        assert_eq!(res, 7);
        assert_eq!(current_panic_context(), None);
    }

    #[test]
    fn guard_panics_scopes_context_per_poll_next() {
        let mut polls = 0usize;
        let empty = RecordBatch::new_empty(std::sync::Arc::new(Schema::empty()));
        let inner: BatchStream = Box::pin(futures::stream::poll_fn(move |_| {
            polls += 1;
            assert_eq!(
                current_panic_context().as_deref(),
                Some("running the program")
            );
            match polls {
                1 => Poll::Pending,
                2 => Poll::Ready(Some(Ok(empty.clone()))),
                _ => Poll::Ready(None),
            }
        }));
        let mut guarded = guard_panics(FileId(0), inner);
        let mut cx = Context::from_waker(noop_waker_ref());

        assert_eq!(current_panic_context(), None);
        assert!(matches!(guarded.as_mut().poll_next(&mut cx), Poll::Pending));
        assert_eq!(current_panic_context(), None);
        assert!(matches!(
            guarded.as_mut().poll_next(&mut cx),
            Poll::Ready(Some(Ok(_)))
        ));
        assert_eq!(current_panic_context(), None);
        assert!(matches!(
            guarded.as_mut().poll_next(&mut cx),
            Poll::Ready(None)
        ));
        assert_eq!(current_panic_context(), None);
    }
}
