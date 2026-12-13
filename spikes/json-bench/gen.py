"""Writes <name>.ndjson and <name>.json (array) with N rows of mixed-type data.

Usage: python3 gen.py 10000000 m10   (needs `pip install duckdb`)
"""
import duckdb, sys
n = int(sys.argv[1]); name = sys.argv[2]
con = duckdb.connect()
con.execute(f"""
CREATE TABLE t AS SELECT
  i AS id,
  (i * 7919) % 100000 AS customer_id,
  round(((i * 104729) % 1000000) / 100.0, 2) AS amount,
  ['north','south','east','west','central'][(i % 5) + 1] AS region,
  'user_' || (i % 50000) || '@example.com' AS email,
  (i % 3 = 0) AS is_member,
  strftime(TIMESTAMP '2024-01-01' + to_seconds(i % 31536000), '%Y-%m-%dT%H:%M:%S') AS ts,
  {{'sku': 'SKU-' || (i % 1000), 'qty': i % 10, 'tags': ['a','b']}} AS item,
  CASE WHEN i % 10 = 0 THEN NULL ELSE 'note ' || i END AS note
FROM range({n}) r(i)""")
con.execute(f"COPY t TO '{name}.ndjson' (FORMAT json)")
con.execute(f"COPY t TO '{name}.json' (FORMAT json, ARRAY true)")
