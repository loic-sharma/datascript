#!/usr/bin/env node
/**
 * Headless Chrome smoke test for the shipped `wasm-release` + `wasm-opt -Oz` bundles
 * (`target/wasm-size/datascript-wasm-{compiler,engine}/opt.wasm`).
 *
 * Serves only `opt.wasm` (returning 404 for unoptimized `*_bg.wasm` files) so the test
 * cannot silently fall back to the unoptimized binary.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WASM_SIZE_DIR = path.resolve(
  process.argv[2] || process.env.WASM_SIZE_DIR || path.join(REPO_ROOT, 'target/wasm-size'),
);
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests/data');
const TIMEOUT_MS = Number(process.env.WASM_SMOKE_TIMEOUT_MS || 60_000);

const REQUIRED_ARTIFACTS = [
  'datascript-wasm-compiler/datascript_wasm_compiler.js',
  'datascript-wasm-compiler/opt.wasm',
  'datascript-wasm-engine/datascript_wasm_engine.js',
  'datascript-wasm-engine/opt.wasm',
];

const ALLOWED_FIXTURES = new Set([
  'orders.csv',
  'orders.parquet',
  'customers.csv',
  'json/dynamic_cases.ndjson',
  'compressed/orders.csv.gz',
  'compressed/orders.tsv.zst',
]);

function findChromeBinary() {
  if (process.env.CHROME_BIN) {
    if (!fs.existsSync(process.env.CHROME_BIN)) {
      throw new Error(`CHROME_BIN does not exist: ${process.env.CHROME_BIN}`);
    }
    return process.env.CHROME_BIN;
  }

  const pathCandidates = [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
  ];
  for (const name of pathCandidates) {
    const res = spawnSync('which', [name], { encoding: 'utf8' });
    if (res.status === 0) {
      const bin = res.stdout.trim();
      if (bin && fs.existsSync(bin)) return bin;
    }
  }

  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(macChrome)) return macChrome;

  throw new Error(
    'Could not find Chrome/Chromium binary. Install Chrome or set CHROME_BIN.',
  );
}

function assertArtifactsPresent() {
  for (const rel of REQUIRED_ARTIFACTS) {
    const full = path.join(WASM_SIZE_DIR, rel);
    if (!fs.existsSync(full)) {
      throw new Error(
        `Missing required wasm-release artifact: ${full}\n` +
          `Build wasm-release + wasm-opt -Oz artifacts into ${WASM_SIZE_DIR} first.`,
      );
    }
  }
}

function buildHtmlPage() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>DataScript WASM Release Smoke Test</title></head>
<body>
<script type="module">
import initCompiler, {
  check as compilerCheck,
  set_panic_handler as setCompilerPanicHandler,
} from '/wasm/datascript-wasm-compiler/datascript_wasm_compiler.js';
import initEngine, {
  WasmEngine,
  set_panic_handler as setEnginePanicHandler,
} from '/wasm/datascript-wasm-engine/datascript_wasm_engine.js';

let lastPanic = null;
let reported = false;
async function report(payload) {
  if (reported) return;
  reported = true;
  if (!payload.ok && lastPanic) {
    payload = { ...payload, error: payload.error + '\\nLast DS9001 panic: ' + lastPanic };
  }
  try {
    await fetch('/__result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (_) {
    // Ignore secondary errors during teardown.
  }
}

window.addEventListener('error', (event) => {
  report({
    ok: false,
    error: event.message || String(event.error || 'window error'),
    stack: event.error && event.error.stack ? String(event.error.stack) : '',
  });
});

window.addEventListener('unhandledrejection', (event) => {
  const err = event.reason;
  report({
    ok: false,
    error: err && err.message ? String(err.message) : String(err),
    stack: err && err.stack ? String(err.stack) : '',
  });
});

function assert(cond, msg) {
  if (!cond) throw new Error('Assertion failed: ' + msg);
}

function assertEqual(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(
      'Assertion failed (' + msg + '): expected ' +
      JSON.stringify(expected) + ', got ' + JSON.stringify(actual),
    );
  }
}

function assertBytesEqual(actual, expected, msg) {
  assert(actual instanceof Uint8Array && expected instanceof Uint8Array, msg + ': must be Uint8Array');
  assertEqual(actual.length, expected.length, msg + ' length');
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        'Assertion failed (' + msg + '): byte mismatch at offset ' + i +
        ' (' + actual[i] + ' !== ' + expected[i] + ')',
      );
    }
  }
}

function assertValidArrowIpcStream(bytes, label) {
  assert(bytes instanceof Uint8Array, label + ': ipc must be Uint8Array');
  assert(bytes.length >= 16, label + ': ipc too short (' + bytes.length + ')');
  // Arrow IPC Stream continuation marker: 0xFFFFFFFF
  assert(
    bytes[0] === 0xff && bytes[1] === 0xff && bytes[2] === 0xff && bytes[3] === 0xff,
    label + ': missing Arrow IPC continuation header',
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const firstMetaLen = view.getUint32(4, true);
  assert(
    firstMetaLen > 0 && 8 + firstMetaLen <= bytes.length,
    label + ': invalid first message metadata length ' + firstMetaLen,
  );
  // Arrow IPC Stream EOS marker: 0xFFFFFFFF 0x00000000
  const n = bytes.length;
  assert(
    bytes[n - 8] === 0xff && bytes[n - 7] === 0xff && bytes[n - 6] === 0xff && bytes[n - 5] === 0xff &&
    bytes[n - 4] === 0x00 && bytes[n - 3] === 0x00 && bytes[n - 2] === 0x00 && bytes[n - 1] === 0x00,
    label + ': missing Arrow IPC EOS trailer',
  );
}

function bytesContainUtf8(bytes, text) {
  const needle = new TextEncoder().encode(text);
  outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

async function fetchBytes(url) {
  const res = await fetch(url);
  assert(res.ok, 'Failed to fetch ' + url + ': HTTP ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function runSmoke() {
  const checks = [];

  // Verify unoptimized *_bg.wasm is blocked by the harness.
  const blockedCompiler = await fetch('/wasm/datascript-wasm-compiler/datascript_wasm_compiler_bg.wasm');
  assertEqual(blockedCompiler.status, 404, 'unoptimized compiler wasm must be 404');
  const blockedEngine = await fetch('/wasm/datascript-wasm-engine/datascript_wasm_engine_bg.wasm');
  assertEqual(blockedEngine.status, 404, 'unoptimized engine wasm must be 404');

  // --- 1. datascript-wasm-compiler (wasm-release + wasm-opt -Oz) ---
  await initCompiler({
    module_or_path: new URL('/wasm/datascript-wasm-compiler/opt.wasm', location.href),
  });
  setCompilerPanicHandler((json) => {
    lastPanic = json;
  });

  const validReport = JSON.parse(
    compilerCheck("let threshold = 100; from 'orders.csv' | where amount > threshold"),
  );
  assertEqual(validReport.version, 1, 'compiler valid version');
  assertEqual(validReport.diagnostics.length, 0, 'compiler valid diagnostics');

  const emptyReport = JSON.parse(compilerCheck(''));
  assertEqual(emptyReport.version, 1, 'compiler empty version');
  assertEqual(emptyReport.diagnostics.length, 0, 'compiler empty diagnostics');

  const utf16Query = "from 'orders.csv'\\n| where msg == '🎉' and status = 'shipped'";
  const syntaxReport = JSON.parse(compilerCheck(utf16Query));
  assertEqual(syntaxReport.version, 1, 'compiler syntax version');
  assertEqual(syntaxReport.diagnostics.length, 1, 'compiler syntax count');
  assertEqual(syntaxReport.diagnostics[0].code, 'DS0110', 'compiler syntax code');
  const span = syntaxReport.diagnostics[0].primary.span;
  assertEqual(span.start, 49, 'UTF-16 start');
  assertEqual(span.end, 50, 'UTF-16 end');
  assertEqual(span.line, 2, 'UTF-16 line');
  assertEqual(span.column, 32, 'UTF-16 column');
  assertEqual(utf16Query.slice(span.start, span.end), '=', 'JS UTF-16 slice');

  const semanticReport = JSON.parse(
    compilerCheck("let x = 1; let x = 2; from 'orders.csv'"),
  );
  assertEqual(semanticReport.diagnostics.length, 1, 'compiler semantic count');
  assertEqual(semanticReport.diagnostics[0].code, 'DS1003', 'compiler semantic code');

  setCompilerPanicHandler(null);
  checks.push('datascript-wasm-compiler/opt.wasm');

  // --- 2. datascript-wasm-engine (wasm-release + wasm-opt -Oz) ---
  await initEngine({
    module_or_path: new URL('/wasm/datascript-wasm-engine/opt.wasm', location.href),
  });
  setEnginePanicHandler((json) => {
    lastPanic = json;
  });

  const engine = new WasmEngine();
  try {
    // Path validation rejects escapes with a JS Error.
    let threw = false;
    try {
      engine.register_file('../escape.csv', new TextEncoder().encode('a\\n1\\n'));
    } catch (e) {
      threw = e instanceof Error && e.message.length > 0;
    }
    assert(threw, 'register_file(../escape.csv) must throw JS Error');

    const [ordersCsv, ordersParquet, customersCsv, dynamicNdjson, ordersCsvGz, ordersTsvZst] =
      await Promise.all([
        fetchBytes('/data/orders.csv'),
        fetchBytes('/data/orders.parquet'),
        fetchBytes('/data/customers.csv'),
        fetchBytes('/data/json/dynamic_cases.ndjson'),
        fetchBytes('/data/compressed/orders.csv.gz'),
        fetchBytes('/data/compressed/orders.tsv.zst'),
      ]);

    engine.register_file('data/orders.csv', ordersCsv);
    engine.register_file('data/orders.parquet', ordersParquet);
    engine.register_file('data/customers.csv', customersCsv);
    engine.register_file('json/dynamic_cases.ndjson', dynamicNdjson);
    engine.register_file('compressed/orders.csv.gz', ordersCsvGz);
    engine.register_file('compressed/orders.tsv.zst', ordersTsvZst);

    const files = engine.list_files();
    assertEqual(files.length, 6, 'list_files count');

    // CSV query + JS getters (out.results, res.ipc, res.truncated, res.render).
    const csvOut = await engine.run(
      "from 'data/orders.csv' | where order_id == 'o-0001' | project order_id, customer_id",
      1717200000000000,
      null,
    );
    const csvDiag = JSON.parse(csvOut.diagnostics);
    assertEqual(csvDiag.version, 1, 'csv diag version');
    assertEqual(csvDiag.diagnostics.length, 0, 'csv diag empty');
    const csvResults = csvOut.results;
    assert(Array.isArray(csvResults) && csvResults.length === 1, 'csv results len');
    const csvIpc = csvResults[0].ipc;
    assertValidArrowIpcStream(csvIpc, 'csv');
    assert(bytesContainUtf8(csvIpc, 'order_id'), 'csv ipc contains schema field order_id');
    assert(bytesContainUtf8(csvIpc, 'o-0001'), 'csv ipc contains row value o-0001');
    assert(bytesContainUtf8(csvIpc, 'c-042'), 'csv ipc contains row value c-042');
    assertEqual(csvResults[0].truncated, false, 'csv truncated');
    assertEqual(csvResults[0].render, undefined, 'csv render');
    csvResults[0].free();
    csvOut.free();
    checks.push('engine csv + JS getters');

    // Baseline CSV summary IPC, then verify Parquet, gzip, and zstd (C zstd-sys) produce
    // byte-identical Arrow IPC streams under wasm-opt -Oz + LTO + panic=abort.
    const baselineOut = await engine.run(
      "from 'data/orders.csv' | summarize n = count(), total = sum(amount)",
      0,
      null,
    );
    assertEqual(JSON.parse(baselineOut.diagnostics).diagnostics.length, 0, 'baseline diag empty');
    const baselineResults = baselineOut.results;
    assertEqual(baselineResults.length, 1, 'baseline results len');
    const baselineIpc = baselineResults[0].ipc;
    assertValidArrowIpcStream(baselineIpc, 'baseline');
    baselineResults[0].free();
    baselineOut.free();

    for (const [label, query] of [
      ['parquet', "from 'data/orders.parquet' | summarize n = count(), total = sum(amount)"],
      ['gzip', "from 'compressed/orders.csv.gz' | summarize n = count(), total = sum(amount)"],
      ['zstd', "from 'compressed/orders.tsv.zst' | summarize n = count(), total = sum(amount)"],
    ]) {
      const out = await engine.run(query, 0, null);
      const diag = JSON.parse(out.diagnostics);
      assertEqual(diag.diagnostics.length, 0, label + ' diag empty');
      const res = out.results;
      assertEqual(res.length, 1, label + ' results len');
      const ipc = res[0].ipc;
      assertValidArrowIpcStream(ipc, label);
      assertBytesEqual(ipc, baselineIpc, label + ' matches csv baseline IPC');
      res[0].free();
      out.free();
      checks.push('engine ' + label);
    }

    // Dynamic JSON + arrow.json extension metadata in Arrow IPC.
    const dynOut = await engine.run(
      "from 'json/dynamic_cases.ndjson' | sort by id asc | project id, doc, name = to_string(doc.user.name)",
      0,
      null,
    );
    assertEqual(JSON.parse(dynOut.diagnostics).diagnostics.length, 0, 'dynamic diag empty');
    const dynResults = dynOut.results;
    assertEqual(dynResults.length, 1, 'dynamic results len');
    const dynIpc = dynResults[0].ipc;
    assertValidArrowIpcStream(dynIpc, 'dynamic');
    assert(bytesContainUtf8(dynIpc, 'ARROW:extension:name'), 'dynamic ipc extension key');
    assert(bytesContainUtf8(dynIpc, 'arrow.json'), 'dynamic ipc extension value');
    assert(bytesContainUtf8(dynIpc, 'Ana'), 'dynamic ipc extracted value Ana');
    dynResults[0].free();
    dynOut.free();
    checks.push('engine dynamic + arrow.json');

    // Join + render spec.
    const joinOut = await engine.run(
      "from 'data/orders.csv' | join kind=inner (from 'data/customers.csv') on customer_id | summarize rev = sum(amount) by country | render columnchart",
      0,
      null,
    );
    assertEqual(JSON.parse(joinOut.diagnostics).diagnostics.length, 0, 'join diag empty');
    const joinResults = joinOut.results;
    assertEqual(joinResults.length, 1, 'join results len');
    assertValidArrowIpcStream(joinResults[0].ipc, 'join');
    const renderSpec = JSON.parse(joinResults[0].render);
    assertEqual(renderSpec.kind, 'columnchart', 'render spec kind');
    joinResults[0].free();
    joinOut.free();
    checks.push('engine join + render');

    // Overwrite schema invalidation + runtime error DS4003 + remove_file DS3001.
    engine.register_file('tmp.csv', new TextEncoder().encode('a,zero\\n10,0\\n'));
    const divOut = await engine.run("from 'tmp.csv' | extend x = a / zero", 0, null);
    const divDiag = JSON.parse(divOut.diagnostics);
    assertEqual(divDiag.diagnostics.length, 1, 'div0 diag count');
    assertEqual(divDiag.diagnostics[0].code, 'DS4003', 'div0 code');
    assertEqual(divOut.results.length, 0, 'div0 empty results');
    divOut.free();

    engine.register_file('tmp.csv', new TextEncoder().encode('b\\n42\\n'));
    const staleOut = await engine.run("from 'tmp.csv' | project a", 0, null);
    assertEqual(JSON.parse(staleOut.diagnostics).diagnostics[0].code, 'DS1001', 'overwrite invalidated schema');
    staleOut.free();

    const freshOut = await engine.run("from 'tmp.csv' | project b", 0, null);
    assertEqual(JSON.parse(freshOut.diagnostics).diagnostics.length, 0, 'new schema valid');
    const freshResults = freshOut.results;
    assertEqual(freshResults.length, 1, 'overwritten results len');
    assertValidArrowIpcStream(freshResults[0].ipc, 'overwritten');
    freshResults[0].free();
    freshOut.free();

    assertEqual(engine.remove_file('tmp.csv'), true, 'remove_file first');
    assertEqual(engine.remove_file('tmp.csv'), false, 'remove_file second');
    const goneOut = await engine.run("from 'tmp.csv'", 0, null);
    assertEqual(JSON.parse(goneOut.diagnostics).diagnostics[0].code, 'DS3001', 'removed file DS3001');
    goneOut.free();
    checks.push('engine overwrite + DS4003 + remove_file');
  } finally {
    engine.free();
    setEnginePanicHandler(null);
  }

  await report({ ok: true, checks });
}

runSmoke().catch((err) => {
  report({
    ok: false,
    error: err && err.message ? String(err.message) : String(err),
    stack: err && err.stack ? String(err.stack) : '',
  });
});
</script>
</body>
</html>`;
}

function contentTypeFor(filePath) {
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
    return 'application/javascript; charset=utf-8';
  }
  if (filePath.endsWith('.wasm')) return 'application/wasm';
  if (filePath.endsWith('.json') || filePath.endsWith('.ndjson')) {
    return 'application/json; charset=utf-8';
  }
  return 'application/octet-stream';
}

function resolveContainedPath(baseDir, relPath) {
  const resolved = path.resolve(baseDir, relPath);
  const rel = path.relative(baseDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

function signalChrome(chrome, detached, sig) {
  if (chrome.pid == null) return;
  if (detached) {
    try {
      process.kill(-chrome.pid, sig);
      return;
    } catch {
      // Fall back to signaling the direct child if process-group signaling fails.
    }
  }
  try {
    chrome.kill(sig);
  } catch {
    // Process already exited.
  }
}

async function stopChrome(chrome, detached) {
  if (chrome.pid == null || chrome.exitCode !== null || chrome.signalCode !== null) {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(sigkillTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };
    chrome.once('exit', finish);
    signalChrome(chrome, detached, 'SIGTERM');
    const sigkillTimer = setTimeout(() => {
      if (chrome.exitCode === null && chrome.signalCode === null) {
        signalChrome(chrome, detached, 'SIGKILL');
      }
    }, 2000);
    const giveUpTimer = setTimeout(finish, 4000);
  });
}

async function main() {
  assertArtifactsPresent();
  const chromeBin = findChromeBinary();

  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const html = buildHtmlPage();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/__result') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"received":true}');
        try {
          resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          rejectResult(err);
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/wasm/')) {
      const rel = url.pathname.slice('/wasm/'.length);
      if (!REQUIRED_ARTIFACTS.includes(rel)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const full = resolveContainedPath(WASM_SIZE_DIR, rel);
      if (!full || !fs.existsSync(full)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': contentTypeFor(full) });
      fs.createReadStream(full).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/data/')) {
      const rel = url.pathname.slice('/data/'.length);
      if (!ALLOWED_FIXTURES.has(rel)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const full = resolveContainedPath(FIXTURES_DIR, rel);
      if (!full || !fs.existsSync(full)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': contentTypeFor(full) });
      fs.createReadStream(full).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'datascript-wasm-smoke-'));
  const detached = process.platform !== 'win32';

  const chromeArgs = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userDataDir}`,
    baseUrl,
  ];

  const chrome = spawn(chromeBin, chromeArgs, {
    detached,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  chrome.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  chrome.once('error', (err) => {
    rejectResult(new Error(`Failed to launch Chrome (${chromeBin}): ${err.message}`));
  });
  chrome.once('exit', (code, signal) => {
    rejectResult(
      new Error(
        `Chrome exited before reporting smoke-test result (code=${code}, signal=${signal}).\n` +
          `Chrome stderr:\n${stderr}`,
      ),
    );
  });

  const timer = setTimeout(() => {
    rejectResult(
      new Error(
        `Timed out after ${TIMEOUT_MS}ms waiting for WASM release smoke test.\n` +
          `Chrome stderr:\n${stderr}`,
      ),
    );
  }, TIMEOUT_MS);

  try {
    const result = await resultPromise;
    if (!result.ok) {
      throw new Error(
        `WASM release smoke test failed: ${result.error}` +
          (result.stack ? `\n${result.stack}` : '') +
          (stderr ? `\nChrome stderr:\n${stderr}` : ''),
      );
    }
    console.log(
      `WASM release + wasm-opt -Oz smoke test passed (${result.checks.length} checks):`,
    );
    for (const check of result.checks) {
      console.log(`  ok - ${check}`);
    }
  } finally {
    clearTimeout(timer);
    await stopChrome(chrome, detached);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    try {
      fs.rmSync(userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    } catch {
      // Best-effort temp profile cleanup; Chrome helpers may still be tearing down.
    }
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
