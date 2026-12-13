# JSON read benchmark: DataScript vs DuckDB

The measurements behind [D-094](../../docs/DECISIONS.md) and tasks M2-70…M2-73. This is a spike:
scripts to reproduce the numbers, not a maintained harness.

## Reproduce

```bash
pip install duckdb
cargo build --release -p datascript-cli
cd /some/scratch/dir
python3 path/to/spikes/json-bench/gen.py 1000000 m1     # ~215 MB each
python3 path/to/spikes/json-bench/gen.py 10000000 m10   # ~2.2 GB each
mkdir -p parts && split -n l/8 -d --additional-suffix=.ndjson m10.ndjson parts/p
python3 path/to/spikes/json-bench/bench.py m10.ndjson
python3 path/to/spikes/json-bench/bench.py m10.json
python3 path/to/spikes/json-bench/bench.py 'parts/*.ndjson'
```

Each row has nine columns: two integers, a float, two short strings, a boolean, a timestamp
string, a nested object and a string that is null in 10% of rows. The four queries are `count`,
`summarize sum(amount), count() by region`, `where customer_id < 100 | project id, email | count`
and `distinct customer_id | count` (100k distinct values).

## Results (2026-12-13)

DataScript at commit `3860f2a`, DuckDB 2.0.1 through Python. 4-core Linux VM, 15 GB RAM, files in
the page cache. Best of 3 runs.

| Data, 10M rows | Query | DataScript | DuckDB | Gap |
|---|---|---|---|---|
| NDJSON, 1 file, 2.2 GB | count | 7.00s | 0.78s | 9.0× |
| | group by | 7.42s | 1.27s | 5.8× |
| | filter | 7.00s | 1.08s | 6.5× |
| | distinct | 7.10s | 1.21s | 5.9× |
| JSON array, 1 file, 2.2 GB | count | 11.89s | 4.16s | 2.9× |
| | group by | 12.47s | 6.29s | 2.0× |
| | filter | 11.54s | 5.56s | 2.1× |
| | distinct | 11.56s | 6.08s | 1.9× |
| NDJSON, 8 files | count | 7.14s | 0.88s | 8.1× |
| | group by | 7.54s | 1.35s | 5.6× |
| | filter | 6.80s | 1.24s | 5.5× |
| | distinct | 6.84s | 1.31s | 5.2× |

- DataScript's CPU time equalled its wall time in every run: one core. DuckDB used about 3 cores on
  NDJSON and one on JSON arrays.
- With `target_partitions = 4` (a local experiment), the 8-file glob took 1.82 / 1.97 / 1.92 /
  1.93s. The single NDJSON file stayed at 7.10–7.31s, because the JSON source does not split files.
- DuckDB on one thread: group by 4.16s, count 2.24s on the 10M-row NDJSON file.
- Peak memory: DataScript 41–59 MB; DuckDB 165–304 MB on one file, up to 501 MB on the glob.
- At 1M rows the gap is 2.2× on NDJSON and 1.3–1.6× on arrays.

## Where the reader's time goes (1M rows, one core)

Measured with a temporary `#[ignore]` test inside `json.rs` that fed the real `RecordScanner` and
`BatchDecoder` from memory, stopping after each stage. It was not committed.

| Stage | NDJSON | JSON array |
|---|---|---|
| Find record boundaries | 0.12s (1,874 MB/s) | 0.61s (358 MB/s) |
| + UTF-8 check | 0.13s | 0.60s |
| + parse | 0.51s (421 MB/s) | 1.00s (218 MB/s) |
| + build all 9 columns | 0.91s | 1.30s |
| + build 1 column only | 0.70s | 1.09s |

## Behaviour checks

On a 1M-row NDJSON file:

- **A syntax error at line 700,001.** Both engines fail every query, `count` included, because
  both parse every record. DuckDB reports the line while reading in parallel: "Malformed JSON in
  file …, at byte 403 in line 700002".
- **A string in the integer column `customer_id` at line 700,001**, past the inference sample.
  DuckDB answers `count(*)` and `sum(amount)`, and fails only `sum(customer_id)`. DataScript fails
  all three with `DS3008`, because D-061 type-checks every column.
- **Row order with 4 partitions.** `from 'parts/*.ndjson' | project id | take 3` returned rows from
  the third file in 1 of 3 runs.
