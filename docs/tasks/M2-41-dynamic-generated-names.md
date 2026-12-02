# M2-41 — Generated names for `dynamic` member and index access

**Status:** todo
**Depends on:** M2-03
**Crates:** `datascript-compiler`, `datascript-tests`

## Goal
Decide whether unnamed `dynamic` member/index expressions in `project` and `extend` (such as
`project doc.user.name` or `project doc['order id']`) should keep DataScript's generic generated
names (`column_1`, `column_2` per D-072) or derive path-based names like KQL (`doc_user_name`).

## Scope
- Evaluate KQL's naming rules for `d.a.b`, `d['key']`, and `d[0]` against DataScript's `snake_case`
  generated column naming rules (D-072, LANGUAGE.md §3.3).
- Cover edge cases: collisions with existing columns (`_1` suffixing), non-identifier characters in
  quoted string keys (`doc['order id']`, `doc[""]`), array indexes (`doc[0]`, `doc[-1]`), and
  chained expressions (`tostring(doc.user.name)`).
- Record the decision in [DECISIONS.md](../DECISIONS.md) and update
  [LANGUAGE.md §3](../LANGUAGE.md#3-tabular-operators) if path-based names are adopted.
- If adopted, implement the naming rule in `datascript-compiler` (`binder/ops.rs`) and add/update
  golden `.dstest` cases.

## Acceptance criteria
- [ ] Decision recorded in `DECISIONS.md` (either adopting path-based names or explicitly keeping
      `column_1` and marking ≠ KQL in `LANGUAGE.md`).
- [ ] If path-based names are adopted, golden cases cover member access, nested paths, quoted keys,
      array indexes, and collision suffixing.

## Follow-ups
