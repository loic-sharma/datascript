//! Internal representation and runtime operations for the `dynamic` type (D-074, D-075).
//!
//! `dynamic` values are stored as Arrow `Utf8` carrying extension metadata `arrow.json`, with
//! compact RFC 8259 JSON text for non-null values and Arrow `null` for top-level `null`.
//! All storage-level parsing, path/index lookup, canonical equality, scalar conversions, and
//! Arrow nested-column serialization live in this single module so the storage representation can
//! be evolved (for example to a binary encoding) behind one boundary.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt::{self, Write as _};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use arrow_schema::{DataType, Field, FieldRef, TimeUnit};
use datafusion::arrow::array::{
    Array, ArrayRef, AsArray, BooleanArray, Float64Array, Int32Array, Int64Array, LargeListArray,
    ListArray, MapArray, StringArray, StructArray,
};
use datafusion::arrow::compute::cast;
use datafusion::arrow::datatypes::{
    Date32Type, Date64Type, Decimal32Type, Decimal64Type, Decimal128Type, Decimal256Type,
    DurationMicrosecondType, DurationMillisecondType, DurationNanosecondType, DurationSecondType,
    Float16Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type,
    TimestampMicrosecondType, TimestampMillisecondType, TimestampNanosecondType,
    TimestampSecondType, UInt8Type, UInt16Type, UInt32Type, UInt64Type,
};
use datafusion::error::{DataFusionError, Result};
use datafusion::logical_expr::{
    ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
};
use datascript_compiler::arrow::JSON_EXTENSION;

use crate::udf::parse_literal;

// -----------------------------------------------------------------------------------------------
// Public UDF constructors & kernels for `lower.rs`
// -----------------------------------------------------------------------------------------------

/// `base.field` on a `dynamic` column (constant field name).
pub(crate) fn field_udf(field: String) -> ScalarUDF {
    ScalarUDF::from(FieldAccessUdf {
        field,
        signature: Signature::variadic_any(Volatility::Immutable),
    })
}

/// `base[index]` on a `dynamic` column (`index` is `Int64` or `Utf8`).
pub(crate) fn k_index(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let [base, index] = arrays else {
        return Err(internal("dynamic index takes two arguments"));
    };
    let base_arr = as_utf8(base)?;
    let n = base_arr.len();
    let mut out: Vec<Option<String>> = Vec::with_capacity(n);
    match index.data_type() {
        DataType::Int64 => {
            let idx_arr = index.as_primitive::<Int64Type>();
            for i in 0..n {
                if base_arr.is_null(i) || idx_arr.is_null(i) {
                    out.push(None);
                } else {
                    out.push(get_index(base_arr.value(i), idx_arr.value(i)));
                }
            }
        }
        DataType::Int32 => {
            let idx_arr = index.as_primitive::<Int32Type>();
            for i in 0..n {
                if base_arr.is_null(i) || idx_arr.is_null(i) {
                    out.push(None);
                } else {
                    out.push(get_index(base_arr.value(i), i64::from(idx_arr.value(i))));
                }
            }
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            let key_arr = as_utf8(index)?;
            for i in 0..n {
                if base_arr.is_null(i) || key_arr.is_null(i) {
                    out.push(None);
                } else {
                    out.push(get_key(base_arr.value(i), key_arr.value(i)));
                }
            }
        }
        DataType::Null => {
            out.resize(n, None);
        }
        other => {
            return Err(internal(format!("unsupported dynamic index type {other}")));
        }
    }
    Ok(Arc::new(StringArray::from(out)))
}

/// Canonical `dynamic == dynamic` equality (3VL: null -> null).
pub(crate) fn k_eq(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    dyn_dyn_cmp(arrays, false)
}

/// Canonical `dynamic != dynamic` inequality (3VL: null -> null).
pub(crate) fn k_neq(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    dyn_dyn_cmp(arrays, true)
}

/// `dynamic == scalar` equality where `arrays[0]` is `dynamic` and `arrays[1]` is a JSON-native
/// scalar (`Boolean`, `Int32`, `Int64`, `Float64`, `Utf8`).
pub(crate) fn k_eq_scalar(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    dyn_scalar_cmp(arrays, false)
}

/// `dynamic != scalar` inequality where `arrays[0]` is `dynamic` and `arrays[1]` is a JSON-native
/// scalar.
pub(crate) fn k_neq_scalar(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    dyn_scalar_cmp(arrays, true)
}

/// `is_empty(dynamic)`: true iff Arrow null, JSON `null`, or JSON empty string `""`.
pub(crate) fn k_is_empty(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<bool>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                Some(true)
            } else {
                Some(is_empty_json(arr.value(i)))
            }
        })
        .collect();
    Ok(Arc::new(BooleanArray::from(out)))
}

/// `to_string(dynamic)`.
pub(crate) fn k_to_string(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<String>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_string(arr.value(i))
            }
        })
        .collect();
    Ok(Arc::new(StringArray::from(out)))
}

/// `to_long(dynamic)`.
pub(crate) fn k_to_long(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<i64>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_long(arr.value(i))
            }
        })
        .collect();
    Ok(Arc::new(Int64Array::from(out)))
}

/// `to_int(dynamic)`.
pub(crate) fn k_to_int(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<i32>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_long(arr.value(i)).and_then(|v| i32::try_from(v).ok())
            }
        })
        .collect();
    Ok(Arc::new(Int32Array::from(out)))
}

/// `to_real(dynamic)`.
pub(crate) fn k_to_real(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<f64>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_real(arr.value(i))
            }
        })
        .collect();
    Ok(Arc::new(Float64Array::from(out)))
}

/// `to_bool(dynamic)`.
pub(crate) fn k_to_bool(arrays: &[ArrayRef], _ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<bool>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_bool(arr.value(i))
            }
        })
        .collect();
    Ok(Arc::new(BooleanArray::from(out)))
}

/// `to_datetime(dynamic)`.
pub(crate) fn k_to_datetime(arrays: &[ArrayRef], ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<i64>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_datetime(arr.value(i))
            }
        })
        .collect();
    let ints: ArrayRef = Arc::new(Int64Array::from(out));
    cast(&ints, ret).map_err(DataFusionError::from)
}

/// `to_timespan(dynamic)`.
pub(crate) fn k_to_timespan(arrays: &[ArrayRef], ret: &DataType) -> Result<ArrayRef> {
    let arr = as_utf8(&arrays[0])?;
    let out: Vec<Option<i64>> = (0..arr.len())
        .map(|i| {
            if arr.is_null(i) {
                None
            } else {
                dyn_to_timespan(arr.value(i))
            }
        })
        .collect();
    let ints: ArrayRef = Arc::new(Int64Array::from(out));
    cast(&ints, ret).map_err(DataFusionError::from)
}

/// Converts a Parquet/Arrow nested column (`Struct`, `List`, `LargeList`, `Map`) to compact
/// `arrow.json` (`Utf8`), preserving exact `UInt64` digits and mapping top-level nulls to Arrow
/// `null` (D-074).
pub(crate) fn arrow_to_dynamic_udf(field: FieldRef) -> ScalarUDF {
    ScalarUDF::from(ArrowToDynamicUdf {
        field,
        signature: Signature::variadic_any(Volatility::Immutable),
    })
}

/// Normalizes an external `arrow.json` (`Utf8` / `LargeUtf8` / `Utf8View`) column to canonical
/// compact `Utf8`, turning top-level JSON `"null"` into Arrow `null` (D-074).
pub(crate) fn normalize_json_udf() -> ScalarUDF {
    ScalarUDF::from(NormalizeJsonUdf {
        signature: Signature::variadic_any(Volatility::Immutable),
    })
}

// -----------------------------------------------------------------------------------------------
// ScalarUDF implementations for parameterized / scan UDFs
// -----------------------------------------------------------------------------------------------

struct FieldAccessUdf {
    field: String,
    signature: Signature,
}

impl fmt::Debug for FieldAccessUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FieldAccessUdf")
            .field("field", &self.field)
            .finish()
    }
}

impl PartialEq for FieldAccessUdf {
    fn eq(&self, other: &Self) -> bool {
        self.field == other.field
    }
}

impl Eq for FieldAccessUdf {}

impl Hash for FieldAccessUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.field.hash(state);
    }
}

impl ScalarUDFImpl for FieldAccessUdf {
    fn name(&self) -> &str {
        "ds_dyn_field"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let rows = args.number_rows;
        let base = args.args[0].to_array(rows)?;
        let arr = as_utf8(&base)?;
        let out: Vec<Option<String>> = (0..rows)
            .map(|i| {
                if arr.is_null(i) {
                    None
                } else {
                    get_key(arr.value(i), &self.field)
                }
            })
            .collect();
        Ok(ColumnarValue::Array(Arc::new(StringArray::from(out))))
    }
}

struct ArrowToDynamicUdf {
    field: FieldRef,
    signature: Signature,
}

impl fmt::Debug for ArrowToDynamicUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArrowToDynamicUdf")
            .field("field", &self.field)
            .finish()
    }
}

impl PartialEq for ArrowToDynamicUdf {
    fn eq(&self, other: &Self) -> bool {
        self.field == other.field
    }
}

impl Eq for ArrowToDynamicUdf {}

impl Hash for ArrowToDynamicUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.field.hash(state);
    }
}

impl ScalarUDFImpl for ArrowToDynamicUdf {
    fn name(&self) -> &str {
        "ds_arrow_to_dynamic"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let rows = args.number_rows;
        let arr = args.args[0].to_array(rows)?;
        let mut out: Vec<Option<String>> = Vec::with_capacity(rows);
        for row in 0..rows {
            if arr.is_null(row) {
                out.push(None);
            } else {
                let mut buf = String::new();
                write_arrow_value(&mut buf, arr.as_ref(), self.field.as_ref(), row)?;
                if buf == "null" {
                    out.push(None);
                } else {
                    out.push(Some(buf));
                }
            }
        }
        Ok(ColumnarValue::Array(Arc::new(StringArray::from(out))))
    }
}

struct NormalizeJsonUdf {
    signature: Signature,
}

impl fmt::Debug for NormalizeJsonUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("NormalizeJsonUdf")
    }
}

impl PartialEq for NormalizeJsonUdf {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for NormalizeJsonUdf {}

impl Hash for NormalizeJsonUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        "ds_normalize_json".hash(state);
    }
}

impl ScalarUDFImpl for NormalizeJsonUdf {
    fn name(&self) -> &str {
        "ds_normalize_json"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let rows = args.number_rows;
        let arr = args.args[0].to_array(rows)?;
        let utf8 = as_utf8(&arr)?;
        let mut out: Vec<Option<String>> = Vec::with_capacity(rows);
        for i in 0..rows {
            if utf8.is_null(i) {
                out.push(None);
            } else {
                let trimmed = utf8.value(i).trim();
                if trimmed == "null" {
                    out.push(None);
                } else {
                    out.push(Some(compact_json_slice(trimmed)));
                }
            }
        }
        Ok(ColumnarValue::Array(Arc::new(StringArray::from(out))))
    }
}

fn internal(msg: impl Into<String>) -> DataFusionError {
    DataFusionError::Internal(msg.into())
}

fn as_utf8(array: &ArrayRef) -> Result<StringArray> {
    match array.data_type() {
        DataType::Utf8 => Ok(array.as_string::<i32>().clone()),
        DataType::LargeUtf8 | DataType::Utf8View | DataType::Null => {
            Ok(cast(array, &DataType::Utf8)?.as_string::<i32>().clone())
        }
        other => Err(internal(format!(
            "expected Utf8 for dynamic column, found {other}"
        ))),
    }
}

// -----------------------------------------------------------------------------------------------
// Comparison kernels
// -----------------------------------------------------------------------------------------------

fn dyn_dyn_cmp(arrays: &[ArrayRef], negate: bool) -> Result<ArrayRef> {
    let [a, b] = arrays else {
        return Err(internal("dynamic equality takes two arguments"));
    };
    let a = as_utf8(a)?;
    let b = as_utf8(b)?;
    let n = a.len();
    let mut out: Vec<Option<bool>> = Vec::with_capacity(n);
    for i in 0..n {
        if a.is_null(i) || b.is_null(i) {
            out.push(None);
            continue;
        }
        let va = parse_json(a.value(i));
        let vb = parse_json(b.value(i));
        match (va, vb) {
            (Some(JsonVal::Null), _) | (_, Some(JsonVal::Null)) | (None, _) | (_, None) => {
                out.push(None);
            }
            (Some(va), Some(vb)) => {
                let eq = dyn_eq(&va, &vb);
                out.push(Some(if negate { !eq } else { eq }));
            }
        }
    }
    Ok(Arc::new(BooleanArray::from(out)))
}

fn dyn_scalar_cmp(arrays: &[ArrayRef], negate: bool) -> Result<ArrayRef> {
    let [dyn_col, scalar_col] = arrays else {
        return Err(internal("dynamic scalar equality takes two arguments"));
    };
    let d = as_utf8(dyn_col)?;
    let n = d.len();
    let mut out: Vec<Option<bool>> = Vec::with_capacity(n);
    match scalar_col.data_type() {
        DataType::Boolean => {
            let s = scalar_col.as_boolean();
            for i in 0..n {
                if d.is_null(i) || s.is_null(i) {
                    out.push(None);
                } else {
                    out.push(cmp_dyn_opt(
                        d.value(i),
                        negate,
                        |v| matches!(v, JsonVal::Bool(b) if *b == s.value(i)),
                    ));
                }
            }
        }
        DataType::Int32 => {
            let s = scalar_col.as_primitive::<Int32Type>();
            for i in 0..n {
                if d.is_null(i) || s.is_null(i) {
                    out.push(None);
                } else {
                    let target = DecimalNum::from_i64(i64::from(s.value(i)));
                    out.push(cmp_dyn_opt(d.value(i), negate, |v| {
                        matches!(v, JsonVal::Number(raw) if DecimalNum::parse(raw).as_ref() == Some(&target))
                    }));
                }
            }
        }
        DataType::Int64 => {
            let s = scalar_col.as_primitive::<Int64Type>();
            for i in 0..n {
                if d.is_null(i) || s.is_null(i) {
                    out.push(None);
                } else {
                    let target = DecimalNum::from_i64(s.value(i));
                    out.push(cmp_dyn_opt(d.value(i), negate, |v| {
                        matches!(v, JsonVal::Number(raw) if DecimalNum::parse(raw).as_ref() == Some(&target))
                    }));
                }
            }
        }
        DataType::Float64 => {
            let s = scalar_col.as_primitive::<Float64Type>();
            for i in 0..n {
                if d.is_null(i) || s.is_null(i) {
                    out.push(None);
                } else {
                    let target = DecimalNum::from_f64(s.value(i));
                    out.push(cmp_dyn_opt(d.value(i), negate, |v| {
                        // Non-finite real (NaN, inf, -inf) has `target == None`, so `==` is
                        // always false and `!=` is always true (D-075).
                        match (&target, v) {
                            (Some(t), JsonVal::Number(raw)) => {
                                DecimalNum::parse(raw).as_ref() == Some(t)
                            }
                            _ => false,
                        }
                    }));
                }
            }
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            let s = as_utf8(scalar_col)?;
            for i in 0..n {
                if d.is_null(i) || s.is_null(i) {
                    out.push(None);
                } else {
                    let needle = s.value(i);
                    out.push(cmp_dyn_opt(
                        d.value(i),
                        negate,
                        |v| matches!(v, JsonVal::Str(text) if text.as_ref() == needle),
                    ));
                }
            }
        }
        DataType::Null => {
            out.resize(n, None);
        }
        other => {
            return Err(internal(format!(
                "unsupported scalar type {other} in dynamic comparison"
            )));
        }
    }
    Ok(Arc::new(BooleanArray::from(out)))
}

fn cmp_dyn_opt(raw: &str, negate: bool, pred: impl FnOnce(&JsonVal<'_>) -> bool) -> Option<bool> {
    if is_json_container(raw) {
        return is_valid_json_iterative(raw).then_some(negate);
    }
    let val = parse_json(raw)?;
    if matches!(val, JsonVal::Null) {
        return None;
    }
    let eq = pred(&val);
    Some(if negate { !eq } else { eq })
}

// -----------------------------------------------------------------------------------------------
// RFC 8259 JSON parser, path lookup, and canonical equality
// -----------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum JsonVal<'a> {
    Null,
    Bool(bool),
    /// Exact raw JSON number spelling.
    Number(&'a str),
    /// Decoded UTF-8 string.
    Str(Cow<'a, str>),
    Array(Vec<JsonVal<'a>>),
    Object(Vec<(Cow<'a, str>, JsonVal<'a>)>),
}

/// Maximum nesting depth allowed when recursively parsing or comparing JSON values, matching the
/// parser's 256-level limit and preventing stack overflows on `wasm32` / debug builds.
const MAX_JSON_DEPTH: usize = 256;

/// Returns `true` if `src` starts with a JSON container (`[` or `{`) after optional whitespace.
fn is_json_container(src: &str) -> bool {
    matches!(src.trim_start().as_bytes().first(), Some(b'[' | b'{'))
}

/// Validates RFC 8259 JSON iteratively (no recursion depth limit, zero tree allocations).
fn is_valid_json_iterative(src: &str) -> bool {
    let mut p = JsonParser {
        src,
        bytes: src.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    p.skip_value().is_some() && {
        p.skip_ws();
        p.pos == p.bytes.len()
    }
}

/// Parses an entire JSON text into a [`JsonVal`]. Returns `None` if malformed or too deeply nested.
fn parse_json(src: &str) -> Option<JsonVal<'_>> {
    let mut p = JsonParser {
        src,
        bytes: src.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    let val = p.parse_value(0)?;
    p.skip_ws();
    if p.pos == p.bytes.len() {
        Some(val)
    } else {
        None
    }
}

/// Looks up `key` in a top-level JSON object (duplicate keys last-wins), returning its compact
/// JSON text or `None` if missing, not an object, malformed, or JSON `null`.
fn get_key(src: &str, key: &str) -> Option<String> {
    let mut p = JsonParser {
        src,
        bytes: src.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    if p.peek() != Some(b'{') {
        return None;
    }
    p.pos += 1;
    p.skip_ws();
    if p.peek() == Some(b'}') {
        return None;
    }
    let mut matched: Option<&str> = None;
    loop {
        p.skip_ws();
        let k = p.parse_string()?;
        p.skip_ws();
        if p.peek() != Some(b':') {
            return None;
        }
        p.pos += 1;
        p.skip_ws();
        let val_start = p.pos;
        p.skip_value()?;
        let val_end = p.pos;
        if k.as_ref() == key {
            matched = Some(&src[val_start..val_end]);
        }
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.pos += 1,
            Some(b'}') => {
                p.pos += 1;
                break;
            }
            _ => return None,
        }
    }
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return None;
    }
    let raw = matched?.trim();
    if raw == "null" {
        None
    } else {
        Some(compact_json_slice(raw))
    }
}

/// Looks up element `index` (negative counts from the end) in a top-level JSON array, returning
/// its compact JSON text or `None` if out of range, not an array, malformed, or JSON `null`.
fn get_index(src: &str, index: i64) -> Option<String> {
    let mut p = JsonParser {
        src,
        bytes: src.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    if p.peek() != Some(b'[') {
        return None;
    }
    p.pos += 1;
    p.skip_ws();
    if p.peek() == Some(b']') {
        return None;
    }
    let mut elems: Vec<&str> = Vec::new();
    loop {
        p.skip_ws();
        let val_start = p.pos;
        p.skip_value()?;
        let val_end = p.pos;
        elems.push(&src[val_start..val_end]);
        p.skip_ws();
        match p.peek() {
            Some(b',') => p.pos += 1,
            Some(b']') => {
                p.pos += 1;
                break;
            }
            _ => return None,
        }
    }
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return None;
    }
    let len = elems.len();
    let idx = if index >= 0 {
        usize::try_from(index).ok()?
    } else {
        // `i64::MIN` cannot be negated without overflow -> out of range (`None`).
        let from_end = usize::try_from(index.checked_neg()?).ok()?;
        len.checked_sub(from_end)?
    };
    let raw = elems.get(idx)?.trim();
    if raw == "null" {
        None
    } else {
        Some(compact_json_slice(raw))
    }
}

/// Strips JSON whitespace outside strings; returns `raw` unchanged when already compact.
fn compact_json_slice(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut in_str = false;
    let mut escaped = false;
    let mut has_ws = false;
    for &b in bytes {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
        } else if b == b'"' {
            in_str = true;
        } else if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            has_ws = true;
            break;
        }
    }
    if !has_ws {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut in_str = false;
    let mut escaped = false;
    for ch in raw.chars() {
        if in_str {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_str = false;
            }
        } else if ch == '"' {
            in_str = true;
            out.push(ch);
        } else if !matches!(ch, ' ' | '\t' | '\r' | '\n') {
            out.push(ch);
        }
    }
    out
}

struct JsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Option<JsonVal<'a>> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        self.skip_ws();
        match self.peek()? {
            b'n' => {
                if self.src[self.pos..].starts_with("null") {
                    self.pos += 4;
                    Some(JsonVal::Null)
                } else {
                    None
                }
            }
            b't' => {
                if self.src[self.pos..].starts_with("true") {
                    self.pos += 4;
                    Some(JsonVal::Bool(true))
                } else {
                    None
                }
            }
            b'f' => {
                if self.src[self.pos..].starts_with("false") {
                    self.pos += 5;
                    Some(JsonVal::Bool(false))
                } else {
                    None
                }
            }
            b'"' => self.parse_string().map(JsonVal::Str),
            b'[' => {
                if depth == MAX_JSON_DEPTH {
                    return None;
                }
                self.pos += 1;
                self.skip_ws();
                let mut items = Vec::new();
                if self.peek() == Some(b']') {
                    self.pos += 1;
                    return Some(JsonVal::Array(items));
                }
                loop {
                    items.push(self.parse_value(depth + 1)?);
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b']') => {
                            self.pos += 1;
                            return Some(JsonVal::Array(items));
                        }
                        _ => return None,
                    }
                }
            }
            b'{' => {
                if depth == MAX_JSON_DEPTH {
                    return None;
                }
                self.pos += 1;
                self.skip_ws();
                let mut entries = Vec::new();
                if self.peek() == Some(b'}') {
                    self.pos += 1;
                    return Some(JsonVal::Object(entries));
                }
                loop {
                    self.skip_ws();
                    let k = self.parse_string()?;
                    self.skip_ws();
                    if self.peek() != Some(b':') {
                        return None;
                    }
                    self.pos += 1;
                    let v = self.parse_value(depth + 1)?;
                    entries.push((k, v));
                    self.skip_ws();
                    match self.peek() {
                        Some(b',') => self.pos += 1,
                        Some(b'}') => {
                            self.pos += 1;
                            return Some(JsonVal::Object(entries));
                        }
                        _ => return None,
                    }
                }
            }
            b'-' | b'0'..=b'9' => {
                let start = self.pos;
                self.skip_number()?;
                Some(JsonVal::Number(&self.src[start..self.pos]))
            }
            _ => None,
        }
    }

    /// Iterative JSON value skipper using an explicit heap stack (never overflows the call stack).
    fn skip_value(&mut self) -> Option<()> {
        enum Frame {
            Array,
            Object,
        }
        let mut stack: Vec<Frame> = Vec::new();
        loop {
            self.skip_ws();
            match self.peek()? {
                b'n' => {
                    if self.src[self.pos..].starts_with("null") {
                        self.pos += 4;
                    } else {
                        return None;
                    }
                }
                b't' => {
                    if self.src[self.pos..].starts_with("true") {
                        self.pos += 4;
                    } else {
                        return None;
                    }
                }
                b'f' => {
                    if self.src[self.pos..].starts_with("false") {
                        self.pos += 5;
                    } else {
                        return None;
                    }
                }
                b'"' => self.skip_string()?,
                b'-' | b'0'..=b'9' => self.skip_number()?,
                b'[' => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b']') {
                        self.pos += 1;
                    } else {
                        stack.push(Frame::Array);
                        continue;
                    }
                }
                b'{' => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.peek() == Some(b'}') {
                        self.pos += 1;
                    } else {
                        self.skip_string()?;
                        self.skip_ws();
                        if self.peek() != Some(b':') {
                            return None;
                        }
                        self.pos += 1;
                        stack.push(Frame::Object);
                        continue;
                    }
                }
                _ => return None,
            }

            // Completed one value; unwind or advance enclosing containers.
            loop {
                let Some(top) = stack.last() else {
                    return Some(());
                };
                self.skip_ws();
                match top {
                    Frame::Array => match self.peek() {
                        Some(b',') => {
                            self.pos += 1;
                            break;
                        }
                        Some(b']') => {
                            self.pos += 1;
                            stack.pop();
                        }
                        _ => return None,
                    },
                    Frame::Object => match self.peek() {
                        Some(b',') => {
                            self.pos += 1;
                            self.skip_ws();
                            self.skip_string()?;
                            self.skip_ws();
                            if self.peek() != Some(b':') {
                                return None;
                            }
                            self.pos += 1;
                            break;
                        }
                        Some(b'}') => {
                            self.pos += 1;
                            stack.pop();
                        }
                        _ => return None,
                    },
                }
            }
        }
    }

    fn skip_string(&mut self) -> Option<()> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        while let Some(b) = self.peek() {
            self.pos += 1;
            if b == b'"' {
                return Some(());
            }
            if b < 0x20 {
                return None;
            }
            if b == b'\\' {
                let esc = self.peek()?;
                self.pos += 1;
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    b'u' => {
                        let code = self.read_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if !self.src[self.pos..].starts_with("\\u") {
                                return None;
                            }
                            self.pos += 2;
                            let low = self.read_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return None;
                            }
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return None;
                        }
                    }
                    _ => return None,
                }
            }
        }
        None
    }

    fn parse_string(&mut self) -> Option<Cow<'a, str>> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.pos += 1;
        let start = self.pos;
        // Fast path: scan until `"` or `\`.
        while let Some(b) = self.peek() {
            if b == b'"' {
                let s = &self.src[start..self.pos];
                self.pos += 1;
                return Some(Cow::Borrowed(s));
            }
            if b < 0x20 {
                return None;
            }
            if b == b'\\' {
                break;
            }
            self.pos += 1;
        }
        let mut out = self.src[start..self.pos].to_string();
        while let Some(b) = self.peek() {
            if b == b'"' {
                self.pos += 1;
                return Some(Cow::Owned(out));
            }
            if b < 0x20 {
                return None;
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = self.peek()?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{08}'),
                    b'f' => out.push('\u{0C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.read_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            // UTF-16 surrogate pair.
                            if self.src[self.pos..].starts_with("\\u") {
                                self.pos += 2;
                                let low = self.read_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let cp = 0x10000
                                        + (((u32::from(code) - 0xD800) << 10)
                                            | (u32::from(low) - 0xDC00));
                                    out.push(char::from_u32(cp)?);
                                } else {
                                    return None;
                                }
                            } else {
                                return None;
                            }
                        } else {
                            out.push(char::from_u32(u32::from(code))?);
                        }
                    }
                    _ => return None,
                }
            } else {
                let ch = self.src[self.pos..].chars().next()?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        None
    }

    fn read_hex4(&mut self) -> Option<u16> {
        let slice = self.src.get(self.pos..self.pos + 4)?;
        if !slice.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.pos += 4;
        u16::from_str_radix(slice, 16).ok()
    }

    fn skip_number(&mut self) -> Option<()> {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek()? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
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
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Some(())
    }
}

/// Canonical equality on parsed JSON values (D-075):
/// - numbers compared by exact decimal value
/// - strings compared after decoding JSON escapes
/// - arrays compared in order
/// - objects compared unordered with duplicate keys resolved last-wins
/// - no cross-kind coercion
fn dyn_eq(a: &JsonVal<'_>, b: &JsonVal<'_>) -> bool {
    match (a, b) {
        (JsonVal::Null, JsonVal::Null) => true,
        (JsonVal::Bool(x), JsonVal::Bool(y)) => x == y,
        (JsonVal::Number(x), JsonVal::Number(y)) => {
            matches!((DecimalNum::parse(x), DecimalNum::parse(y)), (Some(dx), Some(dy)) if dx == dy)
        }
        (JsonVal::Str(x), JsonVal::Str(y)) => x == y,
        (JsonVal::Array(xs), JsonVal::Array(ys)) => {
            xs.len() == ys.len() && xs.iter().zip(ys).all(|(x, y)| dyn_eq(x, y))
        }
        (JsonVal::Object(xs), JsonVal::Object(ys)) => {
            let mut mx: HashMap<&str, &JsonVal<'_>> = HashMap::with_capacity(xs.len());
            for (k, v) in xs {
                mx.insert(k.as_ref(), v);
            }
            let mut my: HashMap<&str, &JsonVal<'_>> = HashMap::with_capacity(ys.len());
            for (k, v) in ys {
                my.insert(k.as_ref(), v);
            }
            mx.len() == my.len()
                && mx
                    .iter()
                    .all(|(k, vx)| my.get(k).is_some_and(|vy| dyn_eq(vx, vy)))
        }
        _ => false,
    }
}

// -----------------------------------------------------------------------------------------------
// Exact arbitrary-precision decimal number representation
// -----------------------------------------------------------------------------------------------

/// Canonical exact decimal value of a JSON number:
/// - `Zero` represents `0`, `-0`, `0.0`, `-0.0`, `0e100`, etc.
/// - `NonZero` represents `(-1)^neg * int(digits) * 10^exp10`, where `digits` has no leading or
///   trailing zeros.
#[derive(Debug, Clone, PartialEq, Eq)]
enum DecimalNum {
    Zero,
    NonZero {
        neg: bool,
        digits: String,
        exp: DecExp,
    },
}

/// Base-10 exponent: `i128` for all normal numbers, exact big-decimal string fallback if an
/// exponent overflows `i128` (so `1e999...91 != 1e999...92`).
#[derive(Debug, Clone, PartialEq, Eq)]
enum DecExp {
    I128(i128),
    Huge { neg: bool, digits: String },
}

impl DecimalNum {
    fn from_i64(n: i64) -> Self {
        Self::parse(&n.to_string()).expect("i64 decimal string is valid")
    }

    fn from_f64(x: f64) -> Option<Self> {
        if !x.is_finite() {
            return None;
        }
        if x == 0.0 {
            return Some(DecimalNum::Zero);
        }
        // `f64::to_string` produces the shortest exact decimal round-trip representation.
        Self::parse(&x.to_string())
    }

    fn is_zero(&self) -> bool {
        matches!(self, DecimalNum::Zero)
    }

    fn parse(raw: &str) -> Option<Self> {
        let mut s = raw;
        let neg = if let Some(rest) = s.strip_prefix('-') {
            s = rest;
            true
        } else {
            false
        };
        let (mantissa, exp_raw) = match s.find(['e', 'E']) {
            Some(i) => (&s[..i], Some(&s[i + 1..])),
            None => (s, None),
        };
        let (int_part, frac_part) = match mantissa.split_once('.') {
            Some((i, f)) => (i, f),
            None => (mantissa, ""),
        };
        if int_part.is_empty() {
            return None;
        }
        let mut digits = String::with_capacity(int_part.len() + frac_part.len());
        digits.push_str(int_part);
        digits.push_str(frac_part);
        let first_nz = digits.find(|c: char| c != '0');
        let Some(first_nz) = first_nz else {
            return Some(DecimalNum::Zero);
        };
        let last_nz = digits.rfind(|c: char| c != '0').expect("has non-zero");
        let trimmed = digits[first_nz..=last_nz].to_string();
        let trailing_zeros = (digits.len() - 1 - last_nz) as i128;
        let frac_len = frac_part.len() as i128;
        let delta = trailing_zeros - frac_len;

        let exp = match exp_raw {
            None => DecExp::I128(delta),
            Some(es) => match es.parse::<i128>().ok().and_then(|e| e.checked_add(delta)) {
                Some(sum) => DecExp::I128(sum),
                None => add_huge_exp(es, delta),
            },
        };
        Some(DecimalNum::NonZero {
            neg,
            digits: trimmed,
            exp,
        })
    }

    /// Exact integer value if this number has no fractional part and fits in `i64`.
    fn exact_i64(&self) -> Option<i64> {
        match self {
            DecimalNum::Zero => Some(0),
            DecimalNum::NonZero { neg, digits, exp } => {
                let DecExp::I128(e) = *exp else {
                    return None;
                };
                if e < 0 {
                    return None;
                }
                let total_len = (digits.len() as i128).checked_add(e)?;
                if total_len > 19 {
                    return None;
                }
                let mut int_str = String::with_capacity(total_len as usize);
                int_str.push_str(digits);
                for _ in 0..e {
                    int_str.push('0');
                }
                u64_to_signed_i64(int_str.parse::<u64>().ok()?, *neg)
            }
        }
    }

    /// Truncates toward zero to an exact `i64` (returning `None` if out of `i64` range).
    fn trunc_to_i64(&self) -> Option<i64> {
        match self {
            DecimalNum::Zero => Some(0),
            DecimalNum::NonZero { neg, digits, exp } => {
                let DecExp::I128(e) = *exp else {
                    // Huge negative exponent -> magnitude < 1 -> truncates to 0;
                    // huge positive exponent -> overflows i64 -> None.
                    return match exp {
                        DecExp::Huge { neg: true, .. } => Some(0),
                        _ => None,
                    };
                };
                let int_len = (digits.len() as i128).checked_add(e)?;
                if int_len <= 0 {
                    return Some(0);
                }
                if int_len > 19 {
                    return None;
                }
                let int_str = if e >= 0 {
                    let mut s = String::with_capacity(int_len as usize);
                    s.push_str(digits);
                    for _ in 0..e {
                        s.push('0');
                    }
                    s
                } else {
                    digits[..int_len as usize].to_string()
                };
                u64_to_signed_i64(int_str.parse::<u64>().ok()?, *neg)
            }
        }
    }
}

fn u64_to_signed_i64(mag: u64, neg: bool) -> Option<i64> {
    if !neg {
        i64::try_from(mag).ok()
    } else if mag <= (i64::MAX as u64) + 1 {
        Some(0i64.wrapping_sub_unsigned(mag))
    } else {
        None
    }
}

/// Adds `delta` to an arbitrarily large signed decimal exponent string `es` and normalizes back
/// into [`DecExp::I128`] whenever the exact sum fits in `i128`.
fn add_huge_exp(es: &str, delta: i128) -> DecExp {
    let (a_neg, a_rest) = if let Some(r) = es.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = es.strip_prefix('+') {
        (false, r)
    } else {
        (false, es)
    };
    let a_digits = trim_leading_zeros(a_rest);
    let (b_neg, b_mag) = (delta < 0, delta.unsigned_abs().to_string());
    let (res_neg, res_digits) = signed_decimal_add(a_neg, a_digits, b_neg, &b_mag);
    let formatted = if res_neg && res_digits != "0" {
        format!("-{res_digits}")
    } else {
        res_digits.clone()
    };
    if let Ok(v) = formatted.parse::<i128>() {
        DecExp::I128(v)
    } else {
        DecExp::Huge {
            neg: res_neg,
            digits: res_digits,
        }
    }
}

fn trim_leading_zeros(s: &str) -> &str {
    let t = s.trim_start_matches('0');
    if t.is_empty() { "0" } else { t }
}

/// Exact signed decimal addition `(a_neg, a) + (b_neg, b)` on unsigned base-10 digit strings.
fn signed_decimal_add(a_neg: bool, a: &str, b_neg: bool, b: &str) -> (bool, String) {
    if a_neg == b_neg {
        let sum = add_decimal_mag(a, b);
        (a_neg && sum != "0", sum)
    } else {
        match cmp_decimal_mag(a, b) {
            std::cmp::Ordering::Equal => (false, "0".to_string()),
            std::cmp::Ordering::Greater => (a_neg, sub_decimal_mag(a, b)),
            std::cmp::Ordering::Less => (b_neg, sub_decimal_mag(b, a)),
        }
    }
}

fn cmp_decimal_mag(a: &str, b: &str) -> std::cmp::Ordering {
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

fn add_decimal_mag(a: &str, b: &str) -> String {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    let mut i = ab.len();
    let mut j = bb.len();
    let mut carry = 0u8;
    let mut out = Vec::with_capacity(ab.len().max(bb.len()) + 1);
    while i > 0 || j > 0 || carry > 0 {
        let da = if i > 0 {
            i -= 1;
            ab[i] - b'0'
        } else {
            0
        };
        let db = if j > 0 {
            j -= 1;
            bb[j] - b'0'
        } else {
            0
        };
        let s = da + db + carry;
        out.push(b'0' + (s % 10));
        carry = s / 10;
    }
    out.reverse();
    let s = String::from_utf8(out).expect("ascii digits");
    trim_leading_zeros(&s).to_string()
}

/// Exact subtraction `a - b` assuming `a >= b` as unsigned decimal digit strings.
fn sub_decimal_mag(a: &str, b: &str) -> String {
    let (ab, bb) = (a.as_bytes(), b.as_bytes());
    let mut i = ab.len();
    let mut j = bb.len();
    let mut borrow = 0i16;
    let mut out = Vec::with_capacity(ab.len());
    while i > 0 {
        i -= 1;
        let da = i16::from(ab[i] - b'0') - borrow;
        let db = if j > 0 {
            j -= 1;
            i16::from(bb[j] - b'0')
        } else {
            0
        };
        let d = if da < db {
            borrow = 1;
            da + 10 - db
        } else {
            borrow = 0;
            da - db
        };
        out.push(b'0' + (d as u8));
    }
    out.reverse();
    let s = String::from_utf8(out).expect("ascii digits");
    trim_leading_zeros(&s).to_string()
}

// -----------------------------------------------------------------------------------------------
// Scalar conversions & predicates on `dynamic` JSON text
// -----------------------------------------------------------------------------------------------

fn is_empty_json(raw: &str) -> bool {
    if is_json_container(raw) {
        return !is_valid_json_iterative(raw);
    }
    match parse_json(raw) {
        Some(JsonVal::Null) | None => true,
        Some(JsonVal::Str(s)) => s.is_empty(),
        _ => false,
    }
}

fn dyn_to_string(raw: &str) -> Option<String> {
    if is_json_container(raw) {
        return is_valid_json_iterative(raw).then(|| compact_json_slice(raw.trim()));
    }
    match parse_json(raw)? {
        JsonVal::Null => None,
        JsonVal::Str(s) => Some(s.into_owned()),
        JsonVal::Bool(b) => Some(if b { "true" } else { "false" }.to_string()),
        JsonVal::Number(num_raw) => Some(format_json_number_as_string(num_raw)),
        JsonVal::Array(_) | JsonVal::Object(_) => Some(compact_json_slice(raw.trim())),
    }
}

/// Formats a JSON number the way §7 `to_string` does: `2.0` -> `"2"`, `-0.0` -> `"0"`, exact
/// digits for integers fitting in `i64`, and raw spelling for out-of-range numbers like
/// `18446744073709551615` or `1e400` (D-075).
fn format_json_number_as_string(raw: &str) -> String {
    let Some(dec) = DecimalNum::parse(raw) else {
        return raw.to_string();
    };
    if dec.is_zero() {
        return "0".to_string();
    }
    if let Some(n) = dec.exact_i64() {
        return n.to_string();
    }
    // Non-negative exponent that didn't fit in `i64`: integer outside `i64` (e.g.
    // `18446744073709551615`, `1e400`) -> keep raw spelling.
    if let DecimalNum::NonZero { exp, .. } = &dec {
        let is_integer = match exp {
            DecExp::I128(e) => *e >= 0,
            DecExp::Huge { neg, .. } => !*neg,
        };
        if is_integer {
            return raw.to_string();
        }
    }
    match raw.parse::<f64>() {
        Ok(x) if x.is_finite() && x != 0.0 => x.to_string(),
        _ => raw.to_string(),
    }
}

fn dyn_to_long(raw: &str) -> Option<i64> {
    if is_json_container(raw) {
        return None;
    }
    match parse_json(raw)? {
        JsonVal::Number(num_raw) => DecimalNum::parse(num_raw)?.trunc_to_i64(),
        JsonVal::Str(s) => s.trim().parse::<i64>().ok(),
        JsonVal::Bool(b) => Some(i64::from(b)),
        JsonVal::Null | JsonVal::Array(_) | JsonVal::Object(_) => None,
    }
}

fn dyn_to_real(raw: &str) -> Option<f64> {
    if is_json_container(raw) {
        return None;
    }
    match parse_json(raw)? {
        JsonVal::Number(num_raw) => num_raw.parse::<f64>().ok().filter(|x| x.is_finite()),
        JsonVal::Str(s) => s.trim().parse::<f64>().ok(),
        JsonVal::Bool(b) => Some(f64::from(u8::from(b))),
        JsonVal::Null | JsonVal::Array(_) | JsonVal::Object(_) => None,
    }
}

fn dyn_to_bool(raw: &str) -> Option<bool> {
    if is_json_container(raw) {
        return None;
    }
    match parse_json(raw)? {
        JsonVal::Bool(b) => Some(b),
        JsonVal::Number(num_raw) => DecimalNum::parse(num_raw).map(|d| !d.is_zero()),
        JsonVal::Str(s) => {
            let trimmed = s.trim();
            if trimmed.eq_ignore_ascii_case("true") {
                Some(true)
            } else if trimmed.eq_ignore_ascii_case("false") {
                Some(false)
            } else {
                None
            }
        }
        JsonVal::Null | JsonVal::Array(_) | JsonVal::Object(_) => None,
    }
}

fn dyn_to_datetime(raw: &str) -> Option<i64> {
    if is_json_container(raw) {
        return None;
    }
    match parse_json(raw)? {
        JsonVal::Str(s) => parse_literal(&s, "datetime"),
        _ => None,
    }
}

fn dyn_to_timespan(raw: &str) -> Option<i64> {
    if is_json_container(raw) {
        return None;
    }
    match parse_json(raw)? {
        JsonVal::Str(s) => parse_literal(&s, "timespan"),
        _ => None,
    }
}

// -----------------------------------------------------------------------------------------------
// Arrow nested/scalar -> compact RFC 8259 JSON serialization (D-074)
// -----------------------------------------------------------------------------------------------

fn write_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_arrow_value(out: &mut String, array: &dyn Array, field: &Field, row: usize) -> Result<()> {
    if array.is_null(row) {
        out.push_str("null");
        return Ok(());
    }
    match field.data_type() {
        DataType::Null => out.push_str("null"),
        DataType::Boolean => {
            out.push_str(if array.as_boolean().value(row) {
                "true"
            } else {
                "false"
            });
        }
        DataType::Int8 => {
            let _ = write!(out, "{}", array.as_primitive::<Int8Type>().value(row));
        }
        DataType::Int16 => {
            let _ = write!(out, "{}", array.as_primitive::<Int16Type>().value(row));
        }
        DataType::Int32 => {
            let _ = write!(out, "{}", array.as_primitive::<Int32Type>().value(row));
        }
        DataType::Int64 => {
            let _ = write!(out, "{}", array.as_primitive::<Int64Type>().value(row));
        }
        DataType::UInt8 => {
            let _ = write!(out, "{}", array.as_primitive::<UInt8Type>().value(row));
        }
        DataType::UInt16 => {
            let _ = write!(out, "{}", array.as_primitive::<UInt16Type>().value(row));
        }
        DataType::UInt32 => {
            let _ = write!(out, "{}", array.as_primitive::<UInt32Type>().value(row));
        }
        DataType::UInt64 => {
            // Exact JSON digits — never fails with DS4003 even above `i64::MAX` (D-074).
            let _ = write!(out, "{}", array.as_primitive::<UInt64Type>().value(row));
        }
        DataType::Float16 => {
            write_finite_f64_or_null(out, array.as_primitive::<Float16Type>().value(row).to_f64());
        }
        DataType::Float32 => {
            write_finite_f64_or_null(
                out,
                f64::from(array.as_primitive::<Float32Type>().value(row)),
            );
        }
        DataType::Float64 => {
            write_finite_f64_or_null(out, array.as_primitive::<Float64Type>().value(row));
        }
        DataType::Decimal32(_, scale) => {
            let v = f64::from(array.as_primitive::<Decimal32Type>().value(row));
            write_finite_f64_or_null(out, scale_f64(v, *scale));
        }
        DataType::Decimal64(_, scale) => {
            let v = array.as_primitive::<Decimal64Type>().value(row) as f64;
            write_finite_f64_or_null(out, scale_f64(v, *scale));
        }
        DataType::Decimal128(_, scale) => {
            let v = array.as_primitive::<Decimal128Type>().value(row) as f64;
            write_finite_f64_or_null(out, scale_f64(v, *scale));
        }
        DataType::Decimal256(_, scale) => {
            let raw = array
                .as_primitive::<Decimal256Type>()
                .value(row)
                .to_string();
            let v = raw.parse::<f64>().unwrap_or(f64::NAN);
            write_finite_f64_or_null(out, scale_f64(v, *scale));
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            let s = utf8_value(array, row)?;
            if field.extension_type_name() == Some(JSON_EXTENSION) {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    out.push_str("null");
                } else if is_valid_json_iterative(trimmed) {
                    out.push_str(&compact_json_slice(trimmed));
                } else {
                    write_json_string(out, s);
                }
            } else {
                write_json_string(out, s);
            }
        }
        DataType::Dictionary(_, _) => {
            let sliced = array.slice(row, 1);
            let cast_arr = cast(&sliced, &DataType::Utf8)?;
            if cast_arr.is_null(0) {
                out.push_str("null");
            } else {
                let s = cast_arr.as_string::<i32>().value(0);
                write_json_string(out, s);
            }
        }
        DataType::Timestamp(unit, _) => {
            let us = timestamp_micros(array, *unit, row);
            write_json_string(out, &datascript_engine::table::format_datetime(us));
        }
        DataType::Date32 => {
            let days = i64::from(array.as_primitive::<Date32Type>().value(row));
            let us = days.saturating_mul(86_400_000_000);
            write_json_string(out, &datascript_engine::table::format_datetime(us));
        }
        DataType::Date64 => {
            let ms = array.as_primitive::<Date64Type>().value(row);
            let us = ms.saturating_mul(1_000);
            write_json_string(out, &datascript_engine::table::format_datetime(us));
        }
        DataType::Duration(unit) => {
            let us = duration_micros(array, *unit, row);
            write_json_string(out, &datascript_engine::table::format_timespan(us));
        }
        DataType::Struct(fields) => {
            let sa = array
                .as_any()
                .downcast_ref::<StructArray>()
                .ok_or_else(|| internal("expected StructArray"))?;
            out.push('{');
            for (idx, (child_field, child_arr)) in fields.iter().zip(sa.columns()).enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_string(out, child_field.name());
                out.push(':');
                write_arrow_value(out, child_arr.as_ref(), child_field.as_ref(), row)?;
            }
            out.push('}');
        }
        DataType::List(item_field) => {
            let la = array
                .as_any()
                .downcast_ref::<ListArray>()
                .ok_or_else(|| internal("expected ListArray"))?;
            let offsets = la.value_offsets();
            let start = offsets[row] as usize;
            let end = offsets[row + 1] as usize;
            let values = la.values();
            out.push('[');
            for (idx, pos) in (start..end).enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_arrow_value(out, values.as_ref(), item_field.as_ref(), pos)?;
            }
            out.push(']');
        }
        DataType::LargeList(item_field) => {
            let la = array
                .as_any()
                .downcast_ref::<LargeListArray>()
                .ok_or_else(|| internal("expected LargeListArray"))?;
            let offsets = la.value_offsets();
            let start = offsets[row] as usize;
            let end = offsets[row + 1] as usize;
            let values = la.values();
            out.push('[');
            for (idx, pos) in (start..end).enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_arrow_value(out, values.as_ref(), item_field.as_ref(), pos)?;
            }
            out.push(']');
        }
        DataType::Map(entries_field, _) => {
            let ma = array
                .as_any()
                .downcast_ref::<MapArray>()
                .ok_or_else(|| internal("expected MapArray"))?;
            let DataType::Struct(kv_fields) = entries_field.data_type() else {
                return Err(internal("expected Struct entries in MapArray"));
            };
            let key_field = &kv_fields[0];
            let val_field = &kv_fields[1];
            let keys = ma.keys();
            let vals = ma.values();
            let offsets = ma.value_offsets();
            let start = offsets[row] as usize;
            let end = offsets[row + 1] as usize;
            // Null keys are skipped; duplicate keys resolve last-wins keeping written order (D-074).
            let mut entries: Vec<(String, String)> = Vec::new();
            let mut index_by_key: HashMap<String, usize> = HashMap::new();
            for pos in start..end {
                if ma.entries().is_null(pos) || keys.is_null(pos) {
                    continue;
                }
                let Some(k) = arrow_map_key_to_string(keys.as_ref(), key_field.as_ref(), pos)?
                else {
                    continue;
                };
                let mut v = String::new();
                write_arrow_value(&mut v, vals.as_ref(), val_field.as_ref(), pos)?;
                if let Some(&slot) = index_by_key.get(&k) {
                    entries[slot].1 = v;
                } else {
                    index_by_key.insert(k.clone(), entries.len());
                    entries.push((k, v));
                }
            }
            out.push('{');
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_string(out, k);
                out.push(':');
                out.push_str(v);
            }
            out.push('}');
        }
        other => {
            return Err(internal(format!(
                "unsupported Arrow type {other} inside dynamic column"
            )));
        }
    }
    Ok(())
}

/// Stringifies a primitive Arrow `Map` key using §7 `to_string` rules (D-074), returning `None`
/// for a logical dictionary null (valid key pointing at a null dictionary value).
fn arrow_map_key_to_string(array: &dyn Array, field: &Field, row: usize) -> Result<Option<String>> {
    if let DataType::Dictionary(_, _) = field.data_type() {
        let sliced = array.slice(row, 1);
        let cast_arr = cast(&sliced, &DataType::Utf8)?;
        if cast_arr.is_null(0) {
            return Ok(None);
        }
        return Ok(Some(cast_arr.as_string::<i32>().value(0).to_string()));
    }
    Ok(Some(match field.data_type() {
        DataType::Boolean => if array.as_boolean().value(row) {
            "true"
        } else {
            "false"
        }
        .to_string(),
        DataType::Int8 => array.as_primitive::<Int8Type>().value(row).to_string(),
        DataType::Int16 => array.as_primitive::<Int16Type>().value(row).to_string(),
        DataType::Int32 => array.as_primitive::<Int32Type>().value(row).to_string(),
        DataType::Int64 => array.as_primitive::<Int64Type>().value(row).to_string(),
        DataType::UInt8 => array.as_primitive::<UInt8Type>().value(row).to_string(),
        DataType::UInt16 => array.as_primitive::<UInt16Type>().value(row).to_string(),
        DataType::UInt32 => array.as_primitive::<UInt32Type>().value(row).to_string(),
        DataType::UInt64 => array.as_primitive::<UInt64Type>().value(row).to_string(),
        DataType::Float16 => array
            .as_primitive::<Float16Type>()
            .value(row)
            .to_f64()
            .to_string(),
        DataType::Float32 => f64::from(array.as_primitive::<Float32Type>().value(row)).to_string(),
        DataType::Float64 => array.as_primitive::<Float64Type>().value(row).to_string(),
        DataType::Decimal32(_, scale) => {
            let v = f64::from(array.as_primitive::<Decimal32Type>().value(row));
            scale_f64(v, *scale).to_string()
        }
        DataType::Decimal64(_, scale) => {
            let v = array.as_primitive::<Decimal64Type>().value(row) as f64;
            scale_f64(v, *scale).to_string()
        }
        DataType::Decimal128(_, scale) => {
            let v = array.as_primitive::<Decimal128Type>().value(row) as f64;
            scale_f64(v, *scale).to_string()
        }
        DataType::Decimal256(_, scale) => {
            let raw = array
                .as_primitive::<Decimal256Type>()
                .value(row)
                .to_string();
            let v = raw.parse::<f64>().unwrap_or(f64::NAN);
            scale_f64(v, *scale).to_string()
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            utf8_value(array, row)?.to_string()
        }
        DataType::Timestamp(unit, _) => {
            datascript_engine::table::format_datetime(timestamp_micros(array, *unit, row))
        }
        DataType::Date32 => {
            let days = i64::from(array.as_primitive::<Date32Type>().value(row));
            datascript_engine::table::format_datetime(days.saturating_mul(86_400_000_000))
        }
        DataType::Date64 => {
            let ms = array.as_primitive::<Date64Type>().value(row);
            datascript_engine::table::format_datetime(ms.saturating_mul(1_000))
        }
        DataType::Duration(unit) => {
            datascript_engine::table::format_timespan(duration_micros(array, *unit, row))
        }
        other => {
            return Err(internal(format!("unsupported Arrow Map key type {other}")));
        }
    }))
}

fn utf8_value(array: &dyn Array, row: usize) -> Result<&str> {
    match array.data_type() {
        DataType::Utf8 => Ok(array.as_string::<i32>().value(row)),
        DataType::LargeUtf8 => Ok(array.as_string::<i64>().value(row)),
        DataType::Utf8View => Ok(array.as_string_view().value(row)),
        other => Err(internal(format!("expected string array, found {other}"))),
    }
}

fn write_finite_f64_or_null(out: &mut String, x: f64) {
    if x.is_finite() {
        let _ = write!(out, "{x}");
    } else {
        out.push_str("null");
    }
}

fn scale_f64(v: f64, scale: i8) -> f64 {
    let s = i32::from(scale);
    if s >= 0 {
        v / 10_f64.powi(s)
    } else {
        v * 10_f64.powi(-s)
    }
}

fn timestamp_micros(array: &dyn Array, unit: TimeUnit, row: usize) -> i64 {
    match unit {
        TimeUnit::Second => array
            .as_primitive::<TimestampSecondType>()
            .value(row)
            .saturating_mul(1_000_000),
        TimeUnit::Millisecond => array
            .as_primitive::<TimestampMillisecondType>()
            .value(row)
            .saturating_mul(1_000),
        TimeUnit::Microsecond => array.as_primitive::<TimestampMicrosecondType>().value(row),
        TimeUnit::Nanosecond => array.as_primitive::<TimestampNanosecondType>().value(row) / 1_000,
    }
}

fn duration_micros(array: &dyn Array, unit: TimeUnit, row: usize) -> i64 {
    match unit {
        TimeUnit::Second => array
            .as_primitive::<DurationSecondType>()
            .value(row)
            .saturating_mul(1_000_000),
        TimeUnit::Millisecond => array
            .as_primitive::<DurationMillisecondType>()
            .value(row)
            .saturating_mul(1_000),
        TimeUnit::Microsecond => array.as_primitive::<DurationMicrosecondType>().value(row),
        TimeUnit::Nanosecond => array.as_primitive::<DurationNanosecondType>().value(row) / 1_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_number_equality_and_distinctness() {
        let eq = |a: &str, b: &str| dyn_eq(&parse_json(a).unwrap(), &parse_json(b).unwrap());
        assert!(eq("1", "1.0"));
        assert!(eq("1", "1e0"));
        assert!(eq("100", "1e2"));
        assert!(eq("-0.0", "0"));
        assert!(eq("0.0e50", "-0"));
        assert!(!eq("9007199254740992", "9007199254740993"));
        assert!(!eq("1e400", "1e401"));
        assert!(!eq("1e-400", "0"));
        assert!(eq("1e400", "10e399"));
        assert!(!eq("\"1\"", "1"));
        assert!(!eq("true", "1"));
    }

    #[test]
    fn canonical_object_and_unicode_equality() {
        let eq = |a: &str, b: &str| dyn_eq(&parse_json(a).unwrap(), &parse_json(b).unwrap());
        assert!(eq(r#"{"a":1,"b":2}"#, r#"{"b":2,"a":1}"#));
        assert!(eq(r#"{"a":1,"a":2}"#, r#"{"a":2}"#));
        assert!(eq(r#""\u00e9""#, r#""é""#));
        assert!(eq(r#""\uD83D\uDE00""#, r#""😀""#));
        assert!(!eq("[1,2]", "[2,1]"));
    }

    #[test]
    fn path_and_index_lookup_edges() {
        assert_eq!(get_key(r#"{"a":1,"a":2}"#, "a").as_deref(), Some("2"));
        assert_eq!(get_key(r#"{"":42}"#, "").as_deref(), Some("42"));
        assert_eq!(get_key(r#"{"a":null}"#, "a"), None);
        assert_eq!(get_key(r#"[1,2]"#, "0"), None);
        assert_eq!(get_index("[10,20,30]", 0).as_deref(), Some("10"));
        assert_eq!(get_index("[10,20,30]", -1).as_deref(), Some("30"));
        assert_eq!(get_index("[10,20,30]", -3).as_deref(), Some("10"));
        assert_eq!(get_index("[10,20,30]", -4), None);
        assert_eq!(get_index("[10,20,30]", i64::MIN), None);
        assert_eq!(get_index("[null]", 0), None);
        assert_eq!(get_index(r#"{"0":1}"#, 0), None);
    }

    #[test]
    fn conversions_handle_exact_big_numbers_and_specials() {
        assert_eq!(dyn_to_long("9223372036854775807.0"), Some(i64::MAX));
        assert_eq!(dyn_to_long("-9223372036854775808.9"), Some(i64::MIN));
        assert_eq!(dyn_to_long("9007199254740993.5"), Some(9007199254740993));
        assert_eq!(dyn_to_long("9223372036854775808.0"), None);
        assert_eq!(dyn_to_long("18446744073709551615"), None);
        assert_eq!(dyn_to_long("1e400"), None);
        assert_eq!(dyn_to_long("1e-400"), Some(0));

        assert_eq!(dyn_to_real("1e400"), None);
        assert!(dyn_to_real("18446744073709551615").is_some());

        assert_eq!(dyn_to_bool("0"), Some(false));
        assert_eq!(dyn_to_bool("-0.0"), Some(false));
        assert_eq!(dyn_to_bool("1e400"), Some(true));
        assert_eq!(dyn_to_bool("1e-400"), Some(true));
        assert_eq!(dyn_to_bool("18446744073709551615"), Some(true));
        assert_eq!(dyn_to_bool("[]"), None);

        assert_eq!(dyn_to_string("2.0").as_deref(), Some("2"));
        assert_eq!(dyn_to_string("-0.0").as_deref(), Some("0"));
        assert_eq!(
            dyn_to_string("18446744073709551615").as_deref(),
            Some("18446744073709551615")
        );
        assert_eq!(dyn_to_string("1e400").as_deref(), Some("1e400"));
        assert_eq!(dyn_to_string(r#""hi""#).as_deref(), Some("hi"));
        assert_eq!(dyn_to_string(r#"{"a":1}"#).as_deref(), Some(r#"{"a":1}"#));

        assert!(is_empty_json(r#""""#));
        assert!(is_empty_json("null"));
        assert!(!is_empty_json("[]"));
        assert!(!is_empty_json("{}"));
        assert!(!is_empty_json("0"));
    }

    #[test]
    fn huge_exponent_decimal_equality() {
        let eq = |a: &str, b: &str| dyn_eq(&parse_json(a).unwrap(), &parse_json(b).unwrap());
        let big = "9".repeat(45);
        let big_minus_1 = format!("{}8", "9".repeat(44));
        assert!(!eq(&format!("1e{big}"), &format!("10e{big}")));
        assert!(eq(&format!("1e{big}"), &format!("10e{big_minus_1}")));
        assert!(eq(
            "1e170141183460469231731687303715884105727",
            "0.1e170141183460469231731687303715884105728"
        ));
        assert!(eq(&format!("1e-{big}"), &format!("0.1e-{big_minus_1}")));
        assert!(!eq(&format!("1e-{big}"), &format!("10e-{big}")));
    }

    #[test]
    fn deep_json_and_malformed_strings() {
        let too_deep = format!("{}1{}", "[".repeat(600), "]".repeat(600));
        assert!(parse_json(&too_deep).is_none());

        // `skip_value` is iterative so skipping a 5,000-level sibling never overflows the stack.
        let deep_sibling = format!(
            "{{\"skip\":{}1{},\"target\":42}}",
            "[".repeat(5_000),
            "]".repeat(5_000)
        );
        assert_eq!(get_key(&deep_sibling, "target").as_deref(), Some("42"));

        // Invalid escapes and unescaped control characters are rejected.
        for bad in [
            r#""\u+041""#,
            "\"raw\nnewline\"",
            r#""\x""#,
            r#""a\u""#,
            r#""\uD800""#,
        ] {
            assert!(parse_json(bad).is_none(), "expected rejection for {bad}");
            let obj = format!(r#"{{"bad":{bad},"ok":1}}"#);
            assert!(
                get_key(&obj, "ok").is_none(),
                "expected skip_string rejection for {bad}"
            );
        }
    }

    #[test]
    fn arrow_to_dynamic_map_edge_cases_and_nested_arrow_json() {
        use arrow_schema::extension::EXTENSION_TYPE_NAME_KEY;
        use datafusion::arrow::buffer::OffsetBuffer;

        // Map with Float64 keys including NaN, +inf, and -inf.
        let key_field = Arc::new(Field::new("keys", DataType::Float64, false));
        let val_field = Arc::new(Field::new("values", DataType::Int32, true));
        let entries_fields = arrow_schema::Fields::from(vec![key_field.clone(), val_field.clone()]);
        let entries_field = Arc::new(Field::new(
            "entries",
            DataType::Struct(entries_fields.clone()),
            false,
        ));
        let entries = StructArray::try_new(
            entries_fields,
            vec![
                Arc::new(Float64Array::from(vec![
                    1.5,
                    f64::NAN,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                ])) as ArrayRef,
                Arc::new(Int32Array::from(vec![Some(1), Some(2), Some(3), Some(4)])) as ArrayRef,
            ],
            None,
        )
        .unwrap();
        let map = MapArray::try_new(
            entries_field.clone(),
            OffsetBuffer::new(vec![0i32, 4].into()),
            entries,
            None,
            false,
        )
        .unwrap();
        let map_field = Field::new("m", DataType::Map(entries_field, false), true);
        let mut out = String::new();
        write_arrow_value(&mut out, &map, &map_field, 0).unwrap();
        assert_eq!(out, r#"{"1.5":1,"NaN":2,"inf":3,"-inf":4}"#);

        // Struct containing a nested `arrow.json` field embeds raw compact JSON rather than quoting.
        let json_child = Arc::new(Field::new("raw", DataType::Utf8, true).with_metadata(
            HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                JSON_EXTENSION.to_string(),
            )]),
        ));
        let struct_fields = arrow_schema::Fields::from(vec![json_child]);
        let sa = StructArray::try_new(
            struct_fields.clone(),
            vec![Arc::new(StringArray::from(vec![Some("{ \"x\": [1, 2] }")])) as ArrayRef],
            None,
        )
        .unwrap();
        let struct_field = Field::new("s", DataType::Struct(struct_fields), true);
        let mut out = String::new();
        write_arrow_value(&mut out, &sa, &struct_field, 0).unwrap();
        assert_eq!(out, r#"{"raw":{"x":[1,2]}}"#);
    }

    #[test]
    fn malformed_nested_arrow_json_does_not_corrupt_enclosing_struct() {
        use arrow_schema::extension::EXTENSION_TYPE_NAME_KEY;

        let json_child = Arc::new(Field::new("raw", DataType::Utf8, true).with_metadata(
            HashMap::from([(
                EXTENSION_TYPE_NAME_KEY.to_string(),
                JSON_EXTENSION.to_string(),
            )]),
        ));
        let ok_child = Arc::new(Field::new("ok", DataType::Int64, true));
        let struct_fields = arrow_schema::Fields::from(vec![json_child, ok_child]);
        let sa = StructArray::try_new(
            struct_fields.clone(),
            vec![
                Arc::new(StringArray::from(vec![Some("{bad")])) as ArrayRef,
                Arc::new(Int64Array::from(vec![Some(1)])) as ArrayRef,
            ],
            None,
        )
        .unwrap();
        let struct_field = Field::new("s", DataType::Struct(struct_fields), true);
        let mut out = String::new();
        write_arrow_value(&mut out, &sa, &struct_field, 0).unwrap();
        assert_eq!(out, r#"{"raw":"{bad","ok":1}"#);
        assert_eq!(get_key(&out, "ok").as_deref(), Some("1"));
        assert_eq!(get_key(&out, "raw").as_deref(), Some(r#""{bad""#));
    }

    #[test]
    fn deep_valid_containers_handled_by_isempty_tostring_and_scalar_cmp() {
        let deep = format!("{}1{}", "[".repeat(600), "]".repeat(600));
        assert!(!is_empty_json(&deep));
        assert_eq!(dyn_to_string(&deep).as_deref(), Some(deep.as_str()));
        assert_eq!(cmp_dyn_opt(&deep, false, |_| true), Some(false));
        assert_eq!(cmp_dyn_opt(&deep, true, |_| true), Some(true));
        assert_eq!(dyn_to_long(&deep), None);
        assert_eq!(dyn_to_real(&deep), None);
        assert_eq!(dyn_to_bool(&deep), None);
        assert_eq!(dyn_to_datetime(&deep), None);
        assert_eq!(dyn_to_timespan(&deep), None);

        // Trailing garbage after closing delimiter is rejected by get_key and get_index.
        assert_eq!(get_key(r#"{"a":1} trailing"#, "a"), None);
        assert_eq!(get_index(r#"[1,2] trailing"#, 0), None);
    }

    #[test]
    fn dictionary_logical_nulls_serialize_as_null_and_skip_map_keys() {
        use datafusion::arrow::array::DictionaryArray;
        use datafusion::arrow::buffer::OffsetBuffer;

        // Non-null keys [0, 1] pointing to dictionary values [None, Some("ok")].
        let keys = Int32Array::from(vec![0, 1]);
        let dict_vals = Arc::new(StringArray::from(vec![None, Some("ok")])) as ArrayRef;
        let dict = DictionaryArray::try_new(keys, dict_vals).unwrap();
        let dict_type = DataType::Dictionary(Box::new(DataType::Int32), Box::new(DataType::Utf8));
        let dict_field = Field::new("d", dict_type.clone(), true);

        let mut out0 = String::new();
        write_arrow_value(&mut out0, &dict, &dict_field, 0).unwrap();
        assert_eq!(out0, "null");
        let mut out1 = String::new();
        write_arrow_value(&mut out1, &dict, &dict_field, 1).unwrap();
        assert_eq!(out1, r#""ok""#);

        // Logical dictionary null key returns `Ok(None)` so `MapArray` skips it per D-074.
        assert_eq!(
            arrow_map_key_to_string(&dict, &dict_field, 0).unwrap(),
            None
        );
        assert_eq!(
            arrow_map_key_to_string(&dict, &dict_field, 1).unwrap(),
            Some("ok".to_string())
        );

        // Valid dictionary keys in a `MapArray` serialize cleanly with last-wins duplicate keys.
        let map_keys = DictionaryArray::try_new(
            Int32Array::from(vec![0, 1, 0]),
            Arc::new(StringArray::from(vec!["a", "b"])) as ArrayRef,
        )
        .unwrap();
        let key_field = Arc::new(Field::new("keys", dict_type, false));
        let val_field = Arc::new(Field::new("values", DataType::Int32, true));
        let entries_fields = arrow_schema::Fields::from(vec![key_field, val_field]);
        let entries_field = Arc::new(Field::new(
            "entries",
            DataType::Struct(entries_fields.clone()),
            false,
        ));
        let entries = StructArray::try_new(
            entries_fields,
            vec![
                Arc::new(map_keys) as ArrayRef,
                Arc::new(Int32Array::from(vec![Some(10), Some(20), Some(30)])) as ArrayRef,
            ],
            None,
        )
        .unwrap();
        let map = MapArray::try_new(
            entries_field.clone(),
            OffsetBuffer::new(vec![0i32, 3].into()),
            entries,
            None,
            false,
        )
        .unwrap();
        let map_field = Field::new("m", DataType::Map(entries_field, false), true);
        let mut out = String::new();
        write_arrow_value(&mut out, &map, &map_field, 0).unwrap();
        assert_eq!(out, r#"{"a":30,"b":20}"#);
    }

    #[test]
    fn write_arrow_value_and_map_keys_cover_numeric_temporal_and_dictionary_types() {
        use datafusion::arrow::array::{
            Date32Array, Date64Array, Decimal32Array, Decimal64Array, Decimal256Array,
            DictionaryArray, DurationMillisecondArray, DurationNanosecondArray,
            DurationSecondArray, Float16Array, Float32Array, Int8Array, Int16Array,
            LargeStringArray, StringViewArray, TimestampMillisecondArray, TimestampNanosecondArray,
            TimestampSecondArray, UInt8Array, UInt16Array, UInt32Array,
        };
        use datafusion::arrow::datatypes::{ArrowPrimitiveType, i256};
        type F16 = <Float16Type as ArrowPrimitiveType>::Native;

        let check_both = |arr: &dyn Array, dt: DataType, expected_val: &str, expected_key: &str| {
            let field = Field::new("f", dt, true);
            let mut out = String::new();
            write_arrow_value(&mut out, arr, &field, 0).unwrap();
            assert_eq!(out, expected_val, "write_arrow_value for {field:?}");
            let key = arrow_map_key_to_string(arr, &field, 0).unwrap();
            assert_eq!(
                key.as_deref(),
                Some(expected_key),
                "arrow_map_key_to_string for {field:?}"
            );
        };

        // Signed and unsigned integer widths.
        check_both(&Int8Array::from(vec![-8i8]), DataType::Int8, "-8", "-8");
        check_both(
            &Int16Array::from(vec![-16i16]),
            DataType::Int16,
            "-16",
            "-16",
        );
        check_both(
            &Int32Array::from(vec![-32i32]),
            DataType::Int32,
            "-32",
            "-32",
        );
        check_both(&UInt8Array::from(vec![8u8]), DataType::UInt8, "8", "8");
        check_both(
            &UInt16Array::from(vec![16u16]),
            DataType::UInt16,
            "16",
            "16",
        );
        check_both(
            &UInt32Array::from(vec![32u32]),
            DataType::UInt32,
            "32",
            "32",
        );

        // Float16 and Float32 (finite values + non-finite values serialize as `null` in JSON).
        check_both(
            &Float16Array::from(vec![F16::from_f32(1.5)]),
            DataType::Float16,
            "1.5",
            "1.5",
        );
        let f16_non_finite = Float16Array::from(vec![F16::NAN, F16::INFINITY]);
        let f16_field = Field::new("f", DataType::Float16, true);
        let mut out = String::new();
        write_arrow_value(&mut out, &f16_non_finite, &f16_field, 0).unwrap();
        assert_eq!(out, "null");
        out.clear();
        write_arrow_value(&mut out, &f16_non_finite, &f16_field, 1).unwrap();
        assert_eq!(out, "null");

        check_both(
            &Float32Array::from(vec![2.25f32]),
            DataType::Float32,
            "2.25",
            "2.25",
        );
        let f32_non_finite = Float32Array::from(vec![f32::NEG_INFINITY]);
        let f32_field = Field::new("f", DataType::Float32, true);
        out.clear();
        write_arrow_value(&mut out, &f32_non_finite, &f32_field, 0).unwrap();
        assert_eq!(out, "null");

        // Decimal32, Decimal64, Decimal256 (positive and negative scale).
        let dec32 = Decimal32Array::from(vec![125i32])
            .with_precision_and_scale(6, 2)
            .unwrap();
        check_both(&dec32, DataType::Decimal32(6, 2), "1.25", "1.25");
        let dec32_neg = Decimal32Array::from(vec![3i32])
            .with_precision_and_scale(6, -2)
            .unwrap();
        check_both(&dec32_neg, DataType::Decimal32(6, -2), "300", "300");

        let dec64 = Decimal64Array::from(vec![-450i64])
            .with_precision_and_scale(10, 2)
            .unwrap();
        check_both(&dec64, DataType::Decimal64(10, 2), "-4.5", "-4.5");

        let dec256 = Decimal256Array::from(vec![i256::from_i128(12345)])
            .with_precision_and_scale(40, 2)
            .unwrap();
        check_both(&dec256, DataType::Decimal256(40, 2), "123.45", "123.45");

        // Date32 and Date64.
        check_both(
            &Date32Array::from(vec![1i32]),
            DataType::Date32,
            r#""1970-01-02T00:00:00Z""#,
            "1970-01-02T00:00:00Z",
        );
        check_both(
            &Date64Array::from(vec![86_400_000i64 + 500]),
            DataType::Date64,
            r#""1970-01-02T00:00:00.5Z""#,
            "1970-01-02T00:00:00.5Z",
        );

        // Timestamp: Second, Millisecond, Nanosecond.
        check_both(
            &TimestampSecondArray::from(vec![65i64]).with_timezone("UTC"),
            DataType::Timestamp(TimeUnit::Second, Some("UTC".into())),
            r#""1970-01-01T00:01:05Z""#,
            "1970-01-01T00:01:05Z",
        );
        check_both(
            &TimestampMillisecondArray::from(vec![1_250i64]),
            DataType::Timestamp(TimeUnit::Millisecond, None),
            r#""1970-01-01T00:00:01.25Z""#,
            "1970-01-01T00:00:01.25Z",
        );
        check_both(
            &TimestampNanosecondArray::from(vec![1_000_500_000i64]).with_timezone("UTC"),
            DataType::Timestamp(TimeUnit::Nanosecond, Some("UTC".into())),
            r#""1970-01-01T00:00:01.0005Z""#,
            "1970-01-01T00:00:01.0005Z",
        );

        // Duration: Second, Millisecond, Nanosecond.
        check_both(
            &DurationSecondArray::from(vec![90i64]),
            DataType::Duration(TimeUnit::Second),
            r#""00:01:30""#,
            "00:01:30",
        );
        check_both(
            &DurationMillisecondArray::from(vec![1_500i64]),
            DataType::Duration(TimeUnit::Millisecond),
            r#""00:00:01.5""#,
            "00:00:01.5",
        );
        check_both(
            &DurationNanosecondArray::from(vec![2_000_250_000i64]),
            DataType::Duration(TimeUnit::Nanosecond),
            r#""00:00:02.00025""#,
            "00:00:02.00025",
        );

        // Untested dictionary variants: Int8 -> LargeUtf8 and UInt16 -> Utf8View (valid + logical null).
        let dict_i8_large = DictionaryArray::try_new(
            Int8Array::from(vec![0i8, 1]),
            Arc::new(LargeStringArray::from(vec![Some("large"), None])) as ArrayRef,
        )
        .unwrap();
        let dict_i8_dt =
            DataType::Dictionary(Box::new(DataType::Int8), Box::new(DataType::LargeUtf8));
        check_both(&dict_i8_large, dict_i8_dt.clone(), r#""large""#, "large");
        let dict_i8_field = Field::new("d", dict_i8_dt, true);
        out.clear();
        write_arrow_value(&mut out, &dict_i8_large, &dict_i8_field, 1).unwrap();
        assert_eq!(out, "null");
        assert_eq!(
            arrow_map_key_to_string(&dict_i8_large, &dict_i8_field, 1).unwrap(),
            None
        );

        let dict_u16_view = DictionaryArray::try_new(
            UInt16Array::from(vec![0u16, 1]),
            Arc::new(StringViewArray::from(vec![Some("view"), None])) as ArrayRef,
        )
        .unwrap();
        let dict_u16_dt =
            DataType::Dictionary(Box::new(DataType::UInt16), Box::new(DataType::Utf8View));
        check_both(&dict_u16_view, dict_u16_dt.clone(), r#""view""#, "view");
        let dict_u16_field = Field::new("d", dict_u16_dt, true);
        out.clear();
        write_arrow_value(&mut out, &dict_u16_view, &dict_u16_field, 1).unwrap();
        assert_eq!(out, "null");
        assert_eq!(
            arrow_map_key_to_string(&dict_u16_view, &dict_u16_field, 1).unwrap(),
            None
        );
    }

    #[test]
    fn dyn_dyn_cmp_at_and_above_max_json_depth() {
        let nested = |depth: usize| format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
        let at_limit = nested(MAX_JSON_DEPTH);
        let over_limit = nested(MAX_JSON_DEPTH + 1);

        let run_cmp = |lhs: &str, rhs: &str, negate: bool| -> Option<bool> {
            let a = Arc::new(StringArray::from(vec![Some(lhs)])) as ArrayRef;
            let b = Arc::new(StringArray::from(vec![Some(rhs)])) as ArrayRef;
            let out = dyn_dyn_cmp(&[a, b], negate).unwrap();
            let bools = out.as_boolean();
            bools.is_valid(0).then(|| bools.value(0))
        };

        // Depth == MAX_JSON_DEPTH (256) parses and compares normally.
        assert_eq!(run_cmp(&at_limit, &at_limit, false), Some(true));
        assert_eq!(run_cmp(&at_limit, &at_limit, true), Some(false));
        assert_eq!(run_cmp(&at_limit, "1", false), Some(false));

        // Depth > MAX_JSON_DEPTH (257+) exceeds `parse_json`'s limit and yields null for both `==` and `!=`.
        assert_eq!(run_cmp(&over_limit, &over_limit, false), None);
        assert_eq!(run_cmp(&over_limit, &over_limit, true), None);
        assert_eq!(run_cmp(&over_limit, "1", false), None);
        assert_eq!(run_cmp("1", &over_limit, true), None);
    }
}
