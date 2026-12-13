//! Local cell output cache persisted under the user's OS cache directory (M4-07, D-064).
//!
//! Stores each cell's last rendered result (Arrow IPC batches, `RenderSpec`, timing,
//! `sourceCount`, `rowLimit`, and run metadata) outside the workspace root under
//! `<cache_dir>/datascript/ui/` so reopening a `.dsnb` notebook (or `.ds` script) across `ds ui`
//! restarts on a new random port hydrates matching cells immediately (marked **Stale** until
//! re-run) while keeping `.dsnb` files strictly source-only on disk.
//!
//! Entries are keyed by `(canonical workspace root, normalized relative path, cell source &
//! upstream-`let` fingerprint hash, cell index)`. Lookup matches by fingerprint first and uses
//! `cellIndex` only to disambiguate identical duplicate cells, so inserting, deleting, or
//! reordering cells preserves cached outputs.
//!
//! On-disk layout under `<cache_dir>/v1/` (schema-versioned subdirectory so older and newer `ds`
//! versions never collide or wipe each other's cache):
//! - `index.json`: versioned LRU manifest across workspaces with monotonic `accessSeq`.
//! - `entries/<entry_id>.dsout`: self-contained binary frame (`DSCACHE1`) staged in a temp file,
//!   synced, and atomically renamed into place only after `index.json` commits.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, QueryRejection};
use axum::extract::{Query, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use datascript_compiler::CellDiagnostic;
use datascript_compiler::ir::RenderSpec;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::api::{ApiError, ApiJson, SchemaColumn};
use crate::path_guard::{PathError, parse_workspace_path};
use crate::ws::RunMode;

/// Default total byte budget across the local output cache (64 MiB).
pub const DEFAULT_MAX_CACHE_BYTES: u64 = 64 * 1024 * 1024;

/// Default maximum number of cached cell entries retained in the LRU index.
pub const DEFAULT_MAX_CACHE_ENTRIES: usize = 512;

/// Default maximum binary frame size for a single cached cell output (8 MiB).
pub const MAX_CACHE_ENTRY_BYTES: usize = 8 * 1024 * 1024;

/// Default maximum total wire bytes returned in a single `DSBATCH1` lookup response (16 MiB).
pub const DEFAULT_MAX_LOOKUP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// HTTP body size cap for `PUT /api/output-cache` (`MAX_CACHE_ENTRY_BYTES` + 64 KiB headroom).
pub const MAX_CACHE_REQUEST_BODY_BYTES: usize = MAX_CACHE_ENTRY_BYTES + 64 * 1024;

/// Binary magic header for a single cached cell output frame (`DSCACHE1`).
pub const OUTPUT_CACHE_ENTRY_MAGIC: &[u8; 8] = b"DSCACHE1";

/// Binary magic header for a multi-entry lookup response frame (`DSBATCH1`).
pub const OUTPUT_CACHE_BATCH_MAGIC: &[u8; 8] = b"DSBATCH1";

/// Current schema version for cached cell metadata and `index.json`.
pub const OUTPUT_CACHE_SCHEMA_VERSION: u32 = 1;

const INDEX_FILE_NAME: &str = "index.json";
const LOCK_FILE_NAME: &str = ".lock";
const ENTRIES_DIR_NAME: &str = "entries";

/// Size and entry-count bounds for `OutputCacheStore`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputCacheConfig {
    /// Maximum total bytes across all `.dsout` files in the cache directory.
    pub max_bytes: u64,
    /// Maximum number of cached cell entries retained in the LRU index.
    pub max_entries: usize,
    /// Maximum byte size of a single cached cell entry frame.
    pub max_entry_bytes: usize,
    /// Maximum total wire bytes returned in a single `DSBATCH1` lookup response.
    pub max_lookup_response_bytes: usize,
}

impl Default for OutputCacheConfig {
    fn default() -> Self {
        OutputCacheConfig {
            max_bytes: DEFAULT_MAX_CACHE_BYTES,
            max_entries: DEFAULT_MAX_CACHE_ENTRIES,
            max_entry_bytes: MAX_CACHE_ENTRY_BYTES,
            max_lookup_response_bytes: DEFAULT_MAX_LOOKUP_RESPONSE_BYTES,
        }
    }
}

/// Cached metadata for one query statement result inside a [`CachedCellMeta`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedResultMeta {
    /// 0-based index among the target cell's own query statements.
    pub statement_index: usize,
    /// Number of distinct `SourceRef`s scanned by this statement.
    pub source_count: usize,
    /// Output column metadata (names, DataScript types, optional Arrow types).
    pub columns: Vec<SchemaColumn>,
    /// Optional resolved `RenderSpec` for `| render` queries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render: Option<RenderSpec>,
    /// Total rows stored for this statement (`<= row_limit`).
    pub rows: usize,
    /// Whether this statement's result was truncated at `row_limit`.
    pub truncated: bool,
    /// Wall-clock execution duration for this statement in milliseconds.
    #[serde(default)]
    pub duration_ms: Option<u64>,
    /// Per-result diagnostics (e.g. `DS4060` truncation info).
    #[serde(default)]
    pub diagnostics: Vec<CellDiagnostic>,
    /// Start index into the frame's flat Arrow IPC chunk list.
    pub batch_chunk_start: usize,
    /// Number of Arrow IPC chunks belonging to this statement result.
    pub batch_chunk_count: usize,
}

/// JSON metadata header stored at the front of a `DSCACHE1` binary frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedCellMeta {
    /// Schema version ([`OUTPUT_CACHE_SCHEMA_VERSION`]).
    #[serde(default = "default_schema_version")]
    pub version: u32,
    /// Workspace-relative POSIX path of the `.dsnb` notebook or `.ds` script.
    pub path: String,
    /// 64-char lowercase hex SHA-256 of the cell's run fingerprint (`upstream lets + own text`).
    pub fingerprint_hash: String,
    /// 0-based cell index at the time the output was cached (used only to disambiguate identical
    /// cells).
    pub cell_index: usize,
    /// Optional list of all live cell indices in this document currently sharing
    /// `fingerprint_hash`. When present, writing this entry prunes obsolete shifted-index entries
    /// for the same `(path, fingerprint_hash)` whose index is no longer live.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_cell_indices: Option<Vec<usize>>,
    /// Timestamp when this output was cached (Unix epoch milliseconds).
    pub cached_at_ms: u64,
    /// Execution mode used to produce this output (`"cell"`, `"statement"`, or `"bindings"`).
    pub mode: RunMode,
    /// Target query statement index when `mode == RunMode::Statement`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement_index: Option<usize>,
    /// Effective `now()` clock used when this cell ran (Unix epoch microseconds, D-015).
    #[serde(default)]
    pub now_micros: Option<i64>,
    /// Effective row limit enforced on this run (D-066).
    pub row_limit: usize,
    /// Total wall-clock run duration in milliseconds.
    #[serde(default)]
    pub duration_ms: Option<u64>,
    /// Number of `let` bindings validated in the target cell.
    #[serde(default)]
    pub bindings_count: usize,
    /// Check-phase non-error diagnostics (e.g. warnings) returned by `done`.
    #[serde(default)]
    pub diagnostics: Vec<CellDiagnostic>,
    /// Per-statement results metadata (empty for `let`-only validated cells).
    #[serde(default)]
    pub results: Vec<CachedResultMeta>,
}

fn default_schema_version() -> u32 {
    OUTPUT_CACHE_SCHEMA_VERSION
}

/// One cell descriptor in a `POST /api/output-cache/lookup` request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputCacheLookupCell {
    /// 0-based index of this cell in the currently open document (Markdown cells included).
    pub cell_index: usize,
    /// 64-char lowercase hex SHA-256 of the cell's run fingerprint.
    pub fingerprint_hash: String,
}

/// Request body for `POST /api/output-cache/lookup`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputCacheLookupRequest {
    /// Workspace-relative POSIX path of the opened `.dsnb` notebook or `.ds` script.
    pub path: String,
    /// DataScript cells to hydrate from the local output cache.
    pub cells: Vec<OutputCacheLookupCell>,
}

/// Response body for `PUT /api/output-cache`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputCachePutResponse {
    /// Whether the entry was persisted.
    pub stored: bool,
    /// Stable hex identifier of the cached entry.
    pub entry_id: String,
    /// Size of the stored binary frame in bytes.
    pub size_bytes: u64,
}

/// Response body for `DELETE /api/output-cache`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputCacheClearResponse {
    /// Number of cached cell entries removed.
    pub cleared_entries: usize,
    /// Total bytes reclaimed from removed `.dsout` files.
    pub cleared_bytes: u64,
}

/// Query parameters for `DELETE /api/output-cache`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutputCacheClearQuery {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    fingerprint_hash: Option<String>,
    #[serde(default)]
    cell_index: Option<usize>,
}

/// Errors produced while validating, encoding, decoding, or storing output cache entries.
#[derive(Debug)]
pub enum OutputCacheError {
    /// Malformed request, invalid binary frame, bad hash, or invalid workspace path.
    Invalid(String),
    /// Workspace path attempted traversal or prefix escape.
    Forbidden(String),
    /// Entry exceeds `max_entry_bytes` or `max_bytes`.
    TooLarge(String),
    /// Cache directory is unavailable or an underlying filesystem error occurred.
    Io(io::Error),
}

impl std::fmt::Display for OutputCacheError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OutputCacheError::Invalid(msg)
            | OutputCacheError::Forbidden(msg)
            | OutputCacheError::TooLarge(msg) => f.write_str(msg),
            OutputCacheError::Io(err) => write!(f, "output cache I/O error: {err}"),
        }
    }
}

impl std::error::Error for OutputCacheError {}

impl From<PathError> for OutputCacheError {
    fn from(err: PathError) -> Self {
        match err {
            PathError::Invalid(msg)
            | PathError::NotFound(msg)
            | PathError::AlreadyExists(msg)
            | PathError::Unsupported(msg) => OutputCacheError::Invalid(msg),
            PathError::Forbidden(msg) => OutputCacheError::Forbidden(msg),
            PathError::Io(e) => OutputCacheError::Io(e),
        }
    }
}

impl OutputCacheError {
    pub(crate) fn into_response(self) -> Response {
        match self {
            OutputCacheError::Invalid(msg) => {
                (StatusCode::BAD_REQUEST, Json(ApiError::new(msg))).into_response()
            }
            OutputCacheError::Forbidden(msg) => {
                (StatusCode::FORBIDDEN, Json(ApiError::new(msg))).into_response()
            }
            OutputCacheError::TooLarge(msg) => {
                (StatusCode::PAYLOAD_TOO_LARGE, Json(ApiError::new(msg))).into_response()
            }
            OutputCacheError::Io(err) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(ApiError::new(format!("output cache unavailable: {err}"))),
            )
                .into_response(),
        }
    }
}

/// Encodes a [`CachedCellMeta`] and its Arrow IPC stream chunks into a `DSCACHE1` binary frame.
pub fn encode_cached_cell_frame(
    meta: &CachedCellMeta,
    chunks: &[&[u8]],
) -> Result<Vec<u8>, OutputCacheError> {
    validate_result_chunk_ranges(&meta.results, chunks.len())?;

    let meta_bytes = serde_json::to_vec(meta)
        .map_err(|e| OutputCacheError::Invalid(format!("failed to serialize cache meta: {e}")))?;
    let meta_len = u32::try_from(meta_bytes.len())
        .map_err(|_| OutputCacheError::TooLarge("cache metadata exceeds u32 length".into()))?;
    let chunk_count = u32::try_from(chunks.len())
        .map_err(|_| OutputCacheError::TooLarge("too many Arrow IPC chunks".into()))?;

    let total_chunks_len: usize = chunks.iter().map(|c| 4 + c.len()).sum();
    let mut out = Vec::with_capacity(8 + 4 + meta_bytes.len() + 4 + total_chunks_len);
    out.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
    out.extend_from_slice(&meta_len.to_be_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(&chunk_count.to_be_bytes());
    for chunk in chunks {
        let len = u32::try_from(chunk.len())
            .map_err(|_| OutputCacheError::TooLarge("Arrow IPC chunk exceeds u32 length".into()))?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(chunk);
    }
    Ok(out)
}

/// Decodes and validates a `DSCACHE1` binary frame into its [`CachedCellMeta`] and Arrow IPC
/// chunks.
pub fn decode_cached_cell_frame(
    bytes: &[u8],
) -> Result<(CachedCellMeta, Vec<Vec<u8>>), OutputCacheError> {
    let (meta, chunk_ranges) = parse_cached_cell_frame_header(bytes)?;
    let mut chunks = Vec::with_capacity(chunk_ranges.len());
    for (start, end) in chunk_ranges {
        chunks.push(bytes[start..end].to_vec());
    }
    Ok((meta, chunks))
}

fn parse_cached_cell_frame_header(
    bytes: &[u8],
) -> Result<(CachedCellMeta, Vec<(usize, usize)>), OutputCacheError> {
    if bytes.len() < 16 {
        return Err(OutputCacheError::Invalid(
            "cached cell frame is truncated".into(),
        ));
    }
    if &bytes[0..8] != OUTPUT_CACHE_ENTRY_MAGIC {
        return Err(OutputCacheError::Invalid(
            "cached cell frame has an invalid magic header".into(),
        ));
    }
    let meta_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    let meta_end = 12usize
        .checked_add(meta_len)
        .ok_or_else(|| OutputCacheError::Invalid("cache metadata length overflow".into()))?;
    let count_end = meta_end
        .checked_add(4)
        .ok_or_else(|| OutputCacheError::Invalid("cache metadata length overflow".into()))?;
    if count_end > bytes.len() {
        return Err(OutputCacheError::Invalid(
            "cache metadata length exceeds frame size".into(),
        ));
    }

    let meta: CachedCellMeta = serde_json::from_slice(&bytes[12..meta_end])
        .map_err(|e| OutputCacheError::Invalid(format!("invalid cache metadata JSON: {e}")))?;
    if meta.version != OUTPUT_CACHE_SCHEMA_VERSION {
        return Err(OutputCacheError::Invalid(format!(
            "unsupported output cache schema version {}",
            meta.version
        )));
    }

    let chunk_count = u32::from_be_bytes([
        bytes[meta_end],
        bytes[meta_end + 1],
        bytes[meta_end + 2],
        bytes[meta_end + 3],
    ]) as usize;

    // Each chunk takes at least 4 length bytes, so prevent huge pre-allocations from corrupt counts.
    let remaining_after_count = bytes.len() - (meta_end + 4);
    if chunk_count > remaining_after_count / 4 {
        return Err(OutputCacheError::Invalid(
            "chunk count exceeds remaining frame bytes".into(),
        ));
    }

    let mut cursor = meta_end + 4;
    let mut ranges = Vec::with_capacity(chunk_count);
    for _ in 0..chunk_count {
        if cursor + 4 > bytes.len() {
            return Err(OutputCacheError::Invalid(
                "truncated chunk length in cached cell frame".into(),
            ));
        }
        let chunk_len = u32::from_be_bytes([
            bytes[cursor],
            bytes[cursor + 1],
            bytes[cursor + 2],
            bytes[cursor + 3],
        ]) as usize;
        cursor += 4;
        let chunk_end = cursor
            .checked_add(chunk_len)
            .ok_or_else(|| OutputCacheError::Invalid("chunk length overflow".into()))?;
        if chunk_end > bytes.len() {
            return Err(OutputCacheError::Invalid(
                "chunk length exceeds cached cell frame size".into(),
            ));
        }
        ranges.push((cursor, chunk_end));
        cursor = chunk_end;
    }

    if cursor != bytes.len() {
        return Err(OutputCacheError::Invalid(
            "unexpected trailing bytes in cached cell frame".into(),
        ));
    }

    validate_result_chunk_ranges(&meta.results, ranges.len())?;
    Ok((meta, ranges))
}

fn validate_result_chunk_ranges(
    results: &[CachedResultMeta],
    chunk_count: usize,
) -> Result<(), OutputCacheError> {
    for result in results {
        let end = result
            .batch_chunk_start
            .checked_add(result.batch_chunk_count)
            .ok_or_else(|| OutputCacheError::Invalid("batch chunk range overflow".into()))?;
        if end > chunk_count {
            return Err(OutputCacheError::Invalid(format!(
                "result {} references chunks {}..{} but frame only has {} chunks",
                result.statement_index, result.batch_chunk_start, end, chunk_count
            )));
        }
    }
    Ok(())
}

/// Encodes matched `(cell_index, DSCACHE1 payload)` pairs into a `DSBATCH1` binary response.
pub fn encode_lookup_batch_frame(
    entries: &[(usize, Vec<u8>)],
) -> Result<Vec<u8>, OutputCacheError> {
    let count = u32::try_from(entries.len())
        .map_err(|_| OutputCacheError::TooLarge("too many matched cache entries".into()))?;
    let total_payload: usize = entries.iter().map(|(_, p)| 8 + p.len()).sum();
    let mut out = Vec::with_capacity(12 + total_payload);
    out.extend_from_slice(OUTPUT_CACHE_BATCH_MAGIC);
    out.extend_from_slice(&count.to_be_bytes());
    for (cell_index, payload) in entries {
        let idx = u32::try_from(*cell_index)
            .map_err(|_| OutputCacheError::Invalid("cell index exceeds u32".into()))?;
        let len = u32::try_from(payload.len())
            .map_err(|_| OutputCacheError::TooLarge("cached entry exceeds u32 length".into()))?;
        out.extend_from_slice(&idx.to_be_bytes());
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(payload);
    }
    Ok(out)
}

/// Decodes a `DSBATCH1` binary response back into `(cell_index, DSCACHE1 payload)` pairs.
pub fn decode_lookup_batch_frame(bytes: &[u8]) -> Result<Vec<(usize, Vec<u8>)>, OutputCacheError> {
    if bytes.len() < 12 {
        return Err(OutputCacheError::Invalid(
            "lookup batch frame is truncated".into(),
        ));
    }
    if &bytes[0..8] != OUTPUT_CACHE_BATCH_MAGIC {
        return Err(OutputCacheError::Invalid(
            "lookup batch frame has an invalid magic header".into(),
        ));
    }
    let count = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    if count > (bytes.len() - 12) / 8 {
        return Err(OutputCacheError::Invalid(
            "entry count exceeds lookup batch frame bytes".into(),
        ));
    }

    let mut cursor = 12;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if cursor + 8 > bytes.len() {
            return Err(OutputCacheError::Invalid(
                "truncated entry header in lookup batch frame".into(),
            ));
        }
        let cell_index = u32::from_be_bytes([
            bytes[cursor],
            bytes[cursor + 1],
            bytes[cursor + 2],
            bytes[cursor + 3],
        ]) as usize;
        let payload_len = u32::from_be_bytes([
            bytes[cursor + 4],
            bytes[cursor + 5],
            bytes[cursor + 6],
            bytes[cursor + 7],
        ]) as usize;
        cursor += 8;
        let end = cursor
            .checked_add(payload_len)
            .ok_or_else(|| OutputCacheError::Invalid("lookup entry length overflow".into()))?;
        if end > bytes.len() {
            return Err(OutputCacheError::Invalid(
                "lookup entry payload exceeds batch frame size".into(),
            ));
        }
        out.push((cell_index, bytes[cursor..end].to_vec()));
        cursor = end;
    }

    if cursor != bytes.len() {
        return Err(OutputCacheError::Invalid(
            "unexpected trailing bytes in lookup batch frame".into(),
        ));
    }
    Ok(out)
}

/// Validates that `hash` is a 64-character lowercase hex SHA-256 digest.
pub(crate) fn validate_fingerprint_hash(hash: &str) -> Result<(), OutputCacheError> {
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(OutputCacheError::Invalid(
            "`fingerprintHash` must be a 64-character lowercase hex SHA-256 digest".into(),
        ));
    }
    Ok(())
}

/// Candidate cached entry metadata passed to [`match_cells_to_cached_entries`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedEntryCandidate {
    pub entry_id: String,
    pub fingerprint_hash: String,
    pub cell_index: usize,
    pub access_seq: u64,
}

/// Matches currently open document cells against cached entries for the same `(workspace, path)`.
///
/// Keying is by `fingerprint_hash`, using `cell_index` only to disambiguate duplicate identical
/// cells:
/// - Unique fingerprints match regardless of how far the cell shifted (insert/delete/reorder).
/// - When the number of live cells and cached entries for a fingerprint are equal, pairing
///   preserves document order (so inserting or deleting cells above duplicate identical cells keeps
///   each duplicate's own cached output rather than swapping them).
/// - When counts differ (e.g. only one of two identical cells was run, or one duplicate was
///   deleted/duplicated), exact `cell_index` matches pair first; remaining items pair in order if
///   remaining counts match, or else by minimum `|live_index - cached_index|` (tie-breaking by
///   higher `access_seq`, then smaller indices).
pub fn match_cells_to_cached_entries(
    requested: &[OutputCacheLookupCell],
    candidates: &[CachedEntryCandidate],
) -> Vec<(usize, String)> {
    let mut live_by_fp: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for cell in requested {
        live_by_fp
            .entry(cell.fingerprint_hash.as_str())
            .or_default()
            .push(cell.cell_index);
    }

    let mut cached_by_fp: HashMap<&str, Vec<&CachedEntryCandidate>> = HashMap::new();
    for cand in candidates {
        if live_by_fp.contains_key(cand.fingerprint_hash.as_str()) {
            cached_by_fp
                .entry(cand.fingerprint_hash.as_str())
                .or_default()
                .push(cand);
        }
    }

    let mut matches: Vec<(usize, String)> = Vec::new();

    for (fp, mut live_indices) in live_by_fp {
        let Some(mut cached) = cached_by_fp.remove(fp) else {
            continue;
        };
        live_indices.sort_unstable();
        live_indices.dedup();
        cached.sort_by(|a, b| {
            a.cell_index
                .cmp(&b.cell_index)
                .then_with(|| b.access_seq.cmp(&a.access_seq))
                .then_with(|| a.entry_id.cmp(&b.entry_id))
        });

        if live_indices.len() == cached.len() {
            for (live_idx, cand) in live_indices.into_iter().zip(cached) {
                matches.push((live_idx, cand.entry_id.clone()));
            }
            continue;
        }

        // Counts differ: pair exact `cell_index` matches first so an untouched duplicate stays
        // pinned to its exact cell rather than jumping onto an unrun identical sibling.
        let mut unmatched_live: Vec<usize> = Vec::new();
        let mut used_cached = vec![false; cached.len()];

        for live_idx in live_indices {
            if let Some(pos) = cached
                .iter()
                .enumerate()
                .find(|(i, c)| !used_cached[*i] && c.cell_index == live_idx)
                .map(|(i, _)| i)
            {
                used_cached[pos] = true;
                matches.push((live_idx, cached[pos].entry_id.clone()));
            } else {
                unmatched_live.push(live_idx);
            }
        }

        let mut unmatched_cached: Vec<&CachedEntryCandidate> = cached
            .into_iter()
            .enumerate()
            .filter_map(|(i, c)| (!used_cached[i]).then_some(c))
            .collect();

        if unmatched_live.len() == unmatched_cached.len() {
            for (live_idx, cand) in unmatched_live.into_iter().zip(unmatched_cached) {
                matches.push((live_idx, cand.entry_id.clone()));
            }
            continue;
        }

        // Greedily pair closest indices until either side is exhausted.
        while !unmatched_live.is_empty() && !unmatched_cached.is_empty() {
            let mut best: Option<(usize, usize, usize, u64, usize, usize)> = None;
            for (li, &live_idx) in unmatched_live.iter().enumerate() {
                for (ci, cand) in unmatched_cached.iter().enumerate() {
                    let dist = live_idx.abs_diff(cand.cell_index);
                    let better = match best {
                        None => true,
                        Some((best_dist, _, _, best_seq, best_live, best_cached)) => {
                            (dist < best_dist)
                                || (dist == best_dist
                                    && (cand.access_seq > best_seq
                                        || (cand.access_seq == best_seq
                                            && (live_idx < best_live
                                                || (live_idx == best_live
                                                    && cand.cell_index < best_cached)))))
                        }
                    };
                    if better {
                        best = Some((dist, li, ci, cand.access_seq, live_idx, cand.cell_index));
                    }
                }
            }
            let Some((_, li, ci, _, live_idx, _)) = best else {
                break;
            };
            let cand = unmatched_cached.remove(ci);
            unmatched_live.remove(li);
            matches.push((live_idx, cand.entry_id.clone()));
        }
    }

    matches.sort_by_key(|(live_idx, _)| *live_idx);
    matches
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheIndexEntry {
    entry_id: String,
    workspace_hash: String,
    path: String,
    fingerprint_hash: String,
    cell_index: usize,
    size_bytes: u64,
    access_seq: u64,
    last_accessed_ms: u64,
    cached_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheIndexFile {
    #[serde(default = "default_schema_version")]
    version: u32,
    #[serde(default)]
    next_seq: u64,
    #[serde(default)]
    entries: Vec<CacheIndexEntry>,
}

/// Thread-safe, atomic LRU cache store under `<cache_dir>/v<schema_version>/` (defaults to
/// `dirs::cache_dir()/datascript/ui/v1`).
#[derive(Debug)]
pub struct OutputCacheStore {
    root: PathBuf,
    workspace_hash: String,
    cache_dir: Option<PathBuf>,
    config: OutputCacheConfig,
    lock: Mutex<()>,
}

impl OutputCacheStore {
    /// Creates an output cache store for canonical workspace `root`.
    ///
    /// Cache files live inside a schema-versioned subdirectory (`v1`) under `cache_dir_override`
    /// when `Some`, or under `<dirs::cache_dir()>/datascript/ui/v1` otherwise, so incompatible
    /// versions of `ds` never collide or wipe each other's cache.
    pub fn new(
        root: PathBuf,
        cache_dir_override: Option<PathBuf>,
        config: OutputCacheConfig,
    ) -> Self {
        let workspace_hash = sha256_hex(root.to_string_lossy().as_bytes());
        let base_dir = cache_dir_override
            .or_else(|| dirs::cache_dir().map(|d| d.join("datascript").join("ui")));
        let cache_dir = base_dir.map(|d| d.join(format!("v{OUTPUT_CACHE_SCHEMA_VERSION}")));
        OutputCacheStore {
            root,
            workspace_hash,
            cache_dir,
            config,
            lock: Mutex::new(()),
        }
    }

    /// Returns whether a cache directory is configured on this host.
    pub fn is_available(&self) -> bool {
        self.cache_dir.is_some()
    }

    /// Returns the resolved cache directory path, if any.
    #[cfg(test)]
    fn cache_dir(&self) -> Option<&Path> {
        self.cache_dir.as_deref()
    }

    /// Validates and persists a `DSCACHE1` binary payload, enforcing per-entry and LRU limits.
    pub fn put(&self, raw_payload: &[u8]) -> Result<OutputCachePutResponse, OutputCacheError> {
        let size_bytes = raw_payload.len() as u64;
        if self.config.max_entries == 0 || self.config.max_bytes == 0 {
            return Err(OutputCacheError::TooLarge(
                "local output cache capacity is set to 0".into(),
            ));
        }
        if raw_payload.len() > self.config.max_entry_bytes {
            return Err(OutputCacheError::TooLarge(format!(
                "cached cell output ({} bytes) exceeds the {} byte per-entry limit",
                raw_payload.len(),
                self.config.max_entry_bytes
            )));
        }
        if size_bytes > self.config.max_bytes {
            return Err(OutputCacheError::TooLarge(format!(
                "cached cell output ({} bytes) exceeds the {} byte total cache budget",
                raw_payload.len(),
                self.config.max_bytes
            )));
        }

        let (meta, _) = parse_cached_cell_frame_header(raw_payload)?;
        validate_fingerprint_hash(&meta.fingerprint_hash)?;
        let resolved = parse_workspace_path(&self.root, &meta.path, false)?;
        let norm_path = resolved.rel_posix;

        let Some(cache_dir) = self.cache_dir.as_deref() else {
            return Err(OutputCacheError::Io(io::Error::new(
                io::ErrorKind::NotFound,
                "no OS cache directory is available",
            )));
        };

        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let entries_dir = cache_dir.join(ENTRIES_DIR_NAME);
        std::fs::create_dir_all(&entries_dir).map_err(OutputCacheError::Io)?;
        let _file_lock = acquire_cache_file_lock(cache_dir).map_err(OutputCacheError::Io)?;

        let entry_id = compute_entry_id(
            &self.workspace_hash,
            &norm_path,
            &meta.fingerprint_hash,
            meta.cell_index,
        );
        let entry_path = entry_file_path(cache_dir, &entry_id);

        let index_path = cache_dir.join(INDEX_FILE_NAME);
        let (mut index, reset_orphans) =
            load_index_or_reset(&index_path).map_err(OutputCacheError::Io)?;

        // Stage the payload in a synced temp file inside `entries_dir` first, commit `index.json`,
        // and only then rename the temp file into `entry_path`. If `write_index_atomic` fails
        // (e.g. ENOSPC), the temp file is auto-removed on drop and any pre-existing `entry_path`
        // and `index.json` stay completely consistent.
        let staged_entry =
            stage_bytes_in_dir(&entries_dir, raw_payload).map_err(OutputCacheError::Io)?;

        let now_ms = unix_now_ms();
        index.next_seq = index.next_seq.saturating_add(1);
        let seq = index.next_seq;

        // Replace any prior entry with the same `entry_id`.
        index.entries.retain(|e| e.entry_id != entry_id);

        // If the client reported the live indices currently sharing this fingerprint, prune any
        // obsolete shifted-index entries for the same `(workspace, path, fingerprint)` so
        // inserting/reordering cells doesn't leave orphaned duplicates behind. Unlink files only
        // after `write_index_atomic` commits.
        let mut to_unlink = Vec::new();
        if let Some(active) = meta.active_cell_indices.as_ref().filter(|v| !v.is_empty()) {
            let active_set: HashSet<usize> = active.iter().copied().collect();
            index.entries.retain(|e| {
                let is_obsolete_sibling = e.workspace_hash == self.workspace_hash
                    && e.path == norm_path
                    && e.fingerprint_hash == meta.fingerprint_hash
                    && !active_set.contains(&e.cell_index);
                if is_obsolete_sibling {
                    to_unlink.push(e.entry_id.clone());
                    false
                } else {
                    true
                }
            });
        }

        index.entries.push(CacheIndexEntry {
            entry_id: entry_id.clone(),
            workspace_hash: self.workspace_hash.clone(),
            path: norm_path,
            fingerprint_hash: meta.fingerprint_hash,
            cell_index: meta.cell_index,
            size_bytes,
            access_seq: seq,
            last_accessed_ms: now_ms,
            cached_at_ms: meta.cached_at_ms,
        });

        let evicted_ids = evict_lru(
            &mut index,
            self.config.max_bytes,
            self.config.max_entries,
            Some(&entry_id),
        );
        to_unlink.extend(evicted_ids);

        write_index_atomic(&index_path, &index).map_err(OutputCacheError::Io)?;
        staged_entry
            .persist(&entry_path)
            .map_err(|e| OutputCacheError::Io(e.error))?;

        // Index and entry commit succeeded: now unlink obsolete siblings, evicted entries, and (if
        // we recovered from a corrupt index) orphaned `.dsout` files.
        for old_id in to_unlink {
            if old_id != entry_id {
                remove_file_if_exists(&entry_file_path(cache_dir, &old_id));
            }
        }
        if reset_orphans {
            let live_ids: HashSet<String> =
                index.entries.iter().map(|e| e.entry_id.clone()).collect();
            cleanup_orphaned_entry_files(&entries_dir, &live_ids);
        }

        Ok(OutputCachePutResponse {
            stored: true,
            entry_id,
            size_bytes,
        })
    }

    /// Looks up cached entries for `(self.root, path)` matching `cells`, bumping LRU access order
    /// for hits and gracefully ignoring missing or corrupt files.
    pub fn lookup(
        &self,
        path: &str,
        cells: &[OutputCacheLookupCell],
    ) -> Result<Vec<(usize, Vec<u8>)>, OutputCacheError> {
        let resolved = parse_workspace_path(&self.root, path, false)?;
        let norm_path = resolved.rel_posix;
        let mut seen_cell_indices = HashSet::with_capacity(cells.len());
        for cell in cells {
            validate_fingerprint_hash(&cell.fingerprint_hash)?;
            if !seen_cell_indices.insert(cell.cell_index) {
                return Err(OutputCacheError::Invalid(format!(
                    "duplicate `cellIndex` {} in output cache lookup request",
                    cell.cell_index
                )));
            }
        }
        if cells.is_empty() {
            return Ok(Vec::new());
        }

        let Some(cache_dir) = self.cache_dir.as_deref() else {
            return Ok(Vec::new());
        };
        if !cache_dir.is_dir() {
            return Ok(Vec::new());
        }

        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        // Acquire the cross-process lock when possible; on a read-only cache dir, fall back to
        // unlocked read-only lookup and skip persisting LRU updates.
        let file_lock = acquire_cache_file_lock(cache_dir).ok();

        let index_path = cache_dir.join(INDEX_FILE_NAME);
        let mut index = match read_index_file(&index_path) {
            Ok(idx) => idx,
            Err(_) => return Ok(Vec::new()),
        };

        let candidates: Vec<CachedEntryCandidate> = index
            .entries
            .iter()
            .filter(|e| e.workspace_hash == self.workspace_hash && e.path == norm_path)
            .map(|e| CachedEntryCandidate {
                entry_id: e.entry_id.clone(),
                fingerprint_hash: e.fingerprint_hash.clone(),
                cell_index: e.cell_index,
                access_seq: e.access_seq,
            })
            .collect();

        if candidates.is_empty() {
            return Ok(Vec::new());
        }

        let matched_ids = match_cells_to_cached_entries(cells, &candidates);
        if matched_ids.is_empty() {
            return Ok(Vec::new());
        }

        let now_ms = unix_now_ms();
        let indexed_sizes: HashMap<&str, u64> = index
            .entries
            .iter()
            .map(|e| (e.entry_id.as_str(), e.size_bytes))
            .collect();
        let mut results: Vec<(usize, Vec<u8>)> = Vec::with_capacity(matched_ids.len());
        let mut hit_ids: HashSet<String> = HashSet::new();
        let mut corrupt_ids: HashSet<String> = HashSet::new();
        // Account for the 12-byte `DSBATCH1` header plus 8 bytes per entry (`cell_index` + `len`).
        let mut response_bytes: usize = 12;
        let max_response_bytes = self.config.max_lookup_response_bytes;

        for (live_cell_index, entry_id) in matched_ids {
            if let Some(&indexed_len) = indexed_sizes.get(entry_id.as_str()) {
                let estimated_wire = usize::try_from(indexed_len)
                    .unwrap_or(usize::MAX)
                    .saturating_add(8);
                if response_bytes.saturating_add(estimated_wire) > max_response_bytes {
                    continue;
                }
            }
            let entry_path = entry_file_path(cache_dir, &entry_id);
            match std::fs::read(&entry_path) {
                Ok(bytes) => {
                    let wire_bytes = bytes.len().saturating_add(8);
                    if response_bytes.saturating_add(wire_bytes) > max_response_bytes {
                        continue;
                    }
                    match parse_cached_cell_frame_header(&bytes) {
                        Ok(_) => {
                            response_bytes = response_bytes.saturating_add(wire_bytes);
                            hit_ids.insert(entry_id);
                            results.push((live_cell_index, bytes));
                        }
                        Err(_) => {
                            corrupt_ids.insert(entry_id);
                        }
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    corrupt_ids.insert(entry_id);
                }
                Err(_) => {
                    // Transient I/O error (e.g. EACCES, EMFILE, sharing violation): skip this
                    // entry without pruning it from `index.json` or deleting its `.dsout` file.
                }
            }
        }

        if file_lock.is_some() {
            let mut dirty = false;
            if !corrupt_ids.is_empty() {
                index.entries.retain(|e| !corrupt_ids.contains(&e.entry_id));
                dirty = true;
            }
            if !hit_ids.is_empty() {
                for entry in &mut index.entries {
                    if hit_ids.contains(&entry.entry_id) {
                        index.next_seq = index.next_seq.saturating_add(1);
                        entry.access_seq = index.next_seq;
                        entry.last_accessed_ms = now_ms;
                        dirty = true;
                    }
                }
            }
            if dirty && write_index_atomic(&index_path, &index).is_ok() {
                for corrupt_id in corrupt_ids {
                    remove_file_if_exists(&entry_file_path(cache_dir, &corrupt_id));
                }
            }
        }

        Ok(results)
    }

    /// Clears cached entries for this workspace root, optionally narrowed to one `path` or one
    /// `(path, fingerprint_hash, cell_index)` entry.
    pub fn clear(
        &self,
        path: Option<&str>,
        fingerprint_hash: Option<&str>,
        cell_index: Option<usize>,
    ) -> Result<OutputCacheClearResponse, OutputCacheError> {
        let norm_path = match path {
            Some(p) => Some(parse_workspace_path(&self.root, p, false)?.rel_posix),
            None => None,
        };
        if let Some(hash) = fingerprint_hash {
            validate_fingerprint_hash(hash)?;
        }
        if (fingerprint_hash.is_some() || cell_index.is_some()) && norm_path.is_none() {
            return Err(OutputCacheError::Invalid(
                "`path` is required when filtering cache clear by `fingerprintHash` or `cellIndex`"
                    .into(),
            ));
        }

        let Some(cache_dir) = self.cache_dir.as_deref() else {
            return Ok(OutputCacheClearResponse {
                cleared_entries: 0,
                cleared_bytes: 0,
            });
        };
        if !cache_dir.is_dir() {
            return Ok(OutputCacheClearResponse {
                cleared_entries: 0,
                cleared_bytes: 0,
            });
        }

        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let _file_lock = acquire_cache_file_lock(cache_dir).map_err(OutputCacheError::Io)?;
        let index_path = cache_dir.join(INDEX_FILE_NAME);
        let mut index = match read_index_file(&index_path) {
            Ok(idx) => idx,
            Err(IndexReadError::NotFound) => {
                return Ok(OutputCacheClearResponse {
                    cleared_entries: 0,
                    cleared_bytes: 0,
                });
            }
            Err(IndexReadError::Corrupt) => {
                // Corrupt index: reset cleanly on full workspace clear.
                if norm_path.is_none() {
                    remove_file_if_exists(&index_path);
                    cleanup_orphaned_entry_files(
                        &cache_dir.join(ENTRIES_DIR_NAME),
                        &HashSet::new(),
                    );
                }
                return Ok(OutputCacheClearResponse {
                    cleared_entries: 0,
                    cleared_bytes: 0,
                });
            }
            Err(IndexReadError::UnsupportedVersion(version)) => {
                return Err(OutputCacheError::Io(io::Error::new(
                    io::ErrorKind::Unsupported,
                    format!("unsupported output cache index version {version}"),
                )));
            }
            Err(IndexReadError::Io(err)) => return Err(OutputCacheError::Io(err)),
        };

        let mut removed = Vec::new();
        index.entries.retain(|e| {
            let matches_workspace = e.workspace_hash == self.workspace_hash;
            let matches_path = norm_path.as_deref().is_none_or(|p| e.path == p);
            let matches_fp = fingerprint_hash.is_none_or(|fp| e.fingerprint_hash == fp);
            let matches_idx = cell_index.is_none_or(|idx| e.cell_index == idx);
            if matches_workspace && matches_path && matches_fp && matches_idx {
                removed.push((e.entry_id.clone(), e.size_bytes));
                false
            } else {
                true
            }
        });

        let cleared_entries = removed.len();
        let cleared_bytes: u64 = removed.iter().map(|(_, sz)| *sz).sum();

        if cleared_entries > 0 {
            write_index_atomic(&index_path, &index).map_err(OutputCacheError::Io)?;
            for (entry_id, _) in removed {
                remove_file_if_exists(&entry_file_path(cache_dir, &entry_id));
            }
        }

        Ok(OutputCacheClearResponse {
            cleared_entries,
            cleared_bytes,
        })
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn compute_entry_id(
    workspace_hash: &str,
    norm_path: &str,
    fingerprint_hash: &str,
    cell_index: usize,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(workspace_hash.as_bytes());
    hasher.update(b"\0");
    hasher.update(norm_path.as_bytes());
    hasher.update(b"\0");
    hasher.update(fingerprint_hash.as_bytes());
    hasher.update(b"\0");
    hasher.update(cell_index.to_string().as_bytes());
    hex::encode(hasher.finalize())
}

fn entry_file_path(cache_dir: &Path, entry_id: &str) -> PathBuf {
    cache_dir
        .join(ENTRIES_DIR_NAME)
        .join(format!("{entry_id}.dsout"))
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[derive(Debug)]
enum IndexReadError {
    NotFound,
    Corrupt,
    UnsupportedVersion(u32),
    Io(io::Error),
}

fn read_index_file(path: &Path) -> Result<CacheIndexFile, IndexReadError> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(IndexReadError::NotFound),
        Err(err) => return Err(IndexReadError::Io(err)),
    };
    let index: CacheIndexFile =
        serde_json::from_slice(&bytes).map_err(|_| IndexReadError::Corrupt)?;
    if index.version != OUTPUT_CACHE_SCHEMA_VERSION {
        return Err(IndexReadError::UnsupportedVersion(index.version));
    }
    Ok(index)
}

fn acquire_cache_file_lock(cache_dir: &Path) -> io::Result<std::fs::File> {
    let lock_path = cache_dir.join(LOCK_FILE_NAME);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    file.lock()?;
    Ok(file)
}

fn load_index_or_reset(path: &Path) -> io::Result<(CacheIndexFile, bool)> {
    match read_index_file(path) {
        Ok(idx) => Ok((idx, false)),
        Err(IndexReadError::NotFound) => Ok((
            CacheIndexFile {
                version: OUTPUT_CACHE_SCHEMA_VERSION,
                next_seq: 0,
                entries: Vec::new(),
            },
            false,
        )),
        Err(IndexReadError::Corrupt) => Ok((
            CacheIndexFile {
                version: OUTPUT_CACHE_SCHEMA_VERSION,
                next_seq: 0,
                entries: Vec::new(),
            },
            true,
        )),
        Err(IndexReadError::UnsupportedVersion(version)) => Err(io::Error::new(
            io::ErrorKind::Unsupported,
            format!("unsupported output cache index version {version}"),
        )),
        Err(IndexReadError::Io(err)) => Err(err),
    }
}

fn evict_lru(
    index: &mut CacheIndexFile,
    max_bytes: u64,
    max_entries: usize,
    protected_entry_id: Option<&str>,
) -> Vec<String> {
    let mut total_bytes: u64 = index
        .entries
        .iter()
        .fold(0u64, |acc, e| acc.saturating_add(e.size_bytes));
    let mut evicted = Vec::new();

    while index.entries.len() > max_entries || total_bytes > max_bytes {
        let victim_pos = index
            .entries
            .iter()
            .enumerate()
            .filter(|(_, e)| protected_entry_id != Some(e.entry_id.as_str()))
            .min_by_key(|(_, e)| (e.access_seq, e.last_accessed_ms))
            .map(|(i, _)| i);

        let Some(pos) = victim_pos else {
            break;
        };
        let victim = index.entries.swap_remove(pos);
        total_bytes = total_bytes.saturating_sub(victim.size_bytes);
        evicted.push(victim.entry_id);
    }
    evicted
}

fn cleanup_orphaned_entry_files(entries_dir: &Path, live_ids: &HashSet<String>) {
    let Ok(read_dir) = std::fs::read_dir(entries_dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("dsout") {
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !live_ids.contains(stem) {
            remove_file_if_exists(&path);
        }
    }
}

fn remove_file_if_exists(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn write_index_atomic(path: &Path, index: &CacheIndexFile) -> io::Result<()> {
    let mut json = serde_json::to_vec_pretty(index).map_err(io::Error::other)?;
    json.push(b'\n');
    write_bytes_atomic(path, &json)
}

fn stage_bytes_in_dir(dir: &Path, bytes: &[u8]) -> io::Result<tempfile::NamedTempFile> {
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "cache path has no parent"))?;
    let tmp = stage_bytes_in_dir(parent, bytes)?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Thin axum HTTP handlers
// ---------------------------------------------------------------------------

/// `PUT /api/output-cache` — persists one `DSCACHE1` binary cell output frame.
pub(crate) async fn put_output_cache(
    State(state): State<Arc<AppState>>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let bytes = match body {
        Ok(b) => b,
        Err(rejection) => {
            let status = rejection.status();
            let message = if status == StatusCode::PAYLOAD_TOO_LARGE {
                format!(
                    "cached cell output exceeds the {} MiB limit",
                    MAX_CACHE_ENTRY_BYTES / (1024 * 1024)
                )
            } else {
                rejection.body_text()
            };
            return (status, Json(ApiError::new(message))).into_response();
        }
    };

    let store = Arc::clone(&state.output_cache);
    let result = tokio::task::spawn_blocking(move || store.put(&bytes)).await;
    match result {
        Ok(Ok(resp)) => (StatusCode::OK, Json(resp)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError::new(format!("output cache task failed: {err}"))),
        )
            .into_response(),
    }
}

/// `POST /api/output-cache/lookup` — looks up cached outputs for a notebook/script's cells and
/// returns a `DSBATCH1` binary response.
pub(crate) async fn post_output_cache_lookup(
    State(state): State<Arc<AppState>>,
    ApiJson(req): ApiJson<OutputCacheLookupRequest>,
) -> Response {
    let store = Arc::clone(&state.output_cache);
    let result = tokio::task::spawn_blocking(move || {
        let matched = store.lookup(&req.path, &req.cells)?;
        encode_lookup_batch_frame(&matched)
    })
    .await;

    match result {
        Ok(Ok(frame)) => (
            StatusCode::OK,
            [(
                CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            )],
            frame,
        )
            .into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError::new(format!("output cache task failed: {err}"))),
        )
            .into_response(),
    }
}

/// `DELETE /api/output-cache` — clears cached outputs for this workspace (or a specific path/cell).
pub(crate) async fn delete_output_cache(
    State(state): State<Arc<AppState>>,
    query: Result<Query<OutputCacheClearQuery>, QueryRejection>,
) -> Response {
    let Query(query) = match query {
        Ok(q) => q,
        Err(rejection) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ApiError::new(rejection.body_text())),
            )
                .into_response();
        }
    };

    let store = Arc::clone(&state.output_cache);
    let result = tokio::task::spawn_blocking(move || {
        store.clear(
            query.path.as_deref(),
            query.fingerprint_hash.as_deref(),
            query.cell_index,
        )
    })
    .await;

    match result {
        Ok(Ok(resp)) => (StatusCode::OK, Json(resp)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError::new(format!("output cache task failed: {err}"))),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fp(tag: &str) -> String {
        sha256_hex(tag.as_bytes())
    }

    fn sample_render_spec() -> RenderSpec {
        serde_json::from_value(serde_json::json!({
            "kind": "columnchart",
            "x": "customer_id",
            "y": ["revenue"],
            "series": [],
            "title": "Revenue",
            "legend": "visible",
            "stacking": "default"
        }))
        .unwrap()
    }

    fn sample_meta(path: &str, fp_hash: &str, cell_index: usize) -> CachedCellMeta {
        CachedCellMeta {
            version: OUTPUT_CACHE_SCHEMA_VERSION,
            path: path.to_string(),
            fingerprint_hash: fp_hash.to_string(),
            cell_index,
            active_cell_indices: None,
            cached_at_ms: 1_700_000_000_000,
            mode: RunMode::Cell,
            statement_index: None,
            now_micros: Some(1_700_000_000_000_000),
            row_limit: 10_000,
            duration_ms: Some(42),
            bindings_count: 0,
            diagnostics: Vec::new(),
            results: vec![CachedResultMeta {
                statement_index: 0,
                source_count: 2,
                columns: vec![
                    SchemaColumn {
                        name: "customer_id".into(),
                        ty: "string".into(),
                        arrow_type: None,
                    },
                    SchemaColumn {
                        name: "revenue".into(),
                        ty: "real".into(),
                        arrow_type: None,
                    },
                ],
                render: Some(sample_render_spec()),
                rows: 3,
                truncated: false,
                duration_ms: Some(41),
                diagnostics: Vec::new(),
                batch_chunk_start: 0,
                batch_chunk_count: 1,
            }],
        }
    }

    #[test]
    fn frame_encode_decode_round_trip_and_corruption_checks() {
        let meta = sample_meta("notebooks/sales.dsnb", &fp("cell-a"), 2);
        let chunk = b"arrow-ipc-placeholder-bytes";
        let frame = encode_cached_cell_frame(&meta, &[chunk]).unwrap();

        let (decoded_meta, decoded_chunks) = decode_cached_cell_frame(&frame).unwrap();
        assert_eq!(decoded_meta, meta);
        assert_eq!(decoded_chunks, vec![chunk.to_vec()]);

        // Batch framing round-trip.
        let batch = encode_lookup_batch_frame(&[(2, frame.clone()), (5, frame.clone())]).unwrap();
        let decoded_batch = decode_lookup_batch_frame(&batch).unwrap();
        assert_eq!(decoded_batch.len(), 2);
        assert_eq!(decoded_batch[0].0, 2);
        assert_eq!(decoded_batch[1].0, 5);
        assert_eq!(decoded_batch[0].1, frame);

        // Corrupt magic and truncated frames fail cleanly.
        let mut bad_magic = frame.clone();
        bad_magic[0] = b'X';
        assert!(matches!(
            decode_cached_cell_frame(&bad_magic),
            Err(OutputCacheError::Invalid(_))
        ));
        assert!(matches!(
            decode_cached_cell_frame(&frame[..10]),
            Err(OutputCacheError::Invalid(_))
        ));
        let mut trailing = frame.clone();
        trailing.push(0);
        assert!(matches!(
            decode_cached_cell_frame(&trailing),
            Err(OutputCacheError::Invalid(_))
        ));
    }

    #[test]
    fn dscache1_and_dsbatch1_decoders_reject_malformed_and_overflow_inputs() {
        let base_meta = sample_meta("notebooks/sales.dsnb", &fp("cell-neg"), 0);
        let chunk = b"ipc-bytes";

        // --- DSCACHE1 negative cases ---
        // 1. Unsupported `meta.version`.
        let mut bad_ver_meta = base_meta.clone();
        bad_ver_meta.version = OUTPUT_CACHE_SCHEMA_VERSION + 1;
        let bad_ver_frame = encode_cached_cell_frame(&bad_ver_meta, &[chunk]).unwrap();
        let err = decode_cached_cell_frame(&bad_ver_frame).unwrap_err();
        assert!(
            matches!(err, OutputCacheError::Invalid(ref m) if m.contains("schema version")),
            "{err:?}"
        );

        // 2. `meta_len` exceeding frame size / u32::MAX overflow.
        let mut bad_meta_len = Vec::new();
        bad_meta_len.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
        bad_meta_len.extend_from_slice(&u32::MAX.to_be_bytes());
        bad_meta_len.extend_from_slice(&[0u8; 8]);
        assert!(matches!(
            decode_cached_cell_frame(&bad_meta_len),
            Err(OutputCacheError::Invalid(_))
        ));

        // 3. Invalid metadata JSON.
        let bad_json = b"{not-json";
        let mut bad_json_frame = Vec::new();
        bad_json_frame.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
        bad_json_frame.extend_from_slice(&(bad_json.len() as u32).to_be_bytes());
        bad_json_frame.extend_from_slice(bad_json);
        bad_json_frame.extend_from_slice(&0u32.to_be_bytes());
        assert!(matches!(
            decode_cached_cell_frame(&bad_json_frame),
            Err(OutputCacheError::Invalid(_))
        ));

        // 4. `chunk_count` overflow (`u32::MAX`) and `chunk_count` exceeding remaining bytes / 4.
        let meta_bytes = serde_json::to_vec(&base_meta).unwrap();
        for bogus_count in [u32::MAX, 100] {
            let mut f = Vec::new();
            f.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
            f.extend_from_slice(&(meta_bytes.len() as u32).to_be_bytes());
            f.extend_from_slice(&meta_bytes);
            f.extend_from_slice(&bogus_count.to_be_bytes());
            f.extend_from_slice(&[0u8; 8]);
            assert!(
                matches!(
                    decode_cached_cell_frame(&f),
                    Err(OutputCacheError::Invalid(ref m)) if m.contains("chunk count")
                ),
                "bogus_count={bogus_count}"
            );
        }

        // 5. Truncated chunk payload (declared length > remaining bytes) and u32::MAX chunk length.
        for bogus_chunk_len in [999u32, u32::MAX] {
            let mut f = Vec::new();
            f.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
            f.extend_from_slice(&(meta_bytes.len() as u32).to_be_bytes());
            f.extend_from_slice(&meta_bytes);
            f.extend_from_slice(&1u32.to_be_bytes());
            f.extend_from_slice(&bogus_chunk_len.to_be_bytes());
            f.extend_from_slice(b"short");
            assert!(
                matches!(
                    decode_cached_cell_frame(&f),
                    Err(OutputCacheError::Invalid(_))
                ),
                "bogus_chunk_len={bogus_chunk_len}"
            );
        }

        // 6. OOB `batch_chunk_start + batch_chunk_count` (and usize::MAX overflow).
        let mut oob_meta = base_meta.clone();
        oob_meta.results[0].batch_chunk_start = 0;
        oob_meta.results[0].batch_chunk_count = 2; // frame only has 1 chunk
        let oob_bytes = serde_json::to_vec(&oob_meta).unwrap();
        let mut oob_frame = Vec::new();
        oob_frame.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
        oob_frame.extend_from_slice(&(oob_bytes.len() as u32).to_be_bytes());
        oob_frame.extend_from_slice(&oob_bytes);
        oob_frame.extend_from_slice(&1u32.to_be_bytes());
        oob_frame.extend_from_slice(&(chunk.len() as u32).to_be_bytes());
        oob_frame.extend_from_slice(chunk);
        assert!(matches!(
            decode_cached_cell_frame(&oob_frame),
            Err(OutputCacheError::Invalid(ref m)) if m.contains("references chunks")
        ));

        let mut overflow_meta = base_meta.clone();
        overflow_meta.results[0].batch_chunk_start = usize::MAX;
        overflow_meta.results[0].batch_chunk_count = 1;
        let overflow_bytes = serde_json::to_vec(&overflow_meta).unwrap();
        let mut overflow_frame = Vec::new();
        overflow_frame.extend_from_slice(OUTPUT_CACHE_ENTRY_MAGIC);
        overflow_frame.extend_from_slice(&(overflow_bytes.len() as u32).to_be_bytes());
        overflow_frame.extend_from_slice(&overflow_bytes);
        overflow_frame.extend_from_slice(&0u32.to_be_bytes());
        assert!(matches!(
            decode_cached_cell_frame(&overflow_frame),
            Err(OutputCacheError::Invalid(ref m)) if m.contains("overflow")
        ));

        // --- DSBATCH1 negative cases ---
        let valid_cell = encode_cached_cell_frame(&base_meta, &[chunk]).unwrap();
        let valid_batch = encode_lookup_batch_frame(&[(0, valid_cell)]).unwrap();

        // 1. Bad magic.
        let mut bad_batch_magic = valid_batch.clone();
        bad_batch_magic[0] = b'Z';
        assert!(matches!(
            decode_lookup_batch_frame(&bad_batch_magic),
            Err(OutputCacheError::Invalid(ref m)) if m.contains("magic")
        ));

        // 2. Truncated header (< 12 bytes) and truncated entry payload.
        assert!(matches!(
            decode_lookup_batch_frame(&valid_batch[..8]),
            Err(OutputCacheError::Invalid(ref m)) if m.contains("truncated")
        ));
        assert!(matches!(
            decode_lookup_batch_frame(&valid_batch[..valid_batch.len() - 1]),
            Err(OutputCacheError::Invalid(_))
        ));

        // 3. Entry-count overflow (`u32::MAX` and `count > (len - 12) / 8`).
        for bogus_entries in [u32::MAX, 10] {
            let mut f = Vec::new();
            f.extend_from_slice(OUTPUT_CACHE_BATCH_MAGIC);
            f.extend_from_slice(&bogus_entries.to_be_bytes());
            f.extend_from_slice(&[0u8; 8]);
            assert!(
                matches!(
                    decode_lookup_batch_frame(&f),
                    Err(OutputCacheError::Invalid(ref m)) if m.contains("entry count")
                ),
                "bogus_entries={bogus_entries}"
            );
        }

        // 4. Entry payload length overflow (`u32::MAX`).
        let mut bad_entry_len = Vec::new();
        bad_entry_len.extend_from_slice(OUTPUT_CACHE_BATCH_MAGIC);
        bad_entry_len.extend_from_slice(&1u32.to_be_bytes());
        bad_entry_len.extend_from_slice(&0u32.to_be_bytes()); // cell_index
        bad_entry_len.extend_from_slice(&u32::MAX.to_be_bytes()); // payload_len
        assert!(matches!(
            decode_lookup_batch_frame(&bad_entry_len),
            Err(OutputCacheError::Invalid(_))
        ));

        // 5. Trailing bytes after valid entries.
        let mut trailing_batch = valid_batch.clone();
        trailing_batch.push(0xAA);
        assert!(matches!(
            decode_lookup_batch_frame(&trailing_batch),
            Err(OutputCacheError::Invalid(ref m)) if m.contains("trailing")
        ));
    }

    #[test]
    fn lru_eviction_by_byte_budget_and_entry_count() {
        let cache_dir = tempfile::tempdir().unwrap();
        let root = PathBuf::from("/workspace-lru");

        let chunk = vec![0xABu8; 400];
        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c1"), 0), &[&chunk]).unwrap();
        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c2"), 1), &[&chunk]).unwrap();
        let f3 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c3"), 2), &[&chunk]).unwrap();
        let single_size = f1.len() as u64;

        // Budget fits two entries, not three.
        let store = OutputCacheStore::new(
            root.clone(),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig {
                max_bytes: single_size * 2 + 64,
                max_entries: 10,
                max_entry_bytes: MAX_CACHE_ENTRY_BYTES,
                ..OutputCacheConfig::default()
            },
        );
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        let r1 = store.put(&f1).unwrap();
        let r2 = store.put(&f2).unwrap();

        // Touch c1 so c2 becomes least-recently-used.
        let hit = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 0,
                    fingerprint_hash: fp("c1"),
                }],
            )
            .unwrap();
        assert_eq!(hit.len(), 1);

        // Inserting c3 must evict c2 (LRU), keeping c1 and c3.
        let _r3 = store.put(&f3).unwrap();
        assert!(entry_file_path(&store_dir, &r1.entry_id).exists());
        assert!(!entry_file_path(&store_dir, &r2.entry_id).exists());

        let after = store
            .lookup(
                "nb.dsnb",
                &[
                    OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 1,
                        fingerprint_hash: fp("c2"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 2,
                        fingerprint_hash: fp("c3"),
                    },
                ],
            )
            .unwrap();
        let indices: Vec<usize> = after.iter().map(|(i, _)| *i).collect();
        assert_eq!(indices, vec![0, 2]);

        // Entry-count cap also evicts LRU even when bytes fit.
        let count_store = OutputCacheStore::new(
            root,
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig {
                max_bytes: 10 * 1024 * 1024,
                max_entries: 1,
                max_entry_bytes: MAX_CACHE_ENTRY_BYTES,
                ..OutputCacheConfig::default()
            },
        );
        count_store.put(&f2).unwrap();
        let remaining = count_store
            .lookup(
                "nb.dsnb",
                &[
                    OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 1,
                        fingerprint_hash: fp("c2"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 2,
                        fingerprint_hash: fp("c3"),
                    },
                ],
            )
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].0, 1);
    }

    #[test]
    fn oversized_entry_rejected_without_evicting_existing_cache() {
        let cache_dir = tempfile::tempdir().unwrap();
        let root = PathBuf::from("/workspace-cap");

        let small =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("small"), 0), &[b"ok"]).unwrap();
        let big_chunk = vec![0x55u8; 2048];
        let big = encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("big"), 1), &[&big_chunk])
            .unwrap();

        let store = OutputCacheStore::new(
            root,
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig {
                max_bytes: 4096,
                max_entries: 10,
                max_entry_bytes: 1024,
                ..OutputCacheConfig::default()
            },
        );
        store.put(&small).unwrap();
        assert!(matches!(
            store.put(&big),
            Err(OutputCacheError::TooLarge(_))
        ));

        // Existing small entry is still intact.
        let hits = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 0,
                    fingerprint_hash: fp("small"),
                }],
            )
            .unwrap();
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn corrupt_index_and_corrupt_entry_degrade_gracefully() {
        let cache_dir = tempfile::tempdir().unwrap();
        let root = PathBuf::from("/workspace-corrupt");
        let store = OutputCacheStore::new(
            root,
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );

        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c1"), 0), &[b"one"]).unwrap();
        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c2"), 1), &[b"two"]).unwrap();
        let r1 = store.put(&f1).unwrap();
        let _r2 = store.put(&f2).unwrap();
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        // Corrupt entry 1's .dsout file; lookup must skip entry 1 and still return entry 2.
        std::fs::write(entry_file_path(&store_dir, &r1.entry_id), b"corrupt").unwrap();
        let hits = store
            .lookup(
                "nb.dsnb",
                &[
                    OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 1,
                        fingerprint_hash: fp("c2"),
                    },
                ],
            )
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, 1);

        // Corrupt index.json; lookup returns empty and subsequent put recovers cleanly.
        std::fs::write(store_dir.join(INDEX_FILE_NAME), b"{broken").unwrap();
        let empty = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp("c2"),
                }],
            )
            .unwrap();
        assert!(empty.is_empty());

        store.put(&f1).unwrap();
        let recovered = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 0,
                    fingerprint_hash: fp("c1"),
                }],
            )
            .unwrap();
        assert_eq!(recovered.len(), 1);
    }

    #[test]
    fn unavailable_cache_dir_and_unwritable_path_handle_io_errors_gracefully() {
        // Missing OS cache dir: lookup/clear succeed empty, put returns Io error.
        let no_dir = OutputCacheStore {
            root: PathBuf::from("/workspace-none"),
            workspace_hash: sha256_hex(b"/workspace-none"),
            cache_dir: None,
            config: OutputCacheConfig::default(),
            lock: Mutex::new(()),
        };
        assert!(!no_dir.is_available());
        let frame =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c1"), 0), &[b"x"]).unwrap();
        assert!(matches!(no_dir.put(&frame), Err(OutputCacheError::Io(_))));
        assert!(
            no_dir
                .lookup(
                    "nb.dsnb",
                    &[OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    }]
                )
                .unwrap()
                .is_empty()
        );
        assert_eq!(no_dir.clear(None, None, None).unwrap().cleared_entries, 0);

        // Cache path pointing to a regular file triggers an I/O error on put, empty on lookup.
        let temp = tempfile::tempdir().unwrap();
        let blocker = temp.path().join("not-a-dir");
        std::fs::write(&blocker, b"file").unwrap();
        let blocked = OutputCacheStore::new(
            PathBuf::from("/workspace-blocked"),
            Some(blocker),
            OutputCacheConfig::default(),
        );
        assert!(matches!(blocked.put(&frame), Err(OutputCacheError::Io(_))));
        assert!(
            blocked
                .lookup(
                    "nb.dsnb",
                    &[OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    }]
                )
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn fingerprint_matching_handles_insert_delete_reorder_and_duplicates() {
        let fp_a = fp("cell-a");
        let fp_b = fp("cell-b");
        let fp_dup = fp("dup");

        // 1. Reorder + insert above: unique fingerprints follow their cells.
        let candidates = vec![
            CachedEntryCandidate {
                entry_id: "e-a".into(),
                fingerprint_hash: fp_a.clone(),
                cell_index: 0,
                access_seq: 1,
            },
            CachedEntryCandidate {
                entry_id: "e-b".into(),
                fingerprint_hash: fp_b.clone(),
                cell_index: 1,
                access_seq: 2,
            },
        ];
        let matched = match_cells_to_cached_entries(
            &[
                OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp_b.clone(),
                },
                OutputCacheLookupCell {
                    cell_index: 3,
                    fingerprint_hash: fp_a.clone(),
                },
            ],
            &candidates,
        );
        assert_eq!(matched, vec![(1, "e-b".into()), (3, "e-a".into())]);

        // 2. Duplicate identical cells shifted down (insert at top): document order preserved,
        // NOT swapped even though old index 1 now equals new index 1 of the first duplicate.
        let dup_candidates = vec![
            CachedEntryCandidate {
                entry_id: "dup-first".into(),
                fingerprint_hash: fp_dup.clone(),
                cell_index: 0,
                access_seq: 1,
            },
            CachedEntryCandidate {
                entry_id: "dup-second".into(),
                fingerprint_hash: fp_dup.clone(),
                cell_index: 1,
                access_seq: 2,
            },
        ];
        let shifted = match_cells_to_cached_entries(
            &[
                OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp_dup.clone(),
                },
                OutputCacheLookupCell {
                    cell_index: 2,
                    fingerprint_hash: fp_dup.clone(),
                },
            ],
            &dup_candidates,
        );
        assert_eq!(
            shifted,
            vec![(1, "dup-first".into()), (2, "dup-second".into())]
        );

        // 3. Only the second of two identical cells was run: reload keeps it on index 1.
        let single_dup = vec![CachedEntryCandidate {
            entry_id: "dup-only-second".into(),
            fingerprint_hash: fp_dup.clone(),
            cell_index: 1,
            access_seq: 5,
        }];
        let pinned = match_cells_to_cached_entries(
            &[
                OutputCacheLookupCell {
                    cell_index: 0,
                    fingerprint_hash: fp_dup.clone(),
                },
                OutputCacheLookupCell {
                    cell_index: 1,
                    fingerprint_hash: fp_dup.clone(),
                },
            ],
            &single_dup,
        );
        assert_eq!(pinned, vec![(1, "dup-only-second".into())]);

        // 4. First duplicate deleted/replaced, only index 1 remains: exact index 1 wins.
        let one_left = match_cells_to_cached_entries(
            &[OutputCacheLookupCell {
                cell_index: 1,
                fingerprint_hash: fp_dup,
            }],
            &dup_candidates,
        );
        assert_eq!(one_left, vec![(1, "dup-second".into())]);
    }

    #[test]
    fn workspaces_are_isolated_and_clear_scopes_to_current_workspace() {
        let cache_dir = tempfile::tempdir().unwrap();
        let store_a = OutputCacheStore::new(
            PathBuf::from("/workspace-a"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );
        let store_b = OutputCacheStore::new(
            PathBuf::from("/workspace-b"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );

        let frame =
            encode_cached_cell_frame(&sample_meta("sales.dsnb", &fp("q"), 0), &[b"rows"]).unwrap();
        store_a.put(&frame).unwrap();
        store_b.put(&frame).unwrap();

        let cleared = store_a.clear(None, None, None).unwrap();
        assert_eq!(cleared.cleared_entries, 1);

        // Workspace A is empty, workspace B is untouched.
        assert!(
            store_a
                .lookup(
                    "sales.dsnb",
                    &[OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("q"),
                    }]
                )
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store_b
                .lookup(
                    "sales.dsnb",
                    &[OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("q"),
                    }]
                )
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn concurrent_distinct_store_instances_preserve_all_entries_and_no_orphans() {
        let cache_dir = tempfile::tempdir().unwrap();
        let cache_path = cache_dir.path().to_path_buf();

        let store_a = Arc::new(OutputCacheStore::new(
            PathBuf::from("/workspace-concurrent-a"),
            Some(cache_path.clone()),
            OutputCacheConfig::default(),
        ));
        let store_b = Arc::new(OutputCacheStore::new(
            PathBuf::from("/workspace-concurrent-b"),
            Some(cache_path.clone()),
            OutputCacheConfig::default(),
        ));

        let per_worker = 15usize;
        let sa = Arc::clone(&store_a);
        let t_a = std::thread::spawn(move || {
            for i in 0..per_worker {
                let hash = fp(&format!("a-{i}"));
                let frame = encode_cached_cell_frame(
                    &sample_meta("a.dsnb", &hash, i),
                    &[format!("payload-a-{i}").as_bytes()],
                )
                .unwrap();
                sa.put(&frame).unwrap();
                let hit = sa
                    .lookup(
                        "a.dsnb",
                        &[OutputCacheLookupCell {
                            cell_index: i,
                            fingerprint_hash: hash,
                        }],
                    )
                    .unwrap();
                assert_eq!(hit.len(), 1);
            }
        });

        let sb = Arc::clone(&store_b);
        let t_b = std::thread::spawn(move || {
            for i in 0..per_worker {
                let hash = fp(&format!("b-{i}"));
                let frame = encode_cached_cell_frame(
                    &sample_meta("b.dsnb", &hash, i),
                    &[format!("payload-b-{i}").as_bytes()],
                )
                .unwrap();
                sb.put(&frame).unwrap();
                let hit = sb
                    .lookup(
                        "b.dsnb",
                        &[OutputCacheLookupCell {
                            cell_index: i,
                            fingerprint_hash: hash,
                        }],
                    )
                    .unwrap();
                assert_eq!(hit.len(), 1);
            }
        });

        t_a.join().unwrap();
        t_b.join().unwrap();

        let store_dir = store_a.cache_dir().unwrap();
        let index = read_index_file(&store_dir.join(INDEX_FILE_NAME)).unwrap();
        assert_eq!(index.entries.len(), per_worker * 2);

        let disk_files: HashSet<String> = std::fs::read_dir(store_dir.join(ENTRIES_DIR_NAME))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let p = e.path();
                (p.extension().and_then(|s| s.to_str()) == Some("dsout"))
                    .then(|| p.file_stem()?.to_str().map(str::to_owned))
                    .flatten()
            })
            .collect();
        let indexed_ids: HashSet<String> =
            index.entries.iter().map(|e| e.entry_id.clone()).collect();
        assert_eq!(disk_files, indexed_ids);
    }

    #[test]
    fn non_corruption_index_io_error_does_not_wipe_existing_entries() {
        let cache_dir = tempfile::tempdir().unwrap();
        let root = PathBuf::from("/workspace-io-preserve");
        let store = OutputCacheStore::new(
            root,
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("keep"), 0), &[b"keep"]).unwrap();
        let r1 = store.put(&f1).unwrap();
        let kept_file = entry_file_path(&store_dir, &r1.entry_id);
        assert!(kept_file.exists());

        // Replace `index.json` with a directory so reading it fails with an OS I/O error rather
        // than `IndexReadError::Corrupt`.
        let index_path = store_dir.join(INDEX_FILE_NAME);
        std::fs::remove_file(&index_path).unwrap();
        std::fs::create_dir(&index_path).unwrap();

        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("new"), 1), &[b"new"]).unwrap();
        assert!(matches!(store.put(&f2), Err(OutputCacheError::Io(_))));
        assert!(matches!(
            store.clear(None, None, None),
            Err(OutputCacheError::Io(_))
        ));

        // Existing `.dsout` entry must NOT have been wiped.
        assert!(kept_file.exists());
    }

    #[test]
    fn unsupported_index_version_does_not_wipe_existing_entries() {
        let cache_dir = tempfile::tempdir().unwrap();
        let store = OutputCacheStore::new(
            PathBuf::from("/workspace-version"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("keep"), 0), &[b"keep"]).unwrap();
        let r1 = store.put(&f1).unwrap();
        let kept_file = entry_file_path(&store_dir, &r1.entry_id);
        assert!(kept_file.exists());

        // Rewrite `index.json` with a future schema version.
        let index_path = store_dir.join(INDEX_FILE_NAME);
        let future_index = r#"{"version":99,"nextSeq":5,"entries":[]}"#;
        std::fs::write(&index_path, future_index).unwrap();

        // Lookup degrades to a read-only miss; put and clear refuse to overwrite or wipe `.dsout`
        // files belonging to another version.
        assert!(
            store
                .lookup(
                    "nb.dsnb",
                    &[OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("keep"),
                    }]
                )
                .unwrap()
                .is_empty()
        );
        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("new"), 1), &[b"new"]).unwrap();
        assert!(matches!(store.put(&f2), Err(OutputCacheError::Io(_))));
        assert!(matches!(
            store.clear(None, None, None),
            Err(OutputCacheError::Io(_))
        ));

        assert_eq!(std::fs::read_to_string(&index_path).unwrap(), future_index);
        assert!(kept_file.exists());
    }

    #[test]
    fn lookup_respects_max_lookup_response_bytes_cap() {
        let cache_dir = tempfile::tempdir().unwrap();
        let chunk = vec![0x7au8; 512];
        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c1"), 0), &[&chunk]).unwrap();
        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c2"), 1), &[&chunk]).unwrap();
        let f3 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c3"), 2), &[&chunk]).unwrap();

        // Wire size for two entries: 12B DSBATCH1 header + 2 * (8B entry header + frame len).
        let two_entries_cap = 12 + (8 + f1.len()) + (8 + f2.len()) + 4;
        let store = OutputCacheStore::new(
            PathBuf::from("/workspace-lookup-cap"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig {
                max_lookup_response_bytes: two_entries_cap,
                ..OutputCacheConfig::default()
            },
        );
        store.put(&f1).unwrap();
        store.put(&f2).unwrap();
        store.put(&f3).unwrap();

        let hits = store
            .lookup(
                "nb.dsnb",
                &[
                    OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 1,
                        fingerprint_hash: fp("c2"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 2,
                        fingerprint_hash: fp("c3"),
                    },
                ],
            )
            .unwrap();
        let hit_indices: Vec<usize> = hits.iter().map(|(i, _)| *i).collect();
        assert_eq!(hit_indices, vec![0, 1]);

        // Entry 2 was skipped by the response cap, NOT pruned — querying it directly still hits.
        let single_hit = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 2,
                    fingerprint_hash: fp("c3"),
                }],
            )
            .unwrap();
        assert_eq!(single_hit.len(), 1);
        assert_eq!(single_hit[0].0, 2);
    }

    #[cfg(unix)]
    #[test]
    fn transient_read_error_skips_entry_without_deleting_it() {
        use std::os::unix::fs::PermissionsExt;

        let cache_dir = tempfile::tempdir().unwrap();
        let store = OutputCacheStore::new(
            PathBuf::from("/workspace-transient-read"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        let f1 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c1"), 0), &[b"one"]).unwrap();
        let f2 =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("c2"), 1), &[b"two"]).unwrap();
        let r1 = store.put(&f1).unwrap();
        let _r2 = store.put(&f2).unwrap();
        let unreadable_path = entry_file_path(&store_dir, &r1.entry_id);

        std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let can_still_read = std::fs::read(&unreadable_path).is_ok();
        if can_still_read {
            // Running as root where mode 0000 is still readable; restore and skip.
            std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o644))
                .unwrap();
            return;
        }

        let hits = store
            .lookup(
                "nb.dsnb",
                &[
                    OutputCacheLookupCell {
                        cell_index: 0,
                        fingerprint_hash: fp("c1"),
                    },
                    OutputCacheLookupCell {
                        cell_index: 1,
                        fingerprint_hash: fp("c2"),
                    },
                ],
            )
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, 1);

        // Restore permissions: the skipped entry must still exist on disk and in `index.json`.
        std::fs::set_permissions(&unreadable_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(unreadable_path.exists());
        let recovered = store
            .lookup(
                "nb.dsnb",
                &[OutputCacheLookupCell {
                    cell_index: 0,
                    fingerprint_hash: fp("c1"),
                }],
            )
            .unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].0, 0);
    }

    #[cfg(unix)]
    #[test]
    fn failed_overwrite_leaves_prior_entry_and_index_consistent() {
        use std::os::unix::fs::PermissionsExt;

        let cache_dir = tempfile::tempdir().unwrap();
        let store = OutputCacheStore::new(
            PathBuf::from("/workspace-failed-overwrite"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig::default(),
        );
        let store_dir = store.cache_dir().unwrap().to_path_buf();

        let original =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("same"), 0), &[b"small"]).unwrap();
        let replacement = encode_cached_cell_frame(
            &sample_meta("nb.dsnb", &fp("same"), 0),
            &[&vec![b'L'; 4096]],
        )
        .unwrap();
        assert!(replacement.len() > original.len());

        let r1 = store.put(&original).unwrap();
        let entry_path = entry_file_path(&store_dir, &r1.entry_id);

        // Make `store_dir` read-only while leaving `entries/` writable: `.lock` already exists,
        // `stage_bytes_in_dir(&entries_dir, ...)` succeeds, and `write_index_atomic` fails.
        std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let index_write_blocked = tempfile::NamedTempFile::new_in(&store_dir).is_err();
        if !index_write_blocked {
            std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }

        let put_res = store.put(&replacement);
        std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(put_res, Err(OutputCacheError::Io(_))));

        // Both the on-disk `.dsout` payload and `index.json` `size_bytes` must match the original
        // entry, with no leaked temp files in `entries/`.
        assert_eq!(std::fs::read(&entry_path).unwrap(), original);
        let index = read_index_file(&store_dir.join(INDEX_FILE_NAME)).unwrap();
        assert_eq!(index.entries.len(), 1);
        assert_eq!(index.entries[0].size_bytes, original.len() as u64);
        let entry_files: Vec<_> = std::fs::read_dir(store_dir.join(ENTRIES_DIR_NAME))
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(entry_files.len(), 1);
    }

    #[test]
    fn zero_capacity_config_rejects_put_cleanly() {
        let cache_dir = tempfile::tempdir().unwrap();
        let store = OutputCacheStore::new(
            PathBuf::from("/workspace-zero"),
            Some(cache_dir.path().to_path_buf()),
            OutputCacheConfig {
                max_bytes: 1024 * 1024,
                max_entries: 0,
                max_entry_bytes: MAX_CACHE_ENTRY_BYTES,
                ..OutputCacheConfig::default()
            },
        );
        let frame =
            encode_cached_cell_frame(&sample_meta("nb.dsnb", &fp("z"), 0), &[b"x"]).unwrap();
        assert!(matches!(
            store.put(&frame),
            Err(OutputCacheError::TooLarge(_))
        ));
    }
}
