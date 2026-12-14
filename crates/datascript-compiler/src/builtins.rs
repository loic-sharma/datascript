//! The M1 built-in functions (LANGUAGE.md §7). Semantics follow KQL unless noted (D-014); the
//! docs here are what hover and the reference show.

use crate::catalog::{FunctionDef, FunctionKind, Param, ParamType, Repeat, ReturnRule, Signature};
use crate::types::{Type, TypeClass};

// Parameter shorthands.

fn p(name: &'static str, ty: ParamType) -> Param {
    Param { name, ty }
}

const STRING: ParamType = ParamType::Class(TypeClass::Exact(Type::String));
const BOOL: ParamType = ParamType::Class(TypeClass::Exact(Type::Bool));
const DATETIME: ParamType = ParamType::Class(TypeClass::Exact(Type::DateTime));
const TIMESPAN: ParamType = ParamType::Class(TypeClass::Exact(Type::TimeSpan));
const INTEGER: ParamType = ParamType::Class(TypeClass::Integer);
const NUMBER: ParamType = ParamType::Class(TypeClass::Numeric);
const SCALAR: ParamType = ParamType::Class(TypeClass::Scalar);
const ANY: ParamType = ParamType::Class(TypeClass::Any);
/// `T`, any type.
const T_ANY: ParamType = ParamType::Var(TypeClass::Any);
/// `T`, a number.
const T_NUM: ParamType = ParamType::Var(TypeClass::Numeric);
/// `T`, a type with an order.
const T_CMP: ParamType = ParamType::Var(TypeClass::Comparable);

fn sig(required: Vec<Param>, returns: ReturnRule) -> Signature {
    Signature {
        required,
        optional: Vec::new(),
        repeat: None,
        trailing: Vec::new(),
        returns,
    }
}

impl Signature {
    fn optional(mut self, optional: Vec<Param>) -> Self {
        self.optional = optional;
        self
    }

    fn repeat(mut self, params: Vec<Param>, min: usize) -> Self {
        self.repeat = Some(Repeat { params, min });
        self
    }

    fn trailing(mut self, trailing: Vec<Param>) -> Self {
        self.trailing = trailing;
        self
    }
}

fn fixed(ty: Type) -> ReturnRule {
    ReturnRule::Fixed(ty)
}

const SAME_AS_FIRST: ReturnRule = ReturnRule::SameAsArg(0);

/// The first argument's type with integers as `long` (D-021): `sum`, `abs`, `round`, ….
const FIRST_AS_LONG: ReturnRule = ReturnRule::IntegerAsLong(0);

struct Def {
    name: &'static str,
    kind: FunctionKind,
    method: bool,
    doc: &'static str,
    examples: Vec<&'static str>,
    signatures: Vec<Signature>,
}

fn scalar(name: &'static str, doc: &'static str) -> Def {
    Def {
        name,
        kind: FunctionKind::Scalar,
        method: false,
        doc,
        examples: Vec::new(),
        signatures: Vec::new(),
    }
}

fn aggregate(name: &'static str, doc: &'static str) -> Def {
    Def {
        kind: FunctionKind::Aggregate,
        ..scalar(name, doc)
    }
}

impl Def {
    fn method(mut self) -> Self {
        self.method = true;
        self
    }

    fn sig(mut self, signature: Signature) -> Self {
        self.signatures.push(signature);
        self
    }

    fn examples(mut self, examples: &[&'static str]) -> FunctionDef {
        self.examples.extend_from_slice(examples);
        FunctionDef {
            name: self.name,
            kind: self.kind,
            method: self.method,
            signatures: self.signatures,
            doc: self.doc,
            examples: self.examples,
        }
    }
}

/// One-argument `datetime` → `datetime` functions with KQL's optional offset in units of the
/// period (`start_of_month(dt, -1)` is the start of the previous month).
fn period(name: &'static str, doc: &'static str, example: &'static str) -> FunctionDef {
    scalar(name, doc)
        .method()
        .sig(
            sig(vec![p("date", DATETIME)], fixed(Type::DateTime))
                .optional(vec![p("offset", INTEGER)]),
        )
        .examples(&[example])
}

/// Week-period `datetime` → `datetime` functions: optional integer offset in weeks, optional
/// `"monday"`/`"sunday"` week start (D-084).
fn week_period(name: &'static str, doc: &'static str, examples: &[&'static str]) -> FunctionDef {
    scalar(name, doc)
        .method()
        .sig(
            sig(vec![p("date", DATETIME)], fixed(Type::DateTime))
                .optional(vec![p("offset", INTEGER)]),
        )
        .sig(sig(
            vec![p("date", DATETIME), p("week_start", STRING)],
            fixed(Type::DateTime),
        ))
        .sig(sig(
            vec![
                p("date", DATETIME),
                p("offset", INTEGER),
                p("week_start", STRING),
            ],
            fixed(Type::DateTime),
        ))
        .examples(examples)
}

fn conversion(
    name: &'static str,
    to: Type,
    doc: &'static str,
    example: &'static str,
) -> FunctionDef {
    scalar(name, doc)
        .method()
        .sig(sig(vec![p("value", ANY)], fixed(to)))
        .examples(&[example])
}

fn real_math(name: &'static str, doc: &'static str, example: &'static str) -> FunctionDef {
    scalar(name, doc)
        .method()
        .sig(sig(vec![p("x", NUMBER)], fixed(Type::Real)))
        .examples(&[example])
}

/// The functions of LANGUAGE.md §7 available in M1.
pub(crate) fn functions() -> Vec<FunctionDef> {
    vec![
        // Aggregates. They ignore nulls; `count()` counts rows.
        aggregate("count", "Counts the rows in each group.")
            .sig(sig(vec![], fixed(Type::Long)))
            .examples(&["count()"]),
        aggregate(
            "count_if",
            "Counts the rows in each group for which `predicate` is true.",
        )
        .sig(sig(vec![p("predicate", BOOL)], fixed(Type::Long)))
        .examples(&["count_if(amount > 100)"]),
        aggregate(
            "sum",
            "Adds up the non-null values in each group. The sum of integers is `long`; of reals, \
             `real`; of timespans, `timespan`. With no non-null values the result is null.",
        )
        .sig(sig(vec![p("x", T_NUM)], FIRST_AS_LONG))
        .sig(sig(vec![p("x", TIMESPAN)], fixed(Type::TimeSpan)))
        .examples(&["sum(amount)"]),
        aggregate(
            "sum_if",
            "Adds up the non-null values in each group for the rows where `predicate` is true.",
        )
        .sig(sig(vec![p("x", T_NUM), p("predicate", BOOL)], FIRST_AS_LONG))
        .sig(sig(
            vec![p("x", TIMESPAN), p("predicate", BOOL)],
            fixed(Type::TimeSpan),
        ))
        .examples(&["sum_if(amount, status == \"shipped\")"]),
        aggregate(
            "avg",
            "The mean of the non-null values in each group: a `real` for numbers, a `timespan` \
             (truncated to whole microseconds) for timespans.",
        )
        .sig(sig(vec![p("x", NUMBER)], fixed(Type::Real)))
        .sig(sig(vec![p("x", TIMESPAN)], fixed(Type::TimeSpan)))
        .examples(&["avg(amount)"]),
        aggregate("min", "The smallest non-null value in each group.")
            .sig(sig(vec![p("x", T_CMP)], SAME_AS_FIRST))
            .examples(&["min(timestamp)"]),
        aggregate("max", "The largest non-null value in each group.")
            .sig(sig(vec![p("x", T_CMP)], SAME_AS_FIRST))
            .examples(&["max(amount)"]),
        aggregate(
            "count_distinct",
            "The number of distinct non-null values in each group. Exact (≠ KQL, which estimates).",
        )
        .sig(sig(vec![p("x", SCALAR)], fixed(Type::Long)))
        .examples(&["count_distinct(customer_id)"]),
        aggregate(
            "percentile",
            "The value below which `percentage` percent of the values in each group fall, by the \
             exact nearest-rank method (≠ KQL, which estimates).",
        )
        .sig(sig(
            vec![p("x", T_NUM), p("percentage", NUMBER)],
            SAME_AS_FIRST,
        ))
        .sig(sig(
            vec![p("x", DATETIME), p("percentage", NUMBER)],
            fixed(Type::DateTime),
        ))
        .sig(sig(
            vec![p("x", TIMESPAN), p("percentage", NUMBER)],
            fixed(Type::TimeSpan),
        ))
        .examples(&["percentile(amount, 95)"]),
        aggregate("stdev", "The sample standard deviation of the values in each group.")
            .sig(sig(vec![p("x", NUMBER)], fixed(Type::Real)))
            .examples(&["stdev(amount)"]),
        aggregate("variance", "The sample variance of the values in each group.")
            .sig(sig(vec![p("x", NUMBER)], fixed(Type::Real)))
            .examples(&["variance(amount)"]),
        aggregate("take_any", "Any one non-null value from each group.")
            .sig(sig(vec![p("x", T_ANY)], SAME_AS_FIRST))
            .examples(&["take_any(customer_name)"]),
        // Conditional.
        scalar("iff", "`then` if `condition` is true, otherwise `else` (also when it is null).")
            .sig(sig(
                vec![p("condition", BOOL), p("then", T_ANY), p("else", T_ANY)],
                ReturnRule::SameAsArg(1),
            ))
            .examples(&["iff(amount > 100, \"big\", \"small\")"]),
        scalar(
            "case",
            "The value after the first condition that is true, or the last argument if none is.",
        )
        .sig(
            sig(vec![], ReturnRule::SameAsArg(1))
                .repeat(vec![p("condition", BOOL), p("value", T_ANY)], 1)
                .trailing(vec![p("else", T_ANY)]),
        )
        .examples(&["case(amount > 1000, \"large\", amount > 100, \"medium\", \"small\")"]),
        scalar("coalesce", "The first argument that is not null.")
            .sig(
                sig(vec![p("value", T_ANY), p("value", T_ANY)], SAME_AS_FIRST)
                    .repeat(vec![p("value", T_ANY)], 0),
            )
            .examples(&["coalesce(nickname, name, \"anonymous\")"]),
        scalar("is_null", "Whether `value` is null.")
            .method()
            .sig(sig(vec![p("value", ANY)], fixed(Type::Bool)))
            .examples(&["is_null(shipped_at)"]),
        scalar("is_not_null", "Whether `value` is not null.")
            .method()
            .sig(sig(vec![p("value", ANY)], fixed(Type::Bool)))
            .examples(&["is_not_null(shipped_at)"]),
        scalar("is_empty", "Whether `value` is null or an empty string.")
            .method()
            .sig(sig(vec![p("value", ANY)], fixed(Type::Bool)))
            .examples(&["is_empty(comment)"]),
        scalar("is_not_empty", "Whether `value` is neither null nor an empty string.")
            .method()
            .sig(sig(vec![p("value", ANY)], fixed(Type::Bool)))
            .examples(&["is_not_empty(comment)"]),
        // Conversion. A value that does not convert becomes null.
        conversion(
            "to_string",
            Type::String,
            "Converts a value to its string form.",
            "to_string(order_id)",
        ),
        conversion(
            "to_int",
            Type::Int,
            "Converts a value to a 32-bit `int`, or null if it does not convert.",
            "to_int(\"42\")",
        ),
        conversion(
            "to_long",
            Type::Long,
            "Converts a value to a `long`, or null if it does not convert.",
            "to_long(\"42\")",
        ),
        conversion(
            "to_real",
            Type::Real,
            "Converts a value to a `real`, or null if it does not convert.",
            "to_real(price)",
        ),
        conversion(
            "to_bool",
            Type::Bool,
            "Converts a value to a `bool` (`\"true\"`, `\"false\"`, or a number: 0 is false), or \
             null if it does not convert.",
            "to_bool(\"true\")",
        ),
        conversion(
            "to_datetime",
            Type::DateTime,
            "Converts a value to a `datetime` (ISO 8601 strings, UTC unless an offset is given), \
             or null if it does not convert.",
            "to_datetime(\"2024-01-31T12:00:00Z\")",
        ),
        conversion(
            "to_timespan",
            Type::TimeSpan,
            "Converts a value to a `timespan` (`\"1.02:03:04\"` or `\"90m\"`), or null if it does \
             not convert.",
            "to_timespan(\"00:30:00\")",
        ),
        // String.
        scalar("length", "The length of a string in Unicode scalar values.")
            .method()
            .sig(sig(vec![p("source", STRING)], fixed(Type::Long)))
            .examples(&["length(name)"]),
        scalar("to_lower", "The string in lower case.")
            .method()
            .sig(sig(vec![p("source", STRING)], fixed(Type::String)))
            .examples(&["to_lower(email)"]),
        scalar("to_upper", "The string in upper case.")
            .method()
            .sig(sig(vec![p("source", STRING)], fixed(Type::String)))
            .examples(&["to_upper(country)"]),
        scalar(
            "trim",
            "Removes leading and trailing whitespace, or matches of `regex` when given, from \
             `source` (≠ KQL, where `regex` comes first).",
        )
        .method()
        .sig(
            sig(vec![p("source", STRING)], fixed(Type::String))
                .optional(vec![p("regex", STRING)]),
        )
        .examples(&["trim(name)", "trim(name, @\"[-_]+\")"]),
        scalar(
            "substring",
            "Part of a string: from position `start` (0-based), `length` characters or to the end.",
        )
        .method()
        .sig(
            sig(
                vec![p("source", STRING), p("start", INTEGER)],
                fixed(Type::String),
            )
            .optional(vec![p("length", INTEGER)]),
        )
        .examples(&["substring(order_id, 0, 3)", "substring(name, 2)"]),
        scalar("concat", "Joins the string forms of its arguments.")
            .sig(sig(vec![], fixed(Type::String)).repeat(vec![p("value", ANY)], 1))
            .examples(&["concat(first_name, \" \", last_name)"]),
        scalar(
            "replace_string",
            "Replaces every occurrence of `lookup` in `source` with `rewrite`.",
        )
        .method()
        .sig(sig(
            vec![
                p("source", STRING),
                p("lookup", STRING),
                p("rewrite", STRING),
            ],
            fixed(Type::String),
        ))
        .examples(&["replace_string(path, \"\\\\\", \"/\")"]),
        scalar(
            "index_of",
            "The 0-based position of the `occurrence`-th match of `lookup` in `source`, searching \
             `length` characters from `start`, or -1 if it is absent.",
        )
        .method()
        .sig(
            sig(
                vec![p("source", STRING), p("lookup", STRING)],
                fixed(Type::Long),
            )
            .optional(vec![
                p("start", INTEGER),
                p("length", INTEGER),
                p("occurrence", INTEGER),
            ]),
        )
        .examples(&["index_of(email, \"@\")"]),
        scalar(
            "extract",
            "The text matched by capture group `group` of `regex` in `source` (0 is the whole \
             match), or null if there is no match. Regexes use Rust `regex` syntax (D-014).",
        )
        .sig(sig(
            vec![p("regex", STRING), p("group", INTEGER), p("source", STRING)],
            fixed(Type::String),
        ))
        .examples(&["extract(@\"id=(\\d+)\", 1, message)"]),
        // Datetime. All in UTC.
        scalar(
            "now",
            "The current time, plus `offset` if given. One value for the whole program run (D-015).",
        )
        .sig(sig(vec![], fixed(Type::DateTime)).optional(vec![p("offset", TIMESPAN)]))
        .examples(&["now()", "now(-1h)"]),
        scalar("ago", "The time `span` before `now()`.")
            .sig(sig(vec![p("span", TIMESPAN)], fixed(Type::DateTime)))
            .examples(&["ago(1d)"]),
        scalar(
            "bin",
            "Rounds `value` down to a multiple of `size`. Datetimes are binned from the Unix epoch; \
             integers give a `long`.",
        )
        .method()
        .sig(sig(vec![p("value", T_NUM), p("size", T_NUM)], FIRST_AS_LONG))
        .sig(sig(
            vec![p("value", DATETIME), p("size", TIMESPAN)],
            fixed(Type::DateTime),
        ))
        .sig(sig(
            vec![p("value", TIMESPAN), p("size", TIMESPAN)],
            fixed(Type::TimeSpan),
        ))
        .examples(&["bin(timestamp, 1h)", "bin(amount, 100)"]),
        period("start_of_day", "The start of the day.", "start_of_day(timestamp)"),
        week_period(
            "start_of_week",
            "The start of the week: Monday by default (≠ KQL, which uses Sunday), or `\"sunday\"` \
             when `week_start` is given.",
            &["start_of_week(timestamp)", "start_of_week(timestamp, \"sunday\")"],
        ),
        period("start_of_month", "The start of the month.", "start_of_month(timestamp)"),
        period("start_of_year", "The start of the year.", "start_of_year(timestamp)"),
        period(
            "end_of_day",
            "The last moment (1 µs before midnight) of the day.",
            "end_of_day(timestamp)",
        ),
        week_period(
            "end_of_week",
            "The last moment (1 µs before midnight) of the week: Sunday by default (Monday-start \
             weeks, ≠ KQL), or Saturday when `week_start` is `\"sunday\"`.",
            &["end_of_week(timestamp)", "end_of_week(timestamp, \"sunday\")"],
        ),
        period("end_of_month", "The last moment of the month.", "end_of_month(timestamp)"),
        period("end_of_year", "The last moment of the year.", "end_of_year(timestamp)"),
        scalar(
            "datetime_part",
            "One part of a datetime as a number: `\"year\"`, `\"quarter\"`, `\"month\"`, \
             `\"week_of_year\"`, `\"day\"`, `\"day_of_year\"`, `\"hour\"`, `\"minute\"`, \
             `\"second\"`, `\"millisecond\"`, `\"microsecond\"`.",
        )
        .sig(sig(
            vec![p("part", STRING), p("date", DATETIME)],
            fixed(Type::Long),
        ))
        .examples(&["datetime_part(\"hour\", timestamp)"]),
        scalar(
            "day_of_week",
            "The day of the week as a number from 1 (Monday) to 7 (Sunday) (ISO 8601; ≠ KQL, \
             which returns a `timespan` since Sunday).",
        )
        .method()
        .sig(sig(vec![p("date", DATETIME)], fixed(Type::Long)))
        .examples(&["day_of_week(timestamp)"]),
        scalar(
            "format_datetime",
            "Formats a datetime with KQL format specifiers such as `yyyy-MM-dd HH:mm:ss`.",
        )
        .method()
        .sig(sig(
            vec![p("date", DATETIME), p("format", STRING)],
            fixed(Type::String),
        ))
        .examples(&["format_datetime(timestamp, \"yyyy-MM-dd\")"]),
        scalar(
            "datetime_diff",
            "The number of `part` boundaries (`\"day\"`, `\"week\"` starting on Monday, `\"day_of_year\"`, \
             `\"hour\"`, …, as in `datetime_part`) between `date2` and `date1`.",
        )
        .sig(sig(
            vec![p("part", STRING), p("date1", DATETIME), p("date2", DATETIME)],
            fixed(Type::Long),
        ))
        .examples(&["datetime_diff(\"day\", shipped_at, ordered_at)"]),
        // Math.
        scalar("abs", "The absolute value. Of an integer, a `long`.")
            .method()
            .sig(sig(vec![p("x", T_NUM)], FIRST_AS_LONG))
            .sig(sig(vec![p("x", TIMESPAN)], fixed(Type::TimeSpan)))
            .examples(&["abs(delta)"]),
        scalar(
            "round",
            "Rounds to `digits` decimal places (default 0), halves away from zero. Of an integer, \
             a `long`.",
        )
        .method()
        .sig(sig(vec![p("x", T_NUM)], FIRST_AS_LONG).optional(vec![p("digits", INTEGER)]))
        .examples(&["round(amount, 2)"]),
        scalar("floor", "The largest whole number not greater than `x`. Of an integer, a `long`.")
            .method()
            .sig(sig(vec![p("x", T_NUM)], FIRST_AS_LONG))
            .examples(&["floor(amount)"]),
        scalar("ceiling", "The smallest whole number not less than `x`. Of an integer, a `long`.")
            .method()
            .sig(sig(vec![p("x", T_NUM)], FIRST_AS_LONG))
            .examples(&["ceiling(amount)"]),
        real_math("sqrt", "The square root.", "sqrt(area)"),
        scalar("pow", "`base` raised to the power `exponent`.")
            .method()
            .sig(sig(
                vec![p("base", NUMBER), p("exponent", NUMBER)],
                fixed(Type::Real),
            ))
            .examples(&["pow(2, 10)"]),
        real_math("log", "The natural logarithm.", "log(amount)"),
        real_math("log10", "The base-10 logarithm.", "log10(amount)"),
        real_math("exp", "`e` raised to the power `x`.", "exp(rate)"),
    ]
}
