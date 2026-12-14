//! CSV and JSON forms of a query result, for `ds run --format` (M1-11), the web UI and WASM.
//!
//! Values print as in the [table](crate::table): `real` in the shortest form that round-trips,
//! `datetime` in ISO 8601 UTC, `timespan` as `[-][d.]hh:mm:ss[.ffffff]`. Strings are not escaped
//! the table's way, because both formats can carry any text.
//!
//! - CSV: a header row with the column names, then one line per row, quoted as RFC 4180 says
//!   (only fields with `,`, `"`, CR or LF are quoted). Null is an empty field. Lines end in `\n`.
//! - JSON: one object per row, keyed by column name, in column order. `bool` is a JSON boolean,
//!   `int`, `long` and finite `real` values are numbers, `dynamic` is the JSON value itself, null
//!   is `null`, and everything else is a string (`NaN`, `inf` and `-inf` too, which JSON numbers
//!   cannot hold). `long` values beyond ±2^53 lose precision in JavaScript readers.

use std::io::{self, Write};

use arrow_array::cast::AsArray;
use arrow_array::types::{Float64Type, Int32Type, Int64Type};
use arrow_array::{Array, RecordBatch};
use arrow_schema::Schema;
use datascript_compiler::Type;
use datascript_compiler::arrow::JSON_EXTENSION;
use serde_json::{Map, Number, Value};

use crate::table::{datascript_type, value_text};

/// Writes the result as CSV with a header row.
pub fn write_csv(out: &mut dyn Write, schema: &Schema, batches: &[RecordBatch]) -> io::Result<()> {
    write_csv_header(out, schema)?;
    write_csv_rows(out, schema, batches)
}

/// Writes the CSV header row of `schema`. With [`write_csv_rows`], this writes a result batch by
/// batch, byte for byte as [`write_csv`] does.
pub fn write_csv_header(out: &mut dyn Write, schema: &Schema) -> io::Result<()> {
    let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
    write_csv_line(out, names.iter().map(|name| Some(*name)))
}

/// Writes the rows of `batches` as CSV lines, with no header.
pub fn write_csv_rows(
    out: &mut dyn Write,
    schema: &Schema,
    batches: &[RecordBatch],
) -> io::Result<()> {
    let types: Vec<Option<Type>> = schema.fields().iter().map(|f| datascript_type(f)).collect();
    for batch in batches {
        for row in 0..batch.num_rows() {
            let cells: Vec<Option<String>> = batch
                .columns()
                .iter()
                .zip(&types)
                .map(|(array, &ty)| value_text(array.as_ref(), ty, row))
                .collect();
            write_csv_line(out, cells.iter().map(Option::as_deref))?;
        }
    }
    Ok(())
}

fn write_csv_line<'a>(
    out: &mut dyn Write,
    cells: impl Iterator<Item = Option<&'a str>>,
) -> io::Result<()> {
    let mut line = String::new();
    for (i, cell) in cells.enumerate() {
        if i > 0 {
            line.push(',');
        }
        let cell = cell.unwrap_or("");
        if cell.contains([',', '"', '\r', '\n']) {
            line.push('"');
            line.push_str(&cell.replace('"', "\"\""));
            line.push('"');
        } else {
            line.push_str(cell);
        }
    }
    line.push('\n');
    out.write_all(line.as_bytes())
}

/// The rows of the result as JSON objects.
pub fn json_rows(schema: &Schema, batches: &[RecordBatch]) -> Vec<Map<String, Value>> {
    let types: Vec<Option<Type>> = schema.fields().iter().map(|f| datascript_type(f)).collect();
    let mut rows = Vec::new();
    for batch in batches {
        for row in 0..batch.num_rows() {
            let object = schema
                .fields()
                .iter()
                .zip(batch.columns())
                .zip(&types)
                .map(|((field, array), &ty)| {
                    let ty = if ty.is_none() && field.extension_type_name() == Some(JSON_EXTENSION)
                    {
                        Some(Type::Dynamic)
                    } else {
                        ty
                    };
                    (field.name().clone(), json_value(array.as_ref(), ty, row))
                })
                .collect();
            rows.push(object);
        }
    }
    rows
}

/// Writes a single row of `batch` as a compact JSON object, emitting `dynamic` (`arrow.json`)
/// values directly as raw JSON text so exact numbers (`1e400`, integers beyond `i64`) and object
/// key order are preserved (D-074).
pub fn write_json_row(
    out: &mut dyn Write,
    schema: &Schema,
    types: &[Option<Type>],
    batch: &RecordBatch,
    row: usize,
) -> io::Result<()> {
    out.write_all(b"{")?;
    for (col_idx, ((field, array), &ty)) in schema
        .fields()
        .iter()
        .zip(batch.columns())
        .zip(types)
        .enumerate()
    {
        if col_idx > 0 {
            out.write_all(b",")?;
        }
        serde_json::to_writer(&mut *out, field.name())?;
        out.write_all(b":")?;
        if array.is_null(row) {
            out.write_all(b"null")?;
        } else if ty == Some(Type::Dynamic) || field.extension_type_name() == Some(JSON_EXTENSION) {
            if let Some(raw) = dynamic_str_value(array.as_ref(), row) {
                if is_valid_json(raw) {
                    write_compact_json(out, raw)?;
                } else {
                    serde_json::to_writer(&mut *out, raw)?;
                }
            } else {
                serde_json::to_writer(&mut *out, &text(array.as_ref(), ty, row))?;
            }
        } else {
            serde_json::to_writer(&mut *out, &json_value(array.as_ref(), ty, row))?;
        }
    }
    out.write_all(b"}")
}

/// Writes the result as one JSON array of row objects, followed by a newline.
pub fn write_json(out: &mut dyn Write, schema: &Schema, batches: &[RecordBatch]) -> io::Result<()> {
    let types: Vec<Option<Type>> = schema.fields().iter().map(|f| datascript_type(f)).collect();
    out.write_all(b"[")?;
    let mut first = true;
    for batch in batches {
        for row in 0..batch.num_rows() {
            if !first {
                out.write_all(b",")?;
            }
            first = false;
            write_json_row(out, schema, &types, batch, row)?;
        }
    }
    out.write_all(b"]\n")
}

/// Writes the result as newline-delimited JSON: one row object per line.
pub fn write_ndjson(
    out: &mut dyn Write,
    schema: &Schema,
    batches: &[RecordBatch],
) -> io::Result<()> {
    let types: Vec<Option<Type>> = schema.fields().iter().map(|f| datascript_type(f)).collect();
    for batch in batches {
        for row in 0..batch.num_rows() {
            write_json_row(out, schema, &types, batch, row)?;
            out.write_all(b"\n")?;
        }
    }
    Ok(())
}

fn json_value(array: &dyn Array, ty: Option<Type>, i: usize) -> Value {
    if array.is_null(i) {
        return Value::Null;
    }
    match ty {
        Some(Type::Bool) => Value::Bool(array.as_boolean().value(i)),
        Some(Type::Int) => Value::from(array.as_primitive::<Int32Type>().value(i)),
        Some(Type::Long) => Value::from(array.as_primitive::<Int64Type>().value(i)),
        Some(Type::Real) => {
            let v = array.as_primitive::<Float64Type>().value(i);
            Number::from_f64(v).map_or_else(|| text(array, ty, i), Value::Number)
        }
        Some(Type::Dynamic) => match dynamic_str_value(array, i) {
            Some(raw) => {
                serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()))
            }
            None => text(array, ty, i),
        },
        _ => text(array, ty, i),
    }
}

fn dynamic_str_value(array: &dyn Array, row: usize) -> Option<&str> {
    if let Some(s) = array.as_string_opt::<i32>() {
        Some(s.value(row))
    } else if let Some(s) = array.as_string_opt::<i64>() {
        Some(s.value(row))
    } else {
        array.as_string_view_opt().map(|s| s.value(row))
    }
}

fn text(array: &dyn Array, ty: Option<Type>, i: usize) -> Value {
    value_text(array, ty, i).map_or(Value::Null, Value::String)
}

/// Writes RFC 8259 JSON without insignificant whitespace (` `, `\t`, `\r`, `\n` outside strings),
/// so pretty-printed `arrow.json` values never inject newlines into NDJSON output.
fn write_compact_json(out: &mut dyn Write, raw: &str) -> io::Result<()> {
    let bytes = raw.as_bytes();
    let mut start = 0;
    let mut i = 0;
    let mut in_string = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_string = false;
            }
            i += 1;
        } else if b == b'"' {
            in_string = true;
            i += 1;
        } else if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            if start < i {
                out.write_all(&bytes[start..i])?;
            }
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    if start < bytes.len() {
        out.write_all(&bytes[start..])?;
    }
    Ok(())
}

/// Validates RFC 8259 JSON syntax iteratively (including arbitrarily large numbers like `1e400`
/// that `serde_json::Value` cannot represent, and arbitrarily deep nesting without overflowing the
/// Rust call stack) so raw `dynamic` values never produce invalid JSON.
fn is_valid_json(s: &str) -> bool {
    let mut p = JsonCheck {
        bytes: s.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    p.value() && {
        p.skip_ws();
        p.pos == p.bytes.len()
    }
}

enum JsonFrame {
    Array,
    Object,
}

struct JsonCheck<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl JsonCheck<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\r' | b'\n')) {
            self.pos += 1;
        }
    }

    fn value(&mut self) -> bool {
        let mut stack: Vec<JsonFrame> = Vec::new();
        'parse_value: loop {
            self.skip_ws();
            match self.peek() {
                Some(b'n') => {
                    if !self.eat(b"null") {
                        return false;
                    }
                }
                Some(b't') => {
                    if !self.eat(b"true") {
                        return false;
                    }
                }
                Some(b'f') => {
                    if !self.eat(b"false") {
                        return false;
                    }
                }
                Some(b'"') => {
                    if !self.string() {
                        return false;
                    }
                }
                Some(b'-' | b'0'..=b'9') => {
                    if !self.number() {
                        return false;
                    }
                }
                Some(b'[') => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b']') {
                        self.pos += 1;
                    } else {
                        stack.push(JsonFrame::Array);
                        continue 'parse_value;
                    }
                }
                Some(b'{') => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b'}') {
                        self.pos += 1;
                    } else {
                        if !self.string() {
                            return false;
                        }
                        self.skip_ws();
                        if self.peek() != Some(b':') {
                            return false;
                        }
                        self.pos += 1;
                        stack.push(JsonFrame::Object);
                        continue 'parse_value;
                    }
                }
                _ => return false,
            }

            // A value just completed; advance or close enclosing containers.
            while let Some(frame) = stack.last() {
                self.skip_ws();
                match frame {
                    JsonFrame::Array => match self.peek() {
                        Some(b',') => {
                            self.pos += 1;
                            continue 'parse_value;
                        }
                        Some(b']') => {
                            self.pos += 1;
                            stack.pop();
                        }
                        _ => return false,
                    },
                    JsonFrame::Object => match self.peek() {
                        Some(b',') => {
                            self.pos += 1;
                            self.skip_ws();
                            if !self.string() {
                                return false;
                            }
                            self.skip_ws();
                            if self.peek() != Some(b':') {
                                return false;
                            }
                            self.pos += 1;
                            continue 'parse_value;
                        }
                        Some(b'}') => {
                            self.pos += 1;
                            stack.pop();
                        }
                        _ => return false,
                    },
                }
            }
            return true;
        }
    }

    fn eat(&mut self, kw: &[u8]) -> bool {
        if self.bytes[self.pos..].starts_with(kw) {
            self.pos += kw.len();
            true
        } else {
            false
        }
    }

    fn string(&mut self) -> bool {
        if self.peek() != Some(b'"') {
            return false;
        }
        self.pos += 1;
        while let Some(b) = self.peek() {
            self.pos += 1;
            if b == b'"' {
                return true;
            }
            if b < 0x20 {
                return false;
            }
            if b == b'\\' {
                let Some(esc) = self.peek() else {
                    return false;
                };
                self.pos += 1;
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    b'u' => {
                        let Some(code) = self.read_hex4() else {
                            return false;
                        };
                        if (0xD800..=0xDBFF).contains(&code) {
                            if !self.eat(b"\\u") {
                                return false;
                            }
                            let Some(low) = self.read_hex4() else {
                                return false;
                            };
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return false;
                            }
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return false;
                        }
                    }
                    _ => return false,
                }
            }
        }
        false
    }

    fn read_hex4(&mut self) -> Option<u16> {
        let mut val = 0u16;
        for _ in 0..4 {
            let b = self.peek()?;
            let digit = match b {
                b'0'..=b'9' => u16::from(b - b'0'),
                b'a'..=b'f' => u16::from(b - b'a' + 10),
                b'A'..=b'F' => u16::from(b - b'A' + 10),
                _ => return None,
            };
            val = (val << 4) | digit;
            self.pos += 1;
        }
        Some(val)
    }

    fn number(&mut self) -> bool {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return false,
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return false;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return false;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Arc;

    use arrow_array::{
        ArrayRef, BooleanArray, DurationMicrosecondArray, Float64Array, Int32Array, Int64Array,
        StringArray, TimestampMicrosecondArray,
    };
    use arrow_schema::extension::EXTENSION_TYPE_NAME_KEY;
    use arrow_schema::{DataType, Field, TimeUnit};

    use super::*;

    fn sample() -> (Schema, RecordBatch) {
        let schema = Schema::new(vec![
            Field::new("name", DataType::Utf8, true),
            Field::new("n", DataType::Int32, true),
            Field::new("big", DataType::Int64, true),
            Field::new("x", DataType::Float64, true),
            Field::new("ok", DataType::Boolean, true),
            Field::new(
                "t",
                DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
                true,
            ),
            Field::new("d", DataType::Duration(TimeUnit::Microsecond), true),
            Field::new("j", DataType::Utf8, true).with_metadata(HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                "arrow.json".to_string(),
            )])),
        ]);
        let arrays: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(vec![
                Some("plain"),
                Some("a,\"b\"\nc"),
                None,
            ])),
            Arc::new(Int32Array::from(vec![Some(1), None, Some(-3)])),
            Arc::new(Int64Array::from(vec![
                Some(9_007_199_254_740_993),
                None,
                None,
            ])),
            Arc::new(Float64Array::from(vec![Some(980.0), Some(f64::NAN), None])),
            Arc::new(BooleanArray::from(vec![Some(true), Some(false), None])),
            Arc::new(
                TimestampMicrosecondArray::from(vec![Some(1_704_448_800_000_000), None, None])
                    .with_timezone("UTC"),
            ),
            Arc::new(DurationMicrosecondArray::from(vec![
                Some(93_784_500_000),
                None,
                None,
            ])),
            Arc::new(StringArray::from(vec![Some("{\"a\":[1,2]}"), None, None])),
        ];
        let batch = RecordBatch::try_new(Arc::new(schema.clone()), arrays).unwrap();
        (schema, batch)
    }

    fn written(
        write: fn(&mut dyn Write, &Schema, &[RecordBatch]) -> io::Result<()>,
        schema: &Schema,
        batches: &[RecordBatch],
    ) -> String {
        let mut out = Vec::new();
        write(&mut out, schema, batches).unwrap();
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn csv_quotes_only_when_needed_and_prints_nulls_empty() {
        let (schema, batch) = sample();
        assert_eq!(
            written(write_csv, &schema, &[batch]),
            "name,n,big,x,ok,t,d,j\n\
             plain,1,9007199254740993,980.0,true,2024-01-05T10:00:00Z,1.02:03:04.5,\"{\"\"a\"\":[1,2]}\"\n\
             \"a,\"\"b\"\"\nc\",,,NaN,false,,,\n\
             ,-3,,,,,,\n"
        );
    }

    #[test]
    fn csv_of_an_empty_result_is_the_header() {
        let (schema, _) = sample();
        assert_eq!(written(write_csv, &schema, &[]), "name,n,big,x,ok,t,d,j\n");
    }

    #[test]
    fn json_uses_native_types_where_json_has_them() {
        let (schema, batch) = sample();
        assert_eq!(
            written(write_ndjson, &schema, std::slice::from_ref(&batch)),
            "{\"name\":\"plain\",\"n\":1,\"big\":9007199254740993,\"x\":980.0,\"ok\":true,\
             \"t\":\"2024-01-05T10:00:00Z\",\"d\":\"1.02:03:04.5\",\"j\":{\"a\":[1,2]}}\n\
             {\"name\":\"a,\\\"b\\\"\\nc\",\"n\":null,\"big\":null,\"x\":\"NaN\",\"ok\":false,\
             \"t\":null,\"d\":null,\"j\":null}\n\
             {\"name\":null,\"n\":-3,\"big\":null,\"x\":null,\"ok\":null,\"t\":null,\"d\":null,\
             \"j\":null}\n"
        );
        let array = written(write_json, &schema, &[batch]);
        assert!(array.starts_with("[{\"name\":\"plain\""), "{array}");
        assert!(array.ends_with("}]\n"), "{array}");
        assert_eq!(written(write_json, &schema, &[]), "[]\n");
    }

    #[test]
    fn json_emits_dynamic_raw_without_losing_big_numbers_or_key_order() {
        let schema = Schema::new(vec![Field::new("d", DataType::Utf8, true).with_metadata(
            HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                "arrow.json".to_string(),
            )]),
        )]);
        let batch = RecordBatch::try_new(
            Arc::new(schema.clone()),
            vec![Arc::new(StringArray::from(vec![
                Some(r#"{"z":1e400,"a":18446744073709551615}"#),
                Some("1e400"),
                None,
            ]))],
        )
        .unwrap();
        assert_eq!(
            written(write_ndjson, &schema, std::slice::from_ref(&batch)),
            "{\"d\":{\"z\":1e400,\"a\":18446744073709551615}}\n\
             {\"d\":1e400}\n\
             {\"d\":null}\n"
        );
        assert_eq!(
            written(write_json, &schema, &[batch]),
            "[{\"d\":{\"z\":1e400,\"a\":18446744073709551615}},{\"d\":1e400},{\"d\":null}]\n"
        );
    }

    #[test]
    fn json_compacts_pretty_dynamic_and_falls_back_on_malformed() {
        let schema = Schema::new(vec![Field::new("d", DataType::Utf8, true).with_metadata(
            HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                "arrow.json".to_string(),
            )]),
        )]);
        let batch = RecordBatch::try_new(
            Arc::new(schema.clone()),
            vec![Arc::new(StringArray::from(vec![
                Some("{\n  \"a\": 1,\n  \"b\": \"keep  spaces\\nline\"\n}"),
                Some("not json"),
                Some("[1,]"),
            ]))],
        )
        .unwrap();
        let ndjson = written(write_ndjson, &schema, &[batch]);
        assert_eq!(
            ndjson,
            "{\"d\":{\"a\":1,\"b\":\"keep  spaces\\nline\"}}\n\
             {\"d\":\"not json\"}\n\
             {\"d\":\"[1,]\"}\n"
        );
        // Every NDJSON line is a single valid JSON object.
        assert_eq!(ndjson.lines().count(), 3);
    }

    #[test]
    fn json_validates_deeply_nested_dynamic_without_stack_overflow() {
        let depth = 5_000;
        let deep = format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
        assert!(is_valid_json(&deep));
        assert!(!is_valid_json(&format!("{deep}]")));
    }

    #[test]
    fn json_rejects_unpaired_utf16_surrogates_and_accepts_valid_pairs() {
        assert!(is_valid_json(r#""\uD83D\uDE00""#));
        assert!(!is_valid_json(r#""\uD800""#));
        assert!(!is_valid_json(r#""\uDC00""#));
        assert!(!is_valid_json(r#""\uD800\u0041""#));
    }

    #[test]
    fn json_handles_large_utf8_and_utf8_view_dynamic_columns() {
        use arrow_array::{LargeStringArray, StringViewArray};

        let meta = HashMap::from([(
            EXTENSION_TYPE_NAME_KEY.to_string(),
            "arrow.json".to_string(),
        )]);
        let schema = Schema::new(vec![
            Field::new("large", DataType::LargeUtf8, true).with_metadata(meta.clone()),
            Field::new("view", DataType::Utf8View, true).with_metadata(meta),
        ]);
        let batch = RecordBatch::try_new(
            Arc::new(schema.clone()),
            vec![
                Arc::new(LargeStringArray::from(vec![Some(r#"{"z":1e400}"#), None])),
                Arc::new(StringViewArray::from(vec![
                    Some("[1, 2]"),
                    Some("not json"),
                ])),
            ],
        )
        .unwrap();
        assert_eq!(
            written(write_ndjson, &schema, std::slice::from_ref(&batch)),
            "{\"large\":{\"z\":1e400},\"view\":[1,2]}\n\
             {\"large\":null,\"view\":\"not json\"}\n"
        );
        let rows = json_rows(&schema, &[batch]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["view"], serde_json::json!([1, 2]));
        assert_eq!(rows[1]["view"], serde_json::json!("not json"));
    }

    #[test]
    fn is_valid_json_rejects_invalid_matrix_and_accepts_valid_edges() {
        for valid in [
            "0",
            "-0",
            "0.5",
            "-12.34e+5",
            "1E-0",
            "true",
            "false",
            "null",
            "[]",
            "{}",
            r#"{"a":1,"b":[true,false,null,"\"\\\/\b\f\n\r\t\u0041"]}"#,
            "  \t\r\n 42 \n ",
        ] {
            assert!(is_valid_json(valid), "expected valid JSON for {valid:?}");
        }

        let invalid_cases = [
            "",
            "   ",
            // Leading zeros and malformed numbers
            "01",
            "-01",
            "00",
            "1.",
            "-0.",
            ".5",
            "+1",
            "-",
            "1e",
            "1e+",
            "1E-",
            "1.2.3",
            // Unescaped control characters in strings
            "\"line\nbreak\"",
            "\"raw\ttab\"",
            "\"nul\x00byte\"",
            "\"ctrl\x1fchar\"",
            // Invalid string escapes and unterminated strings
            r#""\x""#,
            r#""\a""#,
            r#""\u123""#,
            r#""\u123g""#,
            r#""unterminated"#,
            r#""trailing\"#,
            // Bad keywords
            "tru",
            "fals",
            "nul",
            "True",
            "NaN",
            "Infinity",
            // Malformed objects
            "{1:2}",
            r#"{"a":1,}"#,
            r#"{"a" 1}"#,
            r#"{"a":}"#,
            r#"{,"a":1}"#,
            r#"{"a":1 "b":2}"#,
            r#"{"a":1"#,
            // Malformed arrays
            "[1,]",
            "[,1]",
            "[1 2]",
            "[1",
            // Trailing tokens
            "{} 1",
            "[] []",
            "1 2",
            "true false",
        ];
        for bad in invalid_cases {
            assert!(!is_valid_json(bad), "expected invalid JSON for {bad:?}");
        }
    }
}
