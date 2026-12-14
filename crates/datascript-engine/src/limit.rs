//! Streaming row-limit enforcement and `DS4060` truncation diagnostic (D-066, M4-10).
//!
//! [`LimitedBatchStream`] wraps any [`BatchStream`] to enforce an optional row cap as batches
//! arrive without buffering. When a batch would exceed `row_limit`, the final batch is sliced to
//! fit, the inner stream is dropped immediately to cancel execution, and
//! [`LimitedBatchStream::is_truncated`] becomes `true`.
//!
//! [`ResultStream::collect`], [`QueryStream::collect`], `datascript-server` (`WS /api/ws`),
//! VS Code (M3-06), and WASM (M5) all share this implementation so row-limit and truncation
//! behavior cannot drift.

use std::fmt;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use arrow_array::RecordBatch;
use arrow_schema::{ArrowError, SchemaRef};
use datascript_compiler::ir::RenderSpec;
use datascript_diagnostics::codes::DS4060;
use datascript_diagnostics::{Diagnostic, Span};
use futures::{Stream, StreamExt};

use crate::{BatchStream, QueryResult, QueryStream};

/// A [`BatchStream`] adapter that enforces an optional row limit while streaming (D-066).
///
/// - Batches are yielded as the engine produces them without buffering.
/// - When a batch pushes the cumulative row count past `row_limit`, it is sliced to the remaining
///   room, the underlying stream is dropped immediately to cancel further execution, and
///   [`is_truncated`](Self::is_truncated) becomes `true`.
/// - When the stream reaches `row_limit` exactly, one further poll checks whether any non-empty
///   batch follows; empty 0-row batches at the exact limit do not mark truncation, while the first
///   row past the limit drops the underlying stream and marks [`is_truncated`](Self::is_truncated)
///   without yielding an empty batch.
pub struct LimitedBatchStream {
    inner: Option<BatchStream>,
    row_limit: Option<usize>,
    rows: usize,
    truncated: bool,
}

impl fmt::Debug for LimitedBatchStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LimitedBatchStream")
            .field("row_limit", &self.row_limit)
            .field("rows", &self.rows)
            .field("truncated", &self.truncated)
            .field("active", &self.inner.is_some())
            .finish()
    }
}

impl LimitedBatchStream {
    /// Wraps `batches` with an optional maximum row count (`None` = unlimited).
    pub fn new(batches: BatchStream, row_limit: Option<usize>) -> Self {
        LimitedBatchStream {
            inner: Some(batches),
            row_limit,
            rows: 0,
            truncated: false,
        }
    }

    /// The configured row limit, if any.
    pub fn row_limit(&self) -> Option<usize> {
        self.row_limit
    }

    /// Total rows yielded so far (after any slicing of the final batch).
    pub fn rows(&self) -> usize {
        self.rows
    }

    /// Whether the underlying stream produced at least one row past `row_limit` and was cancelled.
    pub fn is_truncated(&self) -> bool {
        self.truncated
    }

    /// Drops the underlying [`BatchStream`] immediately to cancel execution.
    pub fn cancel(&mut self) {
        self.inner = None;
    }
}

impl Stream for LimitedBatchStream {
    type Item = Result<RecordBatch, Diagnostic>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        loop {
            let Some(inner) = self.inner.as_mut() else {
                return Poll::Ready(None);
            };
            match inner.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => {
                    self.inner = None;
                    return Poll::Ready(None);
                }
                Poll::Ready(Some(Err(err))) => {
                    self.inner = None;
                    return Poll::Ready(Some(Err(err)));
                }
                Poll::Ready(Some(Ok(batch))) => {
                    let Some(limit) = self.row_limit else {
                        self.rows = self.rows.saturating_add(batch.num_rows());
                        return Poll::Ready(Some(Ok(batch)));
                    };
                    let room = limit.saturating_sub(self.rows);
                    let num_rows = batch.num_rows();
                    if num_rows > room {
                        // Drop the inner stream before returning so the engine cancels at once.
                        self.inner = None;
                        self.truncated = true;
                        if room > 0 {
                            self.rows += room;
                            return Poll::Ready(Some(Ok(batch.slice(0, room))));
                        }
                        return Poll::Ready(None);
                    }
                    if num_rows == 0 && room == 0 {
                        // Ignore empty batches at the exact boundary so we check whether any real
                        // row follows without emitting spurious empty batches.
                        continue;
                    }
                    self.rows += num_rows;
                    return Poll::Ready(Some(Ok(batch)));
                }
            }
        }
    }
}

/// A [`QueryStream`] paired with [`LimitedBatchStream`] for streaming UI runtimes (D-066).
///
/// Keeps the query's schema, `render` spec, statement span, and distinct source count alongside
/// its row-limited batch stream. Dropping it cancels the query.
pub struct LimitedQueryStream {
    /// The result schema, in canonical Arrow types.
    pub schema: SchemaRef,
    /// The row-limited batch stream.
    pub batches: LimitedBatchStream,
    /// What a final `render` asks frontends to draw; `None` without one.
    pub render: Option<RenderSpec>,
    /// The `render` operator of [`LimitedQueryStream::render`], for `DS5001`.
    pub render_span: Option<Span>,
    /// The query statement this is the result of.
    pub statement: Span,
    /// Number of distinct [`SourceRef`](datascript_compiler::SourceRef)s scanned by this query.
    pub source_count: usize,
}

impl fmt::Debug for LimitedQueryStream {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LimitedQueryStream")
            .field("schema", &self.schema)
            .field("batches", &self.batches)
            .field("statement", &self.statement)
            .field("source_count", &self.source_count)
            .finish_non_exhaustive()
    }
}

impl LimitedQueryStream {
    /// Wraps a [`QueryStream`] with an optional row cap (`None` = unlimited).
    pub fn new(stream: QueryStream, row_limit: Option<usize>) -> Self {
        LimitedQueryStream {
            schema: stream.schema,
            batches: LimitedBatchStream::new(stream.batches, row_limit),
            render: stream.render,
            render_span: stream.render_span,
            statement: stream.statement,
            source_count: stream.source_count,
        }
    }

    /// Polls for the next batch (sliced if needed to fit `row_limit`).
    pub async fn next_batch(&mut self) -> Option<Result<RecordBatch, Diagnostic>> {
        self.batches.next().await
    }

    /// Total rows yielded so far.
    pub fn rows(&self) -> usize {
        self.batches.rows()
    }

    /// Whether the query was truncated at `row_limit`.
    pub fn is_truncated(&self) -> bool {
        self.batches.is_truncated()
    }

    /// Returns the `DS4060` info diagnostic if this query was truncated at its `row_limit`
    /// (WEB_UI.md §3, D-066).
    pub fn truncation_diagnostic(&self) -> Option<Diagnostic> {
        if self.batches.is_truncated() {
            self.batches
                .row_limit()
                .map(|limit| truncation_diagnostic(limit, self.statement))
        } else {
            None
        }
    }

    /// Drains all batches from this limited stream into a [`QueryResult`].
    pub async fn collect(mut self) -> Result<QueryResult, Diagnostic> {
        let mut batches = Vec::new();
        while let Some(batch) = self.batches.next().await {
            batches.push(batch?);
        }
        Ok(QueryResult {
            schema: self.schema,
            batches,
            render: self.render,
            render_span: self.render_span,
            statement: Some(self.statement),
            diagnostics: Vec::new(),
            truncated: self.batches.is_truncated(),
        })
    }

    /// Streams batches directly into an Arrow IPC Stream buffer up to `row_limit` without
    /// buffering all [`RecordBatch`]es in memory first (D-066, M3-06).
    ///
    /// Drops the underlying [`BatchStream`] as soon as `row_limit` is exceeded (cancelling the
    /// engine). If a batch fails mid-stream, finishes the IPC stream with the rows yielded so far
    /// and returns the error in [`ArrowIpcResult::error`].
    pub async fn collect_arrow_ipc(mut self) -> io::Result<ArrowIpcResult> {
        let mut ipc_bytes = Vec::new();
        let mut error = None;
        {
            let mut writer = arrow_ipc::writer::StreamWriter::try_new(&mut ipc_bytes, &self.schema)
                .map_err(arrow_to_io)?;
            while let Some(batch_res) = self.batches.next().await {
                match batch_res {
                    Ok(batch) => {
                        if batch.num_rows() > 0 {
                            writer.write(&batch).map_err(arrow_to_io)?;
                        }
                    }
                    Err(diag) => {
                        error = Some(diag);
                        break;
                    }
                }
            }
            writer.finish().map_err(arrow_to_io)?;
        }
        let truncation_diagnostic = if error.is_none() {
            self.truncation_diagnostic()
        } else {
            None
        };
        Ok(ArrowIpcResult {
            schema: self.schema,
            ipc_bytes,
            rows: self.batches.rows(),
            truncated: self.batches.is_truncated(),
            render: self.render,
            source_count: self.source_count,
            truncation_diagnostic,
            error,
        })
    }
}

/// Output of [`LimitedQueryStream::collect_arrow_ipc`]: one query result serialized as an Arrow
/// IPC Stream up to its configured `row_limit` (D-066, M3-06).
#[derive(Debug)]
pub struct ArrowIpcResult {
    /// The result schema, in canonical Arrow types.
    pub schema: SchemaRef,
    /// Arrow IPC Stream bytes containing the schema and every batch yielded before stopping.
    pub ipc_bytes: Vec<u8>,
    /// Total rows written into `ipc_bytes` (at most `row_limit`).
    pub rows: usize,
    /// Whether the underlying stream had more rows past `row_limit` and was cancelled.
    pub truncated: bool,
    /// What a final `render` asks frontends to draw; `None` without one.
    pub render: Option<RenderSpec>,
    /// Number of distinct [`SourceRef`](datascript_compiler::SourceRef)s scanned by this query.
    pub source_count: usize,
    /// `DS4060` truncation info diagnostic when `truncated` is `true` and no runtime error occurred.
    pub truncation_diagnostic: Option<Diagnostic>,
    /// Mid-stream runtime error that stopped this query, if any. Rows yielded before the error
    /// remain in `ipc_bytes`.
    pub error: Option<Diagnostic>,
}

fn arrow_to_io(error: ArrowError) -> io::Error {
    match error {
        ArrowError::IoError(_, error) => error,
        other => io::Error::other(other),
    }
}

/// Builds the `DS4060` info diagnostic emitted when a UI run truncates a query result at
/// `row_limit` (WEB_UI.md §3, D-066).
fn truncation_diagnostic(row_limit: usize, statement: Span) -> Diagnostic {
    let message = if row_limit == 1 {
        "result truncated to the first 1 row".to_string()
    } else {
        format!(
            "result truncated to the first {} rows",
            format_thousands(row_limit)
        )
    };
    Diagnostic::info(DS4060, message)
        .primary(statement, "more rows were available")
        .help("export the full result, or add `| take` or `| summarize` to the query")
}

/// Formats a non-negative integer with comma thousands separators (`10000` -> `"10,000"`).
fn format_thousands(n: usize) -> String {
    let digits = n.to_string();
    let len = digits.len();
    let mut out = String::with_capacity(len + len / 3);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (len - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use arrow_array::Int64Array;
    use arrow_schema::{DataType, Field, Schema};
    use datascript_diagnostics::{Renderer, Severity, SourceMap};
    use futures::executor::block_on;

    use super::*;

    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    fn int_batch(values: &[i64]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from(values.to_vec()))]).unwrap()
    }

    fn tracked_stream(
        batches: Vec<Result<RecordBatch, Diagnostic>>,
    ) -> (BatchStream, Arc<AtomicUsize>, Arc<AtomicBool>) {
        let polled = Arc::new(AtomicUsize::new(0));
        let dropped = Arc::new(AtomicBool::new(false));
        let p = polled.clone();
        let guard = DropFlag(dropped.clone());
        let stream = futures::stream::iter(batches).map(move |item| {
            let _keep_alive = &guard;
            p.fetch_add(1, Ordering::SeqCst);
            item
        });
        (Box::pin(stream), polled, dropped)
    }

    #[test]
    fn exact_limit_is_not_truncated() {
        let (stream, polled, dropped) =
            tracked_stream(vec![Ok(int_batch(&[1, 2])), Ok(int_batch(&[3, 4]))]);
        let mut limited = LimitedBatchStream::new(stream, Some(4));

        let b1 = block_on(limited.next()).unwrap().unwrap();
        assert_eq!(b1.num_rows(), 2);
        assert!(!limited.is_truncated());
        assert!(!dropped.load(Ordering::SeqCst));

        let b2 = block_on(limited.next()).unwrap().unwrap();
        assert_eq!(b2.num_rows(), 2);
        assert!(!limited.is_truncated());
        assert!(!dropped.load(Ordering::SeqCst));

        // Third poll sees EOF, marks complete without truncation, and drops inner stream.
        assert!(block_on(limited.next()).is_none());
        assert!(!limited.is_truncated());
        assert_eq!(limited.rows(), 4);
        assert_eq!(polled.load(Ordering::SeqCst), 2);
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn slices_across_batch_boundary_and_cancels_immediately() {
        let (stream, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[10, 20])),
            Ok(int_batch(&[30, 40, 50])),
            Ok(int_batch(&[60, 70])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(3));

        let b1 = block_on(limited.next()).unwrap().unwrap();
        assert_eq!(
            b1.column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap()
                .values(),
            &[10, 20]
        );
        assert!(!limited.is_truncated());
        assert!(!dropped.load(Ordering::SeqCst));

        // Second batch exceeds remaining room (1): sliced to `[30]` and inner stream dropped at once.
        let b2 = block_on(limited.next()).unwrap().unwrap();
        assert_eq!(
            b2.column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap()
                .values(),
            &[30]
        );
        assert!(limited.is_truncated());
        assert_eq!(limited.rows(), 3);
        assert!(dropped.load(Ordering::SeqCst));
        assert_eq!(polled.load(Ordering::SeqCst), 2);

        // Further polls return None without touching the dropped inner stream.
        assert!(block_on(limited.next()).is_none());
        assert_eq!(polled.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn cancels_on_next_row_after_exact_batch_boundary() {
        let (stream, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[3, 4])),
            Ok(int_batch(&[5, 6])),
            Ok(int_batch(&[7, 8])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(4));

        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert!(!limited.is_truncated());
        assert!(!dropped.load(Ordering::SeqCst));

        // Third poll observes batch 3 (rows past limit), drops inner stream to cancel, and ends.
        assert!(block_on(limited.next()).is_none());
        assert!(limited.is_truncated());
        assert_eq!(limited.rows(), 4);
        assert!(dropped.load(Ordering::SeqCst));
        // Batch 4 was never polled.
        assert_eq!(polled.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn empty_batches_at_exact_limit_do_not_falsely_truncate() {
        // Empty batches followed by EOF -> not truncated.
        let (stream, _, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[])),
            Ok(int_batch(&[])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(2));
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert!(block_on(limited.next()).is_none());
        assert!(!limited.is_truncated());
        assert_eq!(limited.rows(), 2);
        assert!(dropped.load(Ordering::SeqCst));

        // Empty batch followed by a real row -> truncated and cancelled.
        let (stream, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[])),
            Ok(int_batch(&[3])),
            Ok(int_batch(&[4])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(2));
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert!(block_on(limited.next()).is_none());
        assert!(limited.is_truncated());
        assert_eq!(limited.rows(), 2);
        assert!(dropped.load(Ordering::SeqCst));
        assert_eq!(polled.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn zero_row_limit_truncates_on_first_non_empty_row() {
        let (stream, _, dropped) = tracked_stream(vec![Ok(int_batch(&[1]))]);
        let mut limited = LimitedBatchStream::new(stream, Some(0));
        assert!(block_on(limited.next()).is_none());
        assert!(limited.is_truncated());
        assert_eq!(limited.rows(), 0);
        assert!(dropped.load(Ordering::SeqCst));

        let (stream, _, dropped) = tracked_stream(vec![Ok(int_batch(&[]))]);
        let mut limited = LimitedBatchStream::new(stream, Some(0));
        assert!(block_on(limited.next()).is_none());
        assert!(!limited.is_truncated());
        assert_eq!(limited.rows(), 0);
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn none_limit_streams_everything_without_truncating() {
        let (stream, polled, dropped) =
            tracked_stream(vec![Ok(int_batch(&[1, 2])), Ok(int_batch(&[3]))]);
        let mut limited = LimitedBatchStream::new(stream, None);
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 1);
        assert!(block_on(limited.next()).is_none());
        assert!(!limited.is_truncated());
        assert_eq!(limited.rows(), 3);
        assert_eq!(polled.load(Ordering::SeqCst), 2);
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn truncation_diagnostic_matches_spec_and_renders_cleanly() {
        let mut sources = SourceMap::new();
        let file = sources.add("query", "from 'orders.csv'");
        let span = Span::new(file, 0, 17);

        let d10k = truncation_diagnostic(10_000, span);
        assert_eq!(d10k.code, DS4060);
        assert_eq!(d10k.severity, Severity::Info);
        assert_eq!(d10k.message, "result truncated to the first 10,000 rows");
        let rendered = Renderer::plain().render(&d10k, &sources);
        assert!(
            rendered.contains("info[DS4060]: result truncated to the first 10,000 rows"),
            "{rendered}"
        );
        assert!(
            rendered.contains(
                "= help: export the full result, or add `| take` or `| summarize` to the query"
            ),
            "{rendered}"
        );

        let d1 = truncation_diagnostic(1, span);
        assert_eq!(d1.message, "result truncated to the first 1 row");

        let d1m = truncation_diagnostic(1_234_567, span);
        assert_eq!(d1m.message, "result truncated to the first 1,234,567 rows");
    }

    #[test]
    fn cancel_drops_inner_stream_and_ends_iteration() {
        let (stream, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[3, 4])),
            Ok(int_batch(&[5, 6])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(10));
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        assert!(!dropped.load(Ordering::SeqCst));

        limited.cancel();
        assert!(dropped.load(Ordering::SeqCst));
        assert!(block_on(limited.next()).is_none());
        assert!(!limited.is_truncated());
        assert_eq!(polled.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn mid_stream_error_propagates_and_drops_inner_stream() {
        let err = Diagnostic::error(datascript_diagnostics::codes::DS4002, "boom");
        let (stream, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Err(err),
            Ok(int_batch(&[3, 4])),
        ]);
        let mut limited = LimitedBatchStream::new(stream, Some(10));
        assert_eq!(block_on(limited.next()).unwrap().unwrap().num_rows(), 2);
        let received_err = block_on(limited.next()).unwrap().unwrap_err();
        assert_eq!(received_err.code, datascript_diagnostics::codes::DS4002);
        assert!(dropped.load(Ordering::SeqCst));
        assert!(block_on(limited.next()).is_none());
        assert_eq!(polled.load(Ordering::SeqCst), 2);
        assert!(!limited.is_truncated());
    }

    #[test]
    fn limited_query_stream_truncation_diagnostic_covers_all_states() {
        let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let span = Span::new(datascript_diagnostics::FileId(0), 0, 10);

        // 1. Unlimited (`None`) -> never truncated, no DS4060.
        let (batches, _, _) = tracked_stream(vec![Ok(int_batch(&[1, 2, 3]))]);
        let mut q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(None);
        assert_eq!(block_on(q.next_batch()).unwrap().unwrap().num_rows(), 3);
        assert!(block_on(q.next_batch()).is_none());
        assert!(!q.is_truncated());
        assert!(q.truncation_diagnostic().is_none());

        // 2. Limited, exact fit -> not truncated, no DS4060.
        let (batches, _, _) = tracked_stream(vec![Ok(int_batch(&[1, 2]))]);
        let mut q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(Some(2));
        assert_eq!(block_on(q.next_batch()).unwrap().unwrap().num_rows(), 2);
        assert!(block_on(q.next_batch()).is_none());
        assert!(!q.is_truncated());
        assert!(q.truncation_diagnostic().is_none());

        // 3. Limited, exceeded -> truncated, emits DS4060.
        let (batches, _, _) = tracked_stream(vec![Ok(int_batch(&[1, 2, 3]))]);
        let mut q = QueryStream {
            schema,
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(Some(2));
        assert_eq!(block_on(q.next_batch()).unwrap().unwrap().num_rows(), 2);
        assert!(q.is_truncated());
        let diag = q.truncation_diagnostic().expect("DS4060");
        assert_eq!(diag.code, DS4060);
        assert_eq!(diag.message, "result truncated to the first 2 rows");
    }

    fn decode_ipc_rows(ipc_bytes: &[u8]) -> (SchemaRef, Vec<i64>) {
        let reader =
            arrow_ipc::reader::StreamReader::try_new(std::io::Cursor::new(ipc_bytes), None)
                .expect("valid Arrow IPC stream");
        let schema = reader.schema();
        let mut values = Vec::new();
        for batch in reader {
            let batch = batch.expect("valid batch");
            let arr = batch
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            values.extend(arr.values());
        }
        (schema, values)
    }

    #[test]
    fn collect_arrow_ipc_truncates_and_cancels_without_reading_further_batches() {
        let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let span = Span::new(datascript_diagnostics::FileId(0), 0, 10);
        let (batches, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[3, 4, 5])),
            Ok(int_batch(&[6, 7])),
        ]);
        let q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 2,
        }
        .limit(Some(3));

        let res = block_on(q.collect_arrow_ipc()).expect("arrow ipc");
        assert_eq!(res.rows, 3);
        assert!(res.truncated);
        assert_eq!(res.source_count, 2);
        assert!(res.error.is_none());
        let diag = res.truncation_diagnostic.expect("DS4060");
        assert_eq!(diag.code, DS4060);
        assert_eq!(diag.message, "result truncated to the first 3 rows");
        // Third batch was never polled because the inner stream dropped as soon as batch 2
        // exceeded the limit.
        assert_eq!(polled.load(Ordering::SeqCst), 2);
        assert!(dropped.load(Ordering::SeqCst));

        let (decoded_schema, values) = decode_ipc_rows(&res.ipc_bytes);
        assert_eq!(decoded_schema, schema);
        assert_eq!(values, vec![1, 2, 3]);
    }

    #[test]
    fn collect_arrow_ipc_handles_zero_rows_and_mid_stream_error() {
        let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let span = Span::new(datascript_diagnostics::FileId(0), 0, 10);

        // 0-row result writes a valid empty Arrow IPC stream with schema preserved.
        let (batches, _, dropped) = tracked_stream(vec![]);
        let q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(Some(10));
        let empty = block_on(q.collect_arrow_ipc()).expect("empty ipc");
        assert_eq!(empty.rows, 0);
        assert!(!empty.truncated);
        assert!(empty.truncation_diagnostic.is_none());
        assert!(empty.error.is_none());
        assert!(dropped.load(Ordering::SeqCst));
        let (decoded_schema, values) = decode_ipc_rows(&empty.ipc_bytes);
        assert_eq!(decoded_schema, schema);
        assert!(values.is_empty());

        // Mid-stream error keeps rows yielded before the error and drops the inner stream.
        let boom = Diagnostic::error(datascript_diagnostics::codes::DS4003, "overflow");
        let (batches, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[10, 20])),
            Err(boom),
            Ok(int_batch(&[30])),
        ]);
        let q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(Some(10));
        let failed = block_on(q.collect_arrow_ipc()).expect("partial ipc");
        assert_eq!(failed.rows, 2);
        assert!(!failed.truncated);
        assert!(failed.truncation_diagnostic.is_none());
        assert_eq!(
            failed.error.as_ref().map(|d| d.code),
            Some(datascript_diagnostics::codes::DS4003)
        );
        assert_eq!(polled.load(Ordering::SeqCst), 2);
        assert!(dropped.load(Ordering::SeqCst));
        let (decoded_schema, values) = decode_ipc_rows(&failed.ipc_bytes);
        assert_eq!(decoded_schema, schema);
        assert_eq!(values, vec![10, 20]);
    }

    #[test]
    fn limited_batch_stream_propagates_poll_pending_without_losing_state() {
        use std::task::{Context, Poll};

        use futures::task::noop_waker_ref;

        let dropped = Arc::new(AtomicBool::new(false));
        let guard = DropFlag(dropped.clone());
        let mut step = 0usize;
        let inner: BatchStream = Box::pin(futures::stream::poll_fn(move |_| {
            let _keep_alive = &guard;
            step += 1;
            match step {
                1 => Poll::Pending,
                2 => Poll::Ready(Some(Ok(int_batch(&[1, 2])))),
                3 => Poll::Pending,
                4 => Poll::Ready(Some(Ok(int_batch(&[3, 4, 5])))),
                _ => Poll::Ready(None),
            }
        }));

        let mut limited = LimitedBatchStream::new(inner, Some(3));
        let mut cx = Context::from_waker(noop_waker_ref());

        assert!(matches!(
            Pin::new(&mut limited).poll_next(&mut cx),
            Poll::Pending
        ));
        assert!(!dropped.load(Ordering::SeqCst));
        assert_eq!(limited.rows(), 0);
        assert!(!limited.is_truncated());

        let first = match Pin::new(&mut limited).poll_next(&mut cx) {
            Poll::Ready(Some(Ok(b))) => b,
            other => panic!("expected first batch, got {other:?}"),
        };
        assert_eq!(first.num_rows(), 2);
        assert_eq!(limited.rows(), 2);
        assert!(!limited.is_truncated());
        assert!(!dropped.load(Ordering::SeqCst));

        assert!(matches!(
            Pin::new(&mut limited).poll_next(&mut cx),
            Poll::Pending
        ));
        assert!(!dropped.load(Ordering::SeqCst));
        assert_eq!(limited.rows(), 2);

        // Second batch exceeds limit (3): sliced to 1 row, marked truncated, and inner stream dropped.
        let second = match Pin::new(&mut limited).poll_next(&mut cx) {
            Poll::Ready(Some(Ok(b))) => b,
            other => panic!("expected sliced second batch, got {other:?}"),
        };
        assert_eq!(second.num_rows(), 1);
        assert_eq!(limited.rows(), 3);
        assert!(limited.is_truncated());
        assert!(dropped.load(Ordering::SeqCst));

        assert!(matches!(
            Pin::new(&mut limited).poll_next(&mut cx),
            Poll::Ready(None)
        ));
    }

    #[test]
    fn collect_arrow_ipc_skips_interspersed_empty_batches_with_no_limit() {
        let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
        let span = Span::new(datascript_diagnostics::FileId(0), 0, 10);
        let (batches, polled, dropped) = tracked_stream(vec![
            Ok(int_batch(&[])),
            Ok(int_batch(&[1, 2])),
            Ok(int_batch(&[])),
            Ok(int_batch(&[3])),
            Ok(int_batch(&[])),
        ]);
        let q = QueryStream {
            schema: schema.clone(),
            batches,
            render: None,
            render_span: None,
            statement: span,
            source_count: 1,
        }
        .limit(None);

        let res = block_on(q.collect_arrow_ipc()).expect("unlimited ipc");
        assert_eq!(res.rows, 3);
        assert!(!res.truncated);
        assert!(res.truncation_diagnostic.is_none());
        assert!(res.error.is_none());
        assert_eq!(polled.load(Ordering::SeqCst), 5);
        assert!(dropped.load(Ordering::SeqCst));

        let reader =
            arrow_ipc::reader::StreamReader::try_new(std::io::Cursor::new(&res.ipc_bytes), None)
                .expect("valid Arrow IPC stream");
        assert_eq!(reader.schema(), schema);
        let decoded_batches: Vec<RecordBatch> = reader.map(|b| b.expect("valid batch")).collect();
        // Empty batches are skipped rather than serialized as 0-row IPC messages.
        assert_eq!(decoded_batches.len(), 2);
        let (_, values) = decode_ipc_rows(&res.ipc_bytes);
        assert_eq!(values, vec![1, 2, 3]);
    }
}
