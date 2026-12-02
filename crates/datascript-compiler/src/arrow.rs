//! Mapping between DataScript types and Arrow types.
//!
//! - [`to_arrow`] gives the canonical Arrow field of LANGUAGE.md §5, with Arrow's canonical
//!   extension type where the storage type is ambiguous (D-024).
//! - [`from_arrow`] is its exact inverse, for results and schemas that engines already produced
//!   in canonical form.
//! - [`from_arrow_source`] is the lenient read mapping of LANGUAGE.md §5.1, for columns as they
//!   appear in files (D-012, D-021).

use std::fmt;
use std::sync::Arc;

use arrow_schema::extension::EXTENSION_TYPE_NAME_KEY;
use arrow_schema::{DataType, Field, TimeUnit};

use crate::types::Type;

/// Extension type name of `dynamic` values stored as JSON text.
pub const JSON_EXTENSION: &str = "arrow.json";
/// Extension type name of `guid` values stored as 16 bytes.
pub const UUID_EXTENSION: &str = "arrow.uuid";

/// Timezone of every canonical `datetime` column.
pub const UTC: &str = "UTC";

/// An Arrow type that has no DataScript equivalent. Such columns can be projected but not used
/// in expressions (`DS2008`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsupportedArrowType {
    /// The Arrow type as found.
    pub data_type: DataType,
    /// The field's extension type name, if any.
    pub extension: Option<String>,
}

impl fmt::Display for UnsupportedArrowType {
    /// Names the Arrow type (DIAGNOSTICS.md rule 6 allows it: it comes from the user's file).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.extension {
            Some(ext) => write!(f, "{} (extension type `{ext}`)", self.data_type),
            None => write!(f, "{}", self.data_type),
        }
    }
}

impl UnsupportedArrowType {
    /// A nullable Arrow field carrying this type and extension metadata, if any.
    pub fn to_field(&self, name: &str) -> Field {
        let field = Field::new(name, self.data_type.clone(), true);
        match &self.extension {
            Some(ext) => field.with_metadata(
                [(EXTENSION_TYPE_NAME_KEY.to_string(), ext.clone())]
                    .into_iter()
                    .collect(),
            ),
            None => field,
        }
    }
}

impl std::error::Error for UnsupportedArrowType {}

/// The canonical Arrow storage type of `ty` (LANGUAGE.md §5).
///
/// [`Type::Null`] maps to Arrow `Null`. [`Type::Error`] never reaches a plan (the program has an
/// error), and also maps to `Null` so callers need no special case.
pub fn to_arrow_type(ty: Type) -> DataType {
    match ty {
        Type::Bool => DataType::Boolean,
        Type::Int => DataType::Int32,
        Type::Long => DataType::Int64,
        Type::Real => DataType::Float64,
        Type::Decimal => DataType::Decimal128(38, 18),
        Type::String | Type::Dynamic => DataType::Utf8,
        Type::DateTime => DataType::Timestamp(TimeUnit::Microsecond, Some(Arc::from(UTC))),
        Type::TimeSpan => DataType::Duration(TimeUnit::Microsecond),
        Type::Guid => DataType::FixedSizeBinary(16),
        Type::Null | Type::Error => DataType::Null,
    }
}

/// The extension type name `ty` carries in Arrow field metadata, if its storage type alone is
/// ambiguous (D-024).
pub fn extension_name(ty: Type) -> Option<&'static str> {
    match ty {
        Type::Dynamic => Some(JSON_EXTENSION),
        Type::Guid => Some(UUID_EXTENSION),
        _ => None,
    }
}

/// The canonical, nullable Arrow field for a column `name` of type `ty`, with extension type
/// metadata for `dynamic` and `guid` (D-024).
pub fn to_arrow(name: &str, ty: Type) -> Field {
    let field = Field::new(name, to_arrow_type(ty), true);
    match extension_name(ty) {
        Some(ext) => field.with_metadata(
            [(EXTENSION_TYPE_NAME_KEY.to_string(), ext.to_string())]
                .into_iter()
                .collect(),
        ),
        None => field,
    }
}

/// The DataScript type of a field in canonical form (as produced by [`to_arrow`]).
///
/// Anything that [`to_arrow`] does not produce is an error; use [`from_arrow_source`] for
/// columns read from files.
pub fn from_arrow(field: &Field) -> Result<Type, UnsupportedArrowType> {
    let ext = field.extension_type_name();
    let found = Type::NAMED
        .into_iter()
        .find(|&ty| to_arrow_type(ty) == *field.data_type() && extension_name(ty) == ext);
    // `string` and `dynamic` share Utf8: the loop finds `string` first unless the extension
    // matches, and `extension_name(String)` is `None`, so a Utf8 field with an unknown extension
    // is rejected here. That is intended: canonical results carry only our extensions.
    found.ok_or_else(|| unsupported(field))
}

/// The DataScript type of a column read from a file (LANGUAGE.md §5.1). Engines cast the column
/// to the canonical type of the result at the scan.
///
/// JSON text (`arrow.json`) and Parquet/Arrow nested columns (`Struct`, `List`, `LargeList`,
/// `Map`) whose leaves and `Map` keys are convertible map to [`Type::Dynamic`] (D-074). Columns
/// with unsupported types (e.g. `Binary`, `FixedSizeList`, `arrow.uuid` until M2-10, or nested
/// columns containing them) return `Err`, so they can be projected but not used in expressions
/// (`DS2008`).
pub fn from_arrow_source(field: &Field) -> Result<Type, UnsupportedArrowType> {
    let ext = field.extension_type_name();
    let ty = match field.data_type() {
        DataType::Boolean => Type::Bool,
        DataType::Int8
        | DataType::Int16
        | DataType::Int32
        | DataType::Int64
        | DataType::UInt8
        | DataType::UInt16
        | DataType::UInt32
        | DataType::UInt64 => Type::Long,
        DataType::Float16 | DataType::Float32 | DataType::Float64 => Type::Real,
        // `real` in M1; `decimal` from M2 (LANGUAGE.md §5.1).
        DataType::Decimal32(..)
        | DataType::Decimal64(..)
        | DataType::Decimal128(..)
        | DataType::Decimal256(..) => Type::Real,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
            if ext == Some(JSON_EXTENSION) =>
        {
            Type::Dynamic
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => Type::String,
        DataType::Dictionary(_, value)
            if matches!(
                value.as_ref(),
                DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
            ) =>
        {
            Type::String
        }
        DataType::Timestamp(_, _) | DataType::Date32 | DataType::Date64 => Type::DateTime,
        DataType::Duration(_) => Type::TimeSpan,
        // A column with no values, such as a CSV column empty in every row. Engines merging a
        // glob let it take the other files' type first (D-044).
        DataType::Null => Type::String,
        DataType::Struct(_) | DataType::List(_) | DataType::LargeList(_) | DataType::Map(_, _)
            if is_dynamic_convertible_field(field) =>
        {
            Type::Dynamic
        }
        // `guid` (M2-10) and unsupported Arrow/nested types fall through to DS2008.
        _ => return Err(unsupported(field)),
    };
    Ok(ty)
}

/// Whether `field` can be serialized into a `dynamic` (`arrow.json`) value (D-074, LANGUAGE.md
/// §5.1).
///
/// Convertible leaf types are all scalar §5.1 types (`Boolean`, `Int8..64`, `UInt8..64`,
/// `Float16/32/64`, `Decimal32/64/128/256`, `Utf8`/`LargeUtf8`/`Utf8View` with or without
/// `arrow.json`, string dictionaries, `Timestamp`, `Date32`/`Date64`, `Duration`, `Null`).
/// Convertible nested containers are `Struct`, `List`, `LargeList`, and `Map` (whose keys must be
/// primitive non-`Null`, non-`arrow.json` §5.1 scalars).
pub fn is_dynamic_convertible_field(field: &Field) -> bool {
    match field.data_type() {
        DataType::Boolean
        | DataType::Int8
        | DataType::Int16
        | DataType::Int32
        | DataType::Int64
        | DataType::UInt8
        | DataType::UInt16
        | DataType::UInt32
        | DataType::UInt64
        | DataType::Float16
        | DataType::Float32
        | DataType::Float64
        | DataType::Decimal32(..)
        | DataType::Decimal64(..)
        | DataType::Decimal128(..)
        | DataType::Decimal256(..)
        | DataType::Utf8
        | DataType::LargeUtf8
        | DataType::Utf8View
        | DataType::Timestamp(_, _)
        | DataType::Date32
        | DataType::Date64
        | DataType::Duration(_)
        | DataType::Null => true,
        DataType::Dictionary(_, value) => matches!(
            value.as_ref(),
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
        ),
        DataType::Struct(fields) => fields.iter().all(|f| is_dynamic_convertible_field(f)),
        DataType::List(item) | DataType::LargeList(item) => is_dynamic_convertible_field(item),
        DataType::Map(entries, _) => match entries.data_type() {
            DataType::Struct(fields) if fields.len() == 2 => {
                is_primitive_map_key(&fields[0]) && is_dynamic_convertible_field(&fields[1])
            }
            _ => false,
        },
        _ => false,
    }
}

/// Whether `field` is a primitive §5.1 scalar allowed as an Arrow `Map` key (not `Null`, not
/// `arrow.json`, not nested; D-074).
fn is_primitive_map_key(field: &Field) -> bool {
    let ext = field.extension_type_name();
    match field.data_type() {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => ext != Some(JSON_EXTENSION),
        DataType::Boolean
        | DataType::Int8
        | DataType::Int16
        | DataType::Int32
        | DataType::Int64
        | DataType::UInt8
        | DataType::UInt16
        | DataType::UInt32
        | DataType::UInt64
        | DataType::Float16
        | DataType::Float32
        | DataType::Float64
        | DataType::Decimal32(..)
        | DataType::Decimal64(..)
        | DataType::Decimal128(..)
        | DataType::Decimal256(..)
        | DataType::Timestamp(_, _)
        | DataType::Date32
        | DataType::Date64
        | DataType::Duration(_) => true,
        DataType::Dictionary(_, value) => matches!(
            value.as_ref(),
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
        ),
        _ => false,
    }
}

fn unsupported(field: &Field) -> UnsupportedArrowType {
    UnsupportedArrowType {
        data_type: field.data_type().clone(),
        extension: field.extension_type_name().map(str::to_string),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_schema::{Fields, IntervalUnit};

    fn with_ext(field: Field, ext: &str) -> Field {
        field.with_metadata(
            [(EXTENSION_TYPE_NAME_KEY.to_string(), ext.to_string())]
                .into_iter()
                .collect(),
        )
    }

    fn source(dt: DataType) -> Result<Type, UnsupportedArrowType> {
        from_arrow_source(&Field::new("c", dt, true))
    }

    // LANGUAGE.md §5, one assertion per row.
    #[test]
    fn canonical_types() {
        let utc = Some(Arc::from(UTC));
        let cases = [
            (Type::Bool, DataType::Boolean, None),
            (Type::Int, DataType::Int32, None),
            (Type::Long, DataType::Int64, None),
            (Type::Real, DataType::Float64, None),
            (Type::Decimal, DataType::Decimal128(38, 18), None),
            (Type::String, DataType::Utf8, None),
            (
                Type::DateTime,
                DataType::Timestamp(TimeUnit::Microsecond, utc),
                None,
            ),
            (
                Type::TimeSpan,
                DataType::Duration(TimeUnit::Microsecond),
                None,
            ),
            (
                Type::Guid,
                DataType::FixedSizeBinary(16),
                Some(UUID_EXTENSION),
            ),
            (Type::Dynamic, DataType::Utf8, Some(JSON_EXTENSION)),
        ];
        assert_eq!(cases.len(), Type::NAMED.len());
        for (ty, dt, ext) in cases {
            let field = to_arrow("col", ty);
            assert_eq!(field.name(), "col");
            assert!(field.is_nullable());
            assert_eq!(field.data_type(), &dt, "{ty}");
            assert_eq!(field.extension_type_name(), ext, "{ty}");
        }
    }

    #[test]
    fn canonical_round_trip() {
        for ty in Type::NAMED {
            let field = to_arrow("c", ty);
            assert_eq!(from_arrow(&field), Ok(ty), "{ty}");
            // D-021: `int` reads as `long`; decimals read as `real` in M1; `guid` is unsupported
            // until M2-10 (D-039); `dynamic` (`arrow.json`) reads as `dynamic` (M2-03).
            let expected = match ty {
                Type::Int => Ok(Type::Long),
                Type::Decimal => Ok(Type::Real),
                Type::Guid => Err(unsupported(&field)),
                other => Ok(other),
            };
            assert_eq!(from_arrow_source(&field), expected, "{ty}");
        }
    }

    #[test]
    fn from_arrow_is_strict() {
        let not_canonical = [
            DataType::Int16,
            DataType::Utf8View,
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            DataType::Timestamp(TimeUnit::Microsecond, None),
            DataType::FixedSizeBinary(16), // no `arrow.uuid`
        ];
        for dt in &not_canonical {
            let field = Field::new("c", dt.clone(), true);
            assert!(from_arrow(&field).is_err(), "{dt}");
        }
        let field = with_ext(Field::new("c", DataType::Utf8, true), "my.ext");
        assert!(from_arrow(&field).is_err());
    }

    // LANGUAGE.md §5.1, one test per row.
    #[test]
    fn read_boolean() {
        assert_eq!(source(DataType::Boolean), Ok(Type::Bool));
    }

    #[test]
    fn read_integers_as_long() {
        for dt in [
            DataType::Int8,
            DataType::Int16,
            DataType::Int32,
            DataType::Int64,
            DataType::UInt8,
            DataType::UInt16,
            DataType::UInt32,
        ] {
            assert_eq!(source(dt), Ok(Type::Long));
        }
    }

    #[test]
    fn read_uint64_as_long() {
        assert_eq!(source(DataType::UInt64), Ok(Type::Long));
    }

    #[test]
    fn read_floats_as_real() {
        for dt in [DataType::Float16, DataType::Float32, DataType::Float64] {
            assert_eq!(source(dt), Ok(Type::Real));
        }
    }

    #[test]
    fn read_decimals_as_real_in_m1() {
        for dt in [
            DataType::Decimal32(9, 2),
            DataType::Decimal64(18, 2),
            DataType::Decimal128(38, 10),
            DataType::Decimal256(76, 10),
        ] {
            assert_eq!(source(dt), Ok(Type::Real));
        }
    }

    #[test]
    fn read_strings() {
        for dt in [DataType::Utf8, DataType::LargeUtf8, DataType::Utf8View] {
            assert_eq!(source(dt.clone()), Ok(Type::String));
            let dict = DataType::Dictionary(Box::new(DataType::Int32), Box::new(dt));
            assert_eq!(source(dict), Ok(Type::String));
        }
        // An unknown extension on Utf8 is still a string.
        let field = with_ext(Field::new("c", DataType::Utf8, true), "my.ext");
        assert_eq!(from_arrow_source(&field), Ok(Type::String));
        // A dictionary of something else is not.
        let dict = DataType::Dictionary(Box::new(DataType::Int32), Box::new(DataType::Int64));
        assert!(source(dict).is_err());
    }

    #[test]
    fn read_timestamps_as_datetime() {
        for unit in [
            TimeUnit::Second,
            TimeUnit::Millisecond,
            TimeUnit::Microsecond,
            TimeUnit::Nanosecond,
        ] {
            assert_eq!(source(DataType::Timestamp(unit, None)), Ok(Type::DateTime));
            assert_eq!(
                source(DataType::Timestamp(unit, Some(Arc::from("+02:00")))),
                Ok(Type::DateTime)
            );
        }
    }

    #[test]
    fn read_dates_as_datetime() {
        assert_eq!(source(DataType::Date32), Ok(Type::DateTime));
        assert_eq!(source(DataType::Date64), Ok(Type::DateTime));
    }

    #[test]
    fn read_durations_as_timespan() {
        for unit in [
            TimeUnit::Second,
            TimeUnit::Millisecond,
            TimeUnit::Microsecond,
            TimeUnit::Nanosecond,
        ] {
            assert_eq!(source(DataType::Duration(unit)), Ok(Type::TimeSpan));
        }
    }

    #[test]
    fn uuid_is_unsupported_until_m2() {
        let field = with_ext(
            Field::new("c", DataType::FixedSizeBinary(16), true),
            UUID_EXTENSION,
        );
        assert_eq!(
            from_arrow_source(&field).unwrap_err().to_string(),
            "FixedSizeBinary(16) (extension type `arrow.uuid`)"
        );
        let err = source(DataType::FixedSizeBinary(16)).unwrap_err();
        assert_eq!(err.to_string(), "FixedSizeBinary(16)");
    }

    #[test]
    fn read_json_text_as_dynamic() {
        for dt in [DataType::Utf8, DataType::LargeUtf8, DataType::Utf8View] {
            let field = with_ext(Field::new("c", dt, true), JSON_EXTENSION);
            assert_eq!(from_arrow_source(&field), Ok(Type::Dynamic));
        }
    }

    #[test]
    fn read_nested_as_dynamic() {
        let item = Arc::new(Field::new("item", DataType::Int64, true));
        let entries = Arc::new(Field::new(
            "entries",
            DataType::Struct(Fields::from(vec![
                Field::new("key", DataType::Utf8, false),
                Field::new("value", DataType::Int64, true),
            ])),
            false,
        ));
        let int_key_entries = Arc::new(Field::new(
            "entries",
            DataType::Struct(Fields::from(vec![
                Field::new("key", DataType::Int64, false),
                Field::new("value", DataType::List(item.clone()), true),
            ])),
            false,
        ));
        for dt in [
            DataType::Struct(Fields::from(vec![
                Field::new("a", DataType::Int64, true),
                Field::new("u", DataType::UInt64, true),
                with_ext(Field::new("raw", DataType::Utf8, true), JSON_EXTENSION),
            ])),
            DataType::List(item.clone()),
            DataType::LargeList(item),
            DataType::Map(entries, false),
            DataType::Map(int_key_entries, false),
        ] {
            assert_eq!(source(dt.clone()), Ok(Type::Dynamic), "{dt}");
        }
    }

    #[test]
    fn unsupported_nested_stays_ds2008() {
        let bin_field = Field::new("b", DataType::Binary, true);
        let item_int = Arc::new(Field::new("item", DataType::Int64, true));
        let bad_map_struct_key = Arc::new(Field::new(
            "entries",
            DataType::Struct(Fields::from(vec![
                Field::new(
                    "key",
                    DataType::Struct(Fields::from(vec![Field::new("x", DataType::Int64, true)])),
                    false,
                ),
                Field::new("value", DataType::Int64, true),
            ])),
            false,
        ));
        let bad_map_json_key = Arc::new(Field::new(
            "entries",
            DataType::Struct(Fields::from(vec![
                with_ext(Field::new("key", DataType::Utf8, false), JSON_EXTENSION),
                Field::new("value", DataType::Int64, true),
            ])),
            false,
        ));
        let bad_map_null_key = Arc::new(Field::new(
            "entries",
            DataType::Struct(Fields::from(vec![
                Field::new("key", DataType::Null, true),
                Field::new("value", DataType::Int64, true),
            ])),
            false,
        ));
        for dt in [
            DataType::FixedSizeList(item_int.clone(), 2),
            DataType::ListView(item_int.clone()),
            DataType::LargeListView(item_int),
            DataType::Struct(Fields::from(vec![bin_field.clone()])),
            DataType::List(Arc::new(bin_field)),
            DataType::Map(bad_map_struct_key, false),
            DataType::Map(bad_map_json_key, false),
            DataType::Map(bad_map_null_key, false),
        ] {
            assert!(source(dt.clone()).is_err(), "{dt} should be unsupported");
        }
    }

    #[test]
    fn read_null_is_string() {
        assert_eq!(source(DataType::Null), Ok(Type::String));
    }

    #[test]
    fn read_anything_else_is_unsupported() {
        for dt in [
            DataType::Binary,
            DataType::LargeBinary,
            DataType::Time32(TimeUnit::Second),
            DataType::Time64(TimeUnit::Microsecond),
            DataType::Interval(IntervalUnit::MonthDayNano),
        ] {
            let err = source(dt.clone()).unwrap_err();
            assert_eq!(err.data_type, dt);
        }
        let field = with_ext(Field::new("c", DataType::Binary, true), "my.ext");
        assert_eq!(
            from_arrow_source(&field).unwrap_err().to_string(),
            "Binary (extension type `my.ext`)"
        );
    }
}
