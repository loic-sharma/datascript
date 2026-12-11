/**
 * Binary frame codec, synchronous SHA-256 fingerprint hashing, and duplicate-aware cell matching
 * for the local output cache (M4-07).
 *
 * Wire/storage format matches `crates/datascript-server/src/output_cache.rs` byte for byte:
 * - Single entry (`DSCACHE1`):
 *   `[magic: 8B "DSCACHE1"][meta_len: u32 BE][meta: UTF-8 JSON][chunk_count: u32 BE]`
 *   followed by `chunk_count` entries of `[chunk_len: u32 BE][chunk: Arrow IPC Stream bytes]`.
 * - Lookup batch response (`DSBATCH1`):
 *   `[magic: 8B "DSBATCH1"][entry_count: u32 BE]`
 *   followed by `entry_count` entries of `[cell_index: u32 BE][payload_len: u32 BE][DSCACHE1]`.
 */

import type {
  CachedCellMeta,
  CachedOutputLookupCell,
  CachedOutputMatch,
  CachedOutputPutRequest,
  CachedResultMeta,
} from "./types.ts";

export const OUTPUT_CACHE_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_ENTRIES = 512;
export const MAX_CACHE_ENTRY_BYTES = 8 * 1024 * 1024;

const ENTRY_MAGIC = new Uint8Array([
  0x44, 0x53, 0x43, 0x41, 0x43, 0x48, 0x45, 0x31,
]); // "DSCACHE1"
const BATCH_MAGIC = new Uint8Array([
  0x44, 0x53, 0x42, 0x41, 0x54, 0x43, 0x48, 0x31,
]); // "DSBATCH1"

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Pure synchronous SHA-256 (FIPS 180-4) — matches Rust `sha2::Sha256`
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Computes a lowercase 64-character hex SHA-256 digest synchronously (no WebCrypto / secure
 * context dependency; bit-for-bit identical to `sha2::Sha256` in Rust).
 */
export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const len = data.length;
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;

  // Pad to 64-byte blocks: 1 byte (0x80) + zeros + 8-byte big-endian bit length.
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 =
        rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

// ---------------------------------------------------------------------------
// Binary frame codec (`DSCACHE1` & `DSBATCH1`)
// ---------------------------------------------------------------------------

function hasMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.byteLength < magic.byteLength) {
    return false;
  }
  for (let i = 0; i < magic.byteLength; i += 1) {
    if (bytes[i] !== magic[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Encodes a `CachedOutputPutRequest` into a `DSCACHE1` binary frame ready for
 * `PUT /api/output-cache` or IndexedDB storage.
 */
export function encodeCachedCellFrame(
  entry: CachedOutputPutRequest,
): Uint8Array {
  const flatChunks: Uint8Array[] = [];
  const resultsMeta: CachedResultMeta[] = [];

  for (const res of entry.results) {
    const start = flatChunks.length;
    for (const batch of res.batches) {
      flatChunks.push(batch);
    }
    resultsMeta.push({
      statementIndex: res.statementIndex,
      sourceCount: res.sourceCount,
      columns: res.columns,
      ...(res.render !== undefined ? { render: res.render } : {}),
      rows: res.rows,
      truncated: res.truncated,
      durationMs: res.durationMs,
      diagnostics: res.diagnostics,
      batchChunkStart: start,
      batchChunkCount: res.batches.length,
    });
  }

  const meta: CachedCellMeta = {
    version: OUTPUT_CACHE_SCHEMA_VERSION,
    path: entry.path,
    fingerprintHash: entry.fingerprintHash,
    cellIndex: entry.cellIndex,
    ...(entry.activeCellIndices && entry.activeCellIndices.length > 0
      ? { activeCellIndices: entry.activeCellIndices }
      : {}),
    cachedAtMs: entry.cachedAtMs,
    mode: entry.mode,
    ...(entry.statementIndex !== undefined
      ? { statementIndex: entry.statementIndex }
      : {}),
    nowMicros: entry.nowMicros,
    rowLimit: entry.rowLimit,
    durationMs: entry.durationMs,
    bindingsCount: entry.bindingsCount,
    diagnostics: entry.diagnostics,
    results: resultsMeta,
  };

  const metaBytes = textEncoder.encode(JSON.stringify(meta));
  let totalChunkBytes = 0;
  for (const chunk of flatChunks) {
    totalChunkBytes += 4 + chunk.byteLength;
  }

  const totalLen = 8 + 4 + metaBytes.byteLength + 4 + totalChunkBytes;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  out.set(ENTRY_MAGIC, 0);
  view.setUint32(8, metaBytes.byteLength, false);
  out.set(metaBytes, 12);

  let cursor = 12 + metaBytes.byteLength;
  view.setUint32(cursor, flatChunks.length, false);
  cursor += 4;

  for (const chunk of flatChunks) {
    view.setUint32(cursor, chunk.byteLength, false);
    cursor += 4;
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return out;
}

/**
 * Decodes and validates a `DSCACHE1` binary frame into its metadata and Arrow IPC Stream chunks.
 */
export function decodeCachedCellFrame(bytes: Uint8Array): {
  meta: CachedCellMeta;
  chunks: Uint8Array[];
} {
  if (bytes.byteLength < 16) {
    throw new Error("Cached cell frame is truncated");
  }
  if (!hasMagic(bytes, ENTRY_MAGIC)) {
    throw new Error("Cached cell frame has an invalid magic header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(8, false);
  const metaEnd = 12 + metaLen;
  if (metaEnd + 4 > bytes.byteLength) {
    throw new Error("Cached cell metadata length exceeds frame size");
  }

  const meta = JSON.parse(
    textDecoder.decode(bytes.subarray(12, metaEnd)),
  ) as CachedCellMeta;
  if (
    typeof meta !== "object" ||
    meta === null ||
    meta.version !== OUTPUT_CACHE_SCHEMA_VERSION
  ) {
    throw new Error(
      `Unsupported cached cell schema version: ${String((meta as { version?: unknown } | null)?.version)}`,
    );
  }

  const chunkCount = view.getUint32(metaEnd, false);
  let cursor = metaEnd + 4;
  if (chunkCount > Math.floor((bytes.byteLength - cursor) / 4)) {
    throw new Error("Cached cell chunk count exceeds remaining bytes");
  }

  const chunks: Uint8Array[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    if (cursor + 4 > bytes.byteLength) {
      throw new Error("Truncated chunk length in cached cell frame");
    }
    const chunkLen = view.getUint32(cursor, false);
    cursor += 4;
    const chunkEnd = cursor + chunkLen;
    if (chunkEnd > bytes.byteLength) {
      throw new Error("Chunk length exceeds cached cell frame size");
    }
    // Slice into a standalone buffer copy: `apache-arrow`'s `tableFromIPC` creates zero-copy views
    // over `chunk.buffer`, so slicing detaches each cell from the shared `DSBATCH1` response buffer
    // and lets clearing or re-running individual cells free memory independently. Total lookup
    // response size is capped server-side (`DEFAULT_MAX_LOOKUP_RESPONSE_BYTES`).
    chunks.push(bytes.slice(cursor, chunkEnd));
    cursor = chunkEnd;
  }

  if (cursor !== bytes.byteLength) {
    throw new Error("Unexpected trailing bytes in cached cell frame");
  }

  if (!Array.isArray(meta.results)) {
    throw new Error("Cached cell metadata `results` must be an array");
  }
  for (const res of meta.results) {
    if (
      !Number.isInteger(res.batchChunkStart) ||
      !Number.isInteger(res.batchChunkCount) ||
      res.batchChunkStart < 0 ||
      res.batchChunkCount < 0 ||
      res.batchChunkStart + res.batchChunkCount > chunks.length
    ) {
      throw new Error(
        `Result ${res.statementIndex} references out-of-range chunks ${res.batchChunkStart}..${res.batchChunkStart + res.batchChunkCount}`,
      );
    }
  }

  return { meta, chunks };
}

/**
 * Decodes a `DSBATCH1` binary response returned by `POST /api/output-cache/lookup`.
 */
export function decodeLookupBatchFrame(
  input: ArrayBuffer | Uint8Array,
): CachedOutputMatch[] {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    throw new Error("Lookup batch frame is truncated");
  }
  if (!hasMagic(bytes, BATCH_MAGIC)) {
    throw new Error("Lookup batch frame has an invalid magic header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(8, false);
  let cursor = 12;
  if (count > Math.floor((bytes.byteLength - cursor) / 8)) {
    throw new Error("Lookup batch entry count exceeds remaining bytes");
  }

  const matches: CachedOutputMatch[] = [];
  for (let i = 0; i < count; i += 1) {
    if (cursor + 8 > bytes.byteLength) {
      throw new Error("Truncated entry header in lookup batch frame");
    }
    const cellIndex = view.getUint32(cursor, false);
    const payloadLen = view.getUint32(cursor + 4, false);
    cursor += 8;
    const end = cursor + payloadLen;
    if (end > bytes.byteLength) {
      throw new Error("Lookup entry payload exceeds batch frame size");
    }
    const { meta, chunks } = decodeCachedCellFrame(bytes.subarray(cursor, end));
    matches.push({ cellIndex, meta, chunks });
    cursor = end;
  }

  if (cursor !== bytes.byteLength) {
    throw new Error("Unexpected trailing bytes in lookup batch frame");
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Duplicate-aware fingerprint matching (mirrors Rust `match_cells_to_cached_entries`)
// ---------------------------------------------------------------------------

export interface CachedEntryCandidate {
  readonly entryId: string;
  readonly fingerprintHash: string;
  readonly cellIndex: number;
  readonly accessSeq: number;
}

export interface CellCacheMatchPair {
  readonly cellIndex: number;
  readonly entryId: string;
}

/**
 * Matches open notebook cells to cached entries by `fingerprintHash`, using `cellIndex` only to
 * disambiguate identical duplicate cells (M4-07).
 *
 * Identical algorithm to `match_cells_to_cached_entries` in
 * `crates/datascript-server/src/output_cache.rs`.
 */
export function matchCellsToCachedEntries(
  requested: readonly CachedOutputLookupCell[],
  candidates: readonly CachedEntryCandidate[],
): CellCacheMatchPair[] {
  const liveByFp = new Map<string, number[]>();
  for (const cell of requested) {
    let list = liveByFp.get(cell.fingerprintHash);
    if (!list) {
      list = [];
      liveByFp.set(cell.fingerprintHash, list);
    }
    list.push(cell.cellIndex);
  }

  const cachedByFp = new Map<string, CachedEntryCandidate[]>();
  for (const cand of candidates) {
    if (!liveByFp.has(cand.fingerprintHash)) {
      continue;
    }
    let list = cachedByFp.get(cand.fingerprintHash);
    if (!list) {
      list = [];
      cachedByFp.set(cand.fingerprintHash, list);
    }
    list.push(cand);
  }

  const matches: CellCacheMatchPair[] = [];

  for (const [fp, rawLiveIndices] of liveByFp.entries()) {
    const cached = cachedByFp.get(fp);
    if (!cached || cached.length === 0) {
      continue;
    }

    const liveIndices = [...new Set(rawLiveIndices)].sort((a, b) => a - b);
    const sortedCached = [...cached].sort(
      (a, b) =>
        a.cellIndex - b.cellIndex ||
        b.accessSeq - a.accessSeq ||
        (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0),
    );

    if (liveIndices.length === sortedCached.length) {
      for (let i = 0; i < liveIndices.length; i += 1) {
        matches.push({
          cellIndex: liveIndices[i]!,
          entryId: sortedCached[i]!.entryId,
        });
      }
      continue;
    }

    const unmatchedLive: number[] = [];
    const usedCached = new Array<boolean>(sortedCached.length).fill(false);

    for (const liveIdx of liveIndices) {
      const exactPos = sortedCached.findIndex(
        (c, idx) => !usedCached[idx] && c.cellIndex === liveIdx,
      );
      if (exactPos >= 0) {
        usedCached[exactPos] = true;
        matches.push({
          cellIndex: liveIdx,
          entryId: sortedCached[exactPos]!.entryId,
        });
      } else {
        unmatchedLive.push(liveIdx);
      }
    }

    const unmatchedCached = sortedCached.filter((_, idx) => !usedCached[idx]);

    if (unmatchedLive.length === unmatchedCached.length) {
      for (let i = 0; i < unmatchedLive.length; i += 1) {
        matches.push({
          cellIndex: unmatchedLive[i]!,
          entryId: unmatchedCached[i]!.entryId,
        });
      }
      continue;
    }

    while (unmatchedLive.length > 0 && unmatchedCached.length > 0) {
      let bestLi = 0;
      let bestCi = 0;
      let bestDist = Infinity;
      let bestSeq = -1;
      let bestLive = Infinity;
      let bestCached = Infinity;

      for (let li = 0; li < unmatchedLive.length; li += 1) {
        const liveIdx = unmatchedLive[li]!;
        for (let ci = 0; ci < unmatchedCached.length; ci += 1) {
          const cand = unmatchedCached[ci]!;
          const dist = Math.abs(liveIdx - cand.cellIndex);
          const isBetter =
            dist < bestDist ||
            (dist === bestDist &&
              (cand.accessSeq > bestSeq ||
                (cand.accessSeq === bestSeq &&
                  (liveIdx < bestLive ||
                    (liveIdx === bestLive && cand.cellIndex < bestCached)))));
          if (isBetter) {
            bestDist = dist;
            bestLi = li;
            bestCi = ci;
            bestSeq = cand.accessSeq;
            bestLive = liveIdx;
            bestCached = cand.cellIndex;
          }
        }
      }

      const [liveIdx] = unmatchedLive.splice(bestLi, 1);
      const [cand] = unmatchedCached.splice(bestCi, 1);
      matches.push({ cellIndex: liveIdx!, entryId: cand!.entryId });
    }
  }

  matches.sort((a, b) => a.cellIndex - b.cellIndex);
  return matches;
}
