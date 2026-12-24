//! Checks JSON against a schema the way the zod schemas it replaces did: what
//! passes, which keys the answer keeps and in which order, and the issues
//! (code, path, message, key order) a refusal lists.

use crate::ralph::json::Js;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// One reason a value does not fit.
#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    /// The code and its facts, in listing order.
    facts: Vec<(&'static str, Js)>,
    path: Vec<Js>,
    message: String,
    /// The value still has its type, so rules over the whole object still run.
    soft: bool,
}

impl Issue {
    fn hard(facts: Vec<(&'static str, Js)>, message: impl Into<String>) -> Issue {
        Issue { facts, path: Vec::new(), message: message.into(), soft: false }
    }

    fn soft(facts: Vec<(&'static str, Js)>, message: impl Into<String>) -> Issue {
        Issue { soft: true, ..Issue::hard(facts, message) }
    }

    /// Where in the value: its keys and list positions, joined by dots.
    pub fn dotted_path(&self) -> String {
        self.path.iter().map(Js::js_string).collect::<Vec<_>>().join(".")
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// The issue as listed to callers.
    pub fn to_js(&self) -> Js {
        let mut entries = self.facts.clone();
        entries.push(("path", Js::Arr(self.path.clone())));
        entries.push(("message", Js::str(&self.message)));
        Js::obj(entries)
    }
}

type TextRule = fn(&str) -> bool;
/// The message of each rule the value breaks.
type ValueRule = fn(&Js) -> Vec<&'static str>;
/// The path inside the value and the message of each rule it breaks.
type FieldRule = fn(&Js) -> Vec<(Vec<&'static str>, &'static str)>;

#[derive(Clone)]
enum Rule {
    Value(ValueRule),
    Fields(FieldRule),
}

/// What an object does with keys it does not name.
#[derive(Clone, Copy, PartialEq)]
enum Unknown {
    Drop,
    Refuse,
    Keep,
}

#[derive(Clone)]
enum TextCheck {
    Min(usize),
    Max(usize),
    Refine(TextRule),
    /// Like `Refine`, with its own message.
    Say {
        test: TextRule,
        message: &'static str,
    },
    Pattern {
        pattern: &'static str,
        test: TextRule,
    },
}

#[derive(Clone)]
enum NumberCheck {
    Int,
    Positive,
    NonNegative,
    Above(f64),
    Min(f64),
    Max(f64),
}

#[derive(Clone)]
enum Kind {
    Text(Vec<TextCheck>),
    /// A string format checked as its own type.
    Format {
        name: &'static str,
        label: &'static str,
        pattern: &'static str,
        test: TextRule,
    },
    Number(Vec<NumberCheck>),
    Bool,
    Literal(Js),
    Enum(&'static [&'static str]),
    List {
        item: Box<Schema>,
        max: Option<usize>,
    },
    /// Any JSON object, kept whole.
    Record,
    /// An object whose values all fit one schema.
    Map(Box<Schema>),
    Object {
        fields: Vec<(&'static str, Schema)>,
        unknown: Unknown,
    },
    /// Any value.
    Any,
    /// A value that fits one of these.
    Either(Vec<Schema>),
    /// Objects told apart by one key's literal values.
    Tagged {
        tag: &'static str,
        options: Vec<Schema>,
    },
}

#[derive(Clone)]
pub struct Schema {
    kind: Kind,
    optional: bool,
    nullable: bool,
    rules: Vec<Rule>,
}

fn schema(kind: Kind) -> Schema {
    Schema { kind, optional: false, nullable: false, rules: Vec::new() }
}

pub fn text() -> Schema {
    schema(Kind::Text(Vec::new()))
}

pub fn number() -> Schema {
    schema(Kind::Number(Vec::new()))
}

pub fn boolean() -> Schema {
    schema(Kind::Bool)
}

pub fn literal(value: Js) -> Schema {
    schema(Kind::Literal(value))
}

pub fn one_of(values: &'static [&'static str]) -> Schema {
    schema(Kind::Enum(values))
}

pub fn list(item: Schema) -> Schema {
    schema(Kind::List { item: Box::new(item), max: None })
}

pub fn record() -> Schema {
    schema(Kind::Record)
}

pub fn map(value: Schema) -> Schema {
    schema(Kind::Map(Box::new(value)))
}

pub fn any() -> Schema {
    schema(Kind::Any)
}

pub fn either(options: Vec<Schema>) -> Schema {
    schema(Kind::Either(options))
}

/// Unknown keys are dropped; see [`Schema::strict`] and [`Schema::open`].
pub fn object(fields: Vec<(&'static str, Schema)>) -> Schema {
    schema(Kind::Object { fields, unknown: Unknown::Drop })
}

pub fn tagged(tag: &'static str, options: Vec<Schema>) -> Schema {
    schema(Kind::Tagged { tag, options })
}

pub fn uuid() -> Schema {
    schema(Kind::Format {
        name: "uuid",
        label: "UUID",
        pattern: "/^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/",
        test: is_uuid,
    })
}

/// An ISO time in UTC (`Z`), as `toISOString` writes it.
pub fn datetime() -> Schema {
    schema(Kind::Format {
        name: "datetime",
        label: "ISO datetime",
        pattern: r"/^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z))$/",
        test: is_datetime,
    })
}

impl Schema {
    fn text_check(mut self, check: TextCheck) -> Schema {
        match &mut self.kind {
            Kind::Text(checks) => checks.push(check),
            _ => unreachable!("a text rule on another type"),
        }
        self
    }

    fn number_check(mut self, check: NumberCheck) -> Schema {
        match &mut self.kind {
            Kind::Number(checks) => checks.push(check),
            _ => unreachable!("a number rule on another type"),
        }
        self
    }

    pub fn min(self, min: usize) -> Schema {
        self.text_check(TextCheck::Min(min))
    }

    /// The longest text (in code points) or list allowed.
    pub fn max(mut self, limit: usize) -> Schema {
        if let Kind::List { max, .. } = &mut self.kind {
            *max = Some(limit);
            return self;
        }
        self.text_check(TextCheck::Max(limit))
    }

    pub fn refine(self, rule: TextRule) -> Schema {
        self.text_check(TextCheck::Refine(rule))
    }

    /// A rule with its own message.
    pub fn must(self, test: TextRule, message: &'static str) -> Schema {
        self.text_check(TextCheck::Say { test, message })
    }

    pub fn pattern(self, pattern: &'static str, test: TextRule) -> Schema {
        self.text_check(TextCheck::Pattern { pattern, test })
    }

    pub fn int(self) -> Schema {
        self.number_check(NumberCheck::Int)
    }

    pub fn positive(self) -> Schema {
        self.number_check(NumberCheck::Positive)
    }

    pub fn non_negative(self) -> Schema {
        self.number_check(NumberCheck::NonNegative)
    }

    pub fn above(self, limit: f64) -> Schema {
        self.number_check(NumberCheck::Above(limit))
    }

    pub fn at_least(self, limit: f64) -> Schema {
        self.number_check(NumberCheck::Min(limit))
    }

    pub fn at_most(self, limit: f64) -> Schema {
        self.number_check(NumberCheck::Max(limit))
    }

    pub fn optional(mut self) -> Schema {
        self.optional = true;
        self
    }

    /// Accept `null` too.
    pub fn nullable(mut self) -> Schema {
        self.nullable = true;
        self
    }

    /// Refuse unknown keys.
    pub fn strict(self) -> Schema {
        self.on_unknown(Unknown::Refuse)
    }

    /// Keep unknown keys, after the named ones.
    pub fn open(self) -> Schema {
        self.on_unknown(Unknown::Keep)
    }

    fn on_unknown(mut self, choice: Unknown) -> Schema {
        match &mut self.kind {
            Kind::Object { unknown, .. } => *unknown = choice,
            _ => unreachable!("unknown keys on another type"),
        }
        self
    }

    /// The object with more keys after its own.
    pub fn extend(mut self, more: Vec<(&'static str, Schema)>) -> Schema {
        match &mut self.kind {
            Kind::Object { fields, .. } => fields.extend(more),
            _ => unreachable!("extend on another type"),
        }
        self
    }

    /// A rule over the whole value, run once its parts have their types.
    pub fn rule(mut self, rule: ValueRule) -> Schema {
        self.rules.push(Rule::Value(rule));
        self
    }

    /// Like [`Schema::rule`], for rules that point at a field.
    pub fn field_rule(mut self, rule: FieldRule) -> Schema {
        self.rules.push(Rule::Fields(rule));
        self
    }

    /// The value as the schema keeps it, or every issue found.
    pub fn parse(&self, value: &Js) -> Result<Js, Vec<Issue>> {
        let mut issues = Vec::new();
        let parsed = self.check(value, &mut issues);
        if issues.is_empty() {
            Ok(parsed)
        } else {
            Err(issues)
        }
    }

    fn check(&self, value: &Js, issues: &mut Vec<Issue>) -> Js {
        if self.optional && matches!(value, Js::Undef) {
            return Js::Undef;
        }
        if self.nullable && matches!(value, Js::Null) {
            return Js::Null;
        }
        let start = issues.len();
        let parsed = self.kind.check(value, issues);
        for rule in &self.rules {
            if issues[start..].iter().any(|issue| !issue.soft) {
                break;
            }
            let broken = match rule {
                Rule::Value(rule) => {
                    rule(&parsed).into_iter().map(|message| (Vec::new(), message)).collect()
                }
                Rule::Fields(rule) => rule(&parsed),
            };
            issues.extend(broken.into_iter().map(|(path, message)| Issue {
                path: path.into_iter().map(Js::str).collect(),
                ..Issue::soft(vec![("code", Js::str("custom"))], message)
            }));
        }
        parsed
    }
}

fn type_name(value: &Js) -> &'static str {
    match value {
        Js::Undef => "undefined",
        Js::Null => "null",
        Js::Bool(_) => "boolean",
        Js::Num(_) => "number",
        Js::Str(_) => "string",
        Js::Arr(_) => "array",
        Js::Obj(_) => "object",
    }
}

fn wrong_type(expected: &'static str, value: &Js) -> Issue {
    let message = format!("Invalid input: expected {expected}, received {}", type_name(value));
    Issue::hard(vec![("expected", Js::str(expected)), ("code", Js::str("invalid_type"))], message)
}

fn literal_text(value: &Js) -> String {
    match value {
        Js::Str(text) => format!("\"{text}\""),
        other => other.js_string(),
    }
}

fn wrong_value(values: Vec<Js>) -> Issue {
    let texts: Vec<String> = values.iter().map(literal_text).collect();
    let message = match texts.as_slice() {
        [only] => format!("Invalid input: expected {only}"),
        many => format!("Invalid option: expected one of {}", many.join("|")),
    };
    Issue::hard(vec![("code", Js::str("invalid_value")), ("values", Js::Arr(values))], message)
}

fn size_issue(origin: &'static str, limit: usize, too_big: bool) -> Issue {
    let unit = if origin == "string" { "characters" } else { "items" };
    let (code, bound, message) = if too_big {
        ("too_big", "maximum", format!("Too big: expected {origin} to have <={limit} {unit}"))
    } else {
        ("too_small", "minimum", format!("Too small: expected {origin} to have >={limit} {unit}"))
    };
    let facts = vec![
        ("origin", Js::str(origin)),
        ("code", Js::str(code)),
        (bound, Js::Num(limit as f64)),
        ("inclusive", Js::Bool(true)),
    ];
    Issue::soft(facts, message)
}

fn format_issue(format: &'static str, pattern: &'static str, message: String) -> Issue {
    let facts = vec![
        ("origin", Js::str("string")),
        ("code", Js::str("invalid_format")),
        ("format", Js::str(format)),
        ("pattern", Js::str(pattern)),
    ];
    Issue::soft(facts, message)
}

fn check_text(checks: &[TextCheck], value: &Js, issues: &mut Vec<Issue>) {
    // Length limits also measure a list handed in place of the text.
    let (origin, length) = match value {
        Js::Str(text) => ("string", Some(text.chars().count())),
        Js::Arr(items) => ("array", Some(items.len())),
        _ => ("", None),
    };
    let text = match value {
        Js::Str(text) => Some(text.as_str()),
        other => {
            issues.push(wrong_type("string", other));
            None
        }
    };
    for check in checks {
        match (check, length, text) {
            (TextCheck::Min(min), Some(length), _) if length < *min => {
                issues.push(size_issue(origin, *min, false));
            }
            (TextCheck::Max(max), Some(length), _) if length > *max => {
                issues.push(size_issue(origin, *max, true));
            }
            (TextCheck::Refine(rule), _, Some(text)) if !rule(text) => {
                issues.push(Issue::soft(vec![("code", Js::str("custom"))], "Invalid input"));
            }
            (TextCheck::Say { test, message }, _, Some(text)) if !test(text) => {
                issues.push(Issue::soft(vec![("code", Js::str("custom"))], *message));
            }
            (TextCheck::Pattern { pattern, test }, _, Some(text)) if !test(text) => {
                let message = format!("Invalid string: must match pattern {pattern}");
                issues.push(format_issue("regex", pattern, message));
            }
            _ => {}
        }
    }
}

fn check_number(checks: &[NumberCheck], value: &Js, issues: &mut Vec<Issue>) {
    let Js::Num(n) = *value else {
        issues.push(wrong_type("number", value));
        return;
    };
    let too_small = |minimum: f64, inclusive: bool| {
        let sign = if inclusive { ">=" } else { ">" };
        let facts = vec![
            ("origin", Js::str("number")),
            ("code", Js::str("too_small")),
            ("minimum", Js::Num(minimum)),
            ("inclusive", Js::Bool(inclusive)),
        ];
        Issue::soft(facts, format!("Too small: expected number to be {sign}{minimum}"))
    };
    for check in checks {
        match check {
            NumberCheck::Int if n.fract() != 0.0 => {
                let facts = vec![
                    ("expected", Js::str("int")),
                    ("format", Js::str("safeint")),
                    ("code", Js::str("invalid_type")),
                ];
                issues.push(Issue::hard(facts, "Invalid input: expected int, received number"));
                return;
            }
            NumberCheck::Int if n.abs() > MAX_SAFE_INTEGER => {
                let (code, bound, limit, words) = if n > 0.0 {
                    ("too_big", "maximum", MAX_SAFE_INTEGER, "Too big: expected int to be <=")
                } else {
                    ("too_small", "minimum", -MAX_SAFE_INTEGER, "Too small: expected int to be >=")
                };
                let facts = vec![
                    ("code", Js::str(code)),
                    (bound, Js::Num(limit)),
                    ("note", Js::str("Integers must be within the safe integer range.")),
                    ("origin", Js::str("int")),
                    ("inclusive", Js::Bool(true)),
                ];
                issues.push(Issue::soft(facts, format!("{words}{limit}")));
            }
            NumberCheck::Positive if n <= 0.0 => issues.push(too_small(0.0, false)),
            NumberCheck::NonNegative if n < 0.0 => issues.push(too_small(0.0, true)),
            NumberCheck::Above(limit) if n <= *limit => issues.push(too_small(*limit, false)),
            NumberCheck::Min(limit) if n < *limit => issues.push(too_small(*limit, true)),
            NumberCheck::Max(limit) if n > *limit => {
                let facts = vec![
                    ("origin", Js::str("number")),
                    ("code", Js::str("too_big")),
                    ("maximum", Js::Num(*limit)),
                    ("inclusive", Js::Bool(true)),
                ];
                let message = format!("Too big: expected number to be <={limit}");
                issues.push(Issue::soft(facts, message));
            }
            _ => {}
        }
    }
}

/// `inner`'s issues, moved under `key`.
fn under(key: Js, inner: Vec<Issue>, issues: &mut Vec<Issue>) {
    issues.extend(inner.into_iter().map(|mut issue| {
        issue.path.insert(0, key.clone());
        issue
    }));
}

fn check_object(
    fields: &[(&'static str, Schema)],
    on_unknown: Unknown,
    value: &Js,
    issues: &mut Vec<Issue>,
) -> Js {
    let Js::Obj(entries) = value else {
        issues.push(wrong_type("object", value));
        return value.clone();
    };
    let mut kept = Vec::new();
    for (key, field) in fields {
        let mut inner = Vec::new();
        let parsed = field.check(&value.prop(key), &mut inner);
        under(Js::str(*key), inner, issues);
        if !matches!(parsed, Js::Undef) {
            kept.push(((*key).to_owned(), parsed));
        }
    }
    let unknown = entries.iter().filter(|(key, _)| fields.iter().all(|(field, _)| field != key));
    if on_unknown == Unknown::Keep {
        kept.extend(unknown.cloned());
    } else if on_unknown == Unknown::Refuse {
        let unknown: Vec<Js> = unknown.map(|(key, _)| Js::str(key)).collect();
        if !unknown.is_empty() {
            let names: Vec<String> = unknown.iter().map(literal_text).collect();
            let plural = if names.len() > 1 { "s" } else { "" };
            let message = format!("Unrecognized key{plural}: {}", names.join(", "));
            let code = ("code", Js::str("unrecognized_keys"));
            issues.push(Issue::soft(vec![code, ("keys", Js::Arr(unknown))], message));
        }
    }
    Js::Obj(kept)
}

/// The literal values an option accepts for the tag.
fn tag_values(option: &Schema, tag: &str) -> Vec<Js> {
    let Kind::Object { fields, .. } = &option.kind else { return Vec::new() };
    match fields.iter().find(|(key, _)| *key == tag).map(|(_, field)| &field.kind) {
        Some(Kind::Literal(value)) => vec![value.clone()],
        Some(Kind::Enum(values)) => values.iter().map(|value| Js::str(*value)).collect(),
        _ => Vec::new(),
    }
}

impl Kind {
    fn check(&self, value: &Js, issues: &mut Vec<Issue>) -> Js {
        match self {
            Kind::Text(checks) => check_text(checks, value, issues),
            Kind::Format { name, label, pattern, test } => match value {
                Js::Str(text) if test(text) => {}
                Js::Str(_) => issues.push(format_issue(name, pattern, format!("Invalid {label}"))),
                other => issues.push(wrong_type("string", other)),
            },
            Kind::Number(checks) => check_number(checks, value, issues),
            Kind::Bool => {
                if !matches!(value, Js::Bool(_)) {
                    issues.push(wrong_type("boolean", value));
                }
            }
            Kind::Literal(expected) => {
                if !value.strict_eq(expected) {
                    issues.push(wrong_value(vec![expected.clone()]));
                }
            }
            Kind::Enum(values) => {
                if !matches!(value, Js::Str(text) if values.contains(&text.as_str())) {
                    issues.push(wrong_value(values.iter().map(|value| Js::str(*value)).collect()));
                }
            }
            Kind::List { item, max } => {
                let Js::Arr(items) = value else {
                    issues.push(wrong_type("array", value));
                    if let (Js::Str(text), Some(max)) = (value, max) {
                        if text.chars().count() > *max {
                            issues.push(size_issue("string", *max, true));
                        }
                    }
                    return value.clone();
                };
                if let Some(max) = max.filter(|max| items.len() > *max) {
                    // An oversized list is not read any further.
                    issues.push(Issue { soft: false, ..size_issue("array", max, true) });
                    return value.clone();
                }
                let mut kept = Vec::with_capacity(items.len());
                for (index, entry) in items.iter().enumerate() {
                    let mut inner = Vec::new();
                    kept.push(item.check(entry, &mut inner));
                    under(Js::Num(index as f64), inner, issues);
                }
                return Js::Arr(kept);
            }
            Kind::Record => {
                if !matches!(value, Js::Obj(_)) {
                    issues.push(wrong_type("record", value));
                }
            }
            Kind::Map(item) => {
                let Js::Obj(entries) = value else {
                    issues.push(wrong_type("record", value));
                    return value.clone();
                };
                let mut kept = Vec::with_capacity(entries.len());
                for (key, entry) in entries {
                    let mut inner = Vec::new();
                    kept.push((key.clone(), item.check(entry, &mut inner)));
                    under(Js::str(key), inner, issues);
                }
                return Js::Obj(kept);
            }
            Kind::Any => {}
            Kind::Either(options) => {
                if let Some(parsed) = options.iter().find_map(|option| option.parse(value).ok()) {
                    return parsed;
                }
                issues.push(Issue::hard(vec![("code", Js::str("invalid_union"))], "Invalid input"));
            }
            Kind::Object { fields, unknown } => {
                return check_object(fields, *unknown, value, issues)
            }
            Kind::Tagged { tag, options } => {
                if !matches!(value, Js::Obj(_)) {
                    issues.push(wrong_type("object", value));
                    return value.clone();
                }
                let found = value.prop(tag);
                let accepts = |option: &&Schema| {
                    tag_values(option, tag).iter().any(|value| value.strict_eq(&found))
                };
                if let Some(option) = options.iter().find(accepts) {
                    return option.check(value, issues);
                }
                let values: Vec<Js> =
                    options.iter().flat_map(|option| tag_values(option, tag)).collect();
                let names: Vec<String> =
                    values.iter().map(|value| format!("'{}'", value.js_string())).collect();
                let facts = vec![
                    ("code", Js::str("invalid_union")),
                    ("errors", Js::Arr(Vec::new())),
                    ("note", Js::str("No matching discriminator")),
                    ("discriminator", Js::str(*tag)),
                    ("options", Js::Arr(values)),
                ];
                let message =
                    format!("Invalid discriminator value. Expected {}", names.join(" | "));
                let mut issue = Issue::hard(facts, message);
                issue.path.push(Js::str(*tag));
                issues.push(issue);
            }
        }
        value.clone()
    }
}

fn is_uuid(text: &str) -> bool {
    if text == "00000000-0000-0000-0000-000000000000"
        || text == "ffffffff-ffff-ffff-ffff-ffffffffffff"
    {
        return true;
    }
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => *byte == b'-',
            14 => (b'1'..=b'8').contains(byte),
            19 => b"89abAB".contains(byte),
            _ => byte.is_ascii_hexdigit(),
        })
}

fn is_datetime(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    let shaped = bytes[..19].iter().enumerate().all(|(at, byte)| match at {
        4 | 7 => *byte == b'-',
        10 => *byte == b'T',
        13 | 16 => *byte == b':',
        _ => byte.is_ascii_digit(),
    });
    let fraction = match &bytes[19..] {
        [b'Z'] => true,
        [b'.', digits @ .., b'Z'] => !digits.is_empty() && digits.iter().all(u8::is_ascii_digit),
        _ => false,
    };
    if !shaped || !fraction {
        return false;
    }
    let part = |from: usize, to: usize| {
        bytes[from..to].iter().fold(0u32, |sum, byte| sum * 10 + u32::from(byte - b'0'))
    };
    let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    (1..=days).contains(&day) && part(11, 13) < 24 && part(14, 16) < 60 && part(17, 19) < 60
}
