"""Times DataScript (`ds run -e`) against DuckDB on four queries over one JSON source.

Usage: python3 bench.py <file-or-glob> [ds|duckdb]
Prints the best wall time of 3 runs, with CPU time and peak memory of that run.
Set DS=/path/to/ds to use another binary (default: target/release/ds).
"""
import os, resource, subprocess, sys, time
DS = os.environ.get("DS", os.path.join(os.path.dirname(__file__), "../../target/release/ds"))
f = sys.argv[1]; only = sys.argv[2:]  # optional engine filter
DSQ = {
 "Q1 count":    f"from '{f}' | count",
 "Q2 group":    f"from '{f}' | summarize sum(amount), count() by region",
 "Q3 filter":   f"from '{f}' | where customer_id < 100 | project id, email | count",
 "Q4 distinct": f"from '{f}' | distinct customer_id | count",
}
SQ = {
 "Q1 count":    f"SELECT count(*) FROM read_json('{f}')",
 "Q2 group":    f"SELECT region, sum(amount), count(*) FROM read_json('{f}') GROUP BY region",
 "Q3 filter":   f"SELECT count(*) FROM (SELECT id, email FROM read_json('{f}') WHERE customer_id < 100)",
 "Q4 distinct": f"SELECT count(*) FROM (SELECT DISTINCT customer_id FROM read_json('{f}'))",
}
def measure(cmd):
    best = None
    for _ in range(3):
        t = time.perf_counter()
        p = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        _, status, ru = os.wait4(p.pid, 0)
        w = time.perf_counter() - t
        if status != 0: return f"FAIL {p.stderr.read()[:300]}"
        r = (w, ru.ru_utime + ru.ru_stime, ru.ru_maxrss // 1024)
        if best is None or r[0] < best[0]: best = r
    return f"{best[0]:6.2f}s  cpu {best[1]:6.2f}s  rss {best[2]:5d}MB"
for q in DSQ:
    if not only or "ds" in only:
        print(f"{f:16} ds     {q:12} {measure([DS, 'run', '-e', DSQ[q]])}", flush=True)
    if not only or "duckdb" in only:
        print(f"{f:16} duckdb {q:12} {measure(['python3', '-c', f'import duckdb; duckdb.connect().execute({SQ[q]!r}).fetchall()'])}", flush=True)
