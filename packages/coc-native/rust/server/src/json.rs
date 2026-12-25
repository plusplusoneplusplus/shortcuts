//! Connect JSON for any `coc.v1` message, from the schema's descriptors, as
//! connect-es (protobuf-es) reads and writes it.
//!
//! [`encode`] writes fields in proto number order under their JSON names and
//! leaves out what is unset or, without presence, at its default. A `Struct`
//! keeps the order of its fields. The entries of a `map` field come out sorted
//! by key: Rust keeps no insertion order, so theirs can differ from Node's.
//!
//! [`decode`] reads what connect-es reads and refuses the rest in its words,
//! except for a text that is no JSON at all: V8's words for that are its own.
//! Fields it doesn't know and enum names it doesn't know are left out. The
//! fields of a `Struct` come out in JavaScript's order.

use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::json::{Entry, Kind as JsonKind, ListValue, Struct, Value as JsonValue};
use coc_api::{Message, Name};
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::schedules::js_trim;
use coc_native_core::transcripts::json::{write_js_number, write_js_string};
use prost_reflect::{
    Cardinality, DescriptorPool, FieldDescriptor, Kind, MessageDescriptor, OneofDescriptor,
};

static POOL: LazyLock<DescriptorPool> =
    LazyLock::new(|| DescriptorPool::decode(coc_api::DESCRIPTORS).expect("the coc.v1 descriptors"));

/// Messages nested deeper than this are refused.
const MAX_DEPTH: usize = 100;

fn descriptor(full_name: &str) -> MessageDescriptor {
    POOL.get_message_by_name(full_name).expect("a message of the coc.v1 descriptors")
}

// ── Reading ─────────────────────────────────────────────────────────────────

/// Why a body is refused.
type Read<T> = Result<T, String>;

/// The message in a JSON body, or connect-es's reason to refuse it.
pub fn decode<M: Message + Name + Default>(body: &[u8]) -> Read<M> {
    let name = M::full_name();
    // All that prost can still refuse are objects nested deeper than it reads.
    M::decode(decode_named(&name, body)?.as_slice())
        .map_err(|_| format!("cannot decode message {name} from JSON: it is nested too deeply"))
}

/// [`decode`] by message name, to wire bytes.
pub fn decode_named(full_name: &str, body: &[u8]) -> Read<Vec<u8>> {
    let refused = |why: String| format!("cannot decode message {full_name} from JSON: {why}");
    // As `TextDecoder` reads it.
    let body = String::from_utf8_lossy(body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body));
    // Refuses the half of a surrogate pair, which `Js` would replace.
    serde_json::from_str::<serde_json::Value>(&body).map_err(|error| {
        // Node's words for an empty body and most that are cut off.
        let cut_off = error.is_eof().then(|| "Unexpected end of JSON input".to_owned());
        refused(cut_off.unwrap_or_else(|| error.to_string()))
    })?;
    let json = Js::parse(&body).ok_or_else(|| refused("it is no JSON".to_owned()))?;
    if let Some(key) = duplicate_key(&body) {
        return Err(refused(format!("duplicate object key \"{key}\"")));
    }
    read_message(&descriptor(full_name), &json, 1)
}

/// The path of the first field in the JSON text `body` that message `M` does
/// not have, or whose enum name it does not know: what [`decode`] leaves out.
pub fn unknown_field<M: Name>(body: &str) -> Option<String> {
    unknown_in(&descriptor(&M::full_name()), &Js::parse(body)?)
}

fn unknown_in(desc: &MessageDescriptor, json: &Js) -> Option<String> {
    let Js::Obj(_) = json else { return None };
    json.js_entries().into_iter().find_map(|(key, value)| {
        let field = desc.get_field_by_json_name(key).or_else(|| desc.get_field_by_name(key));
        let Some(field) = field else { return Some(key.clone()) };
        let kind = field.kind();
        let within = |kind: &Kind, value: &Js| match (kind, value) {
            (Kind::Message(desc), _) if !desc.full_name().starts_with("google.protobuf.") => {
                unknown_in(desc, value).map(|path| format!(".{path}"))
            }
            (Kind::Enum(desc), Js::Str(name)) => {
                desc.get_value_by_name(name).is_none().then(String::new)
            }
            _ => None,
        };
        let path = match (&kind, value) {
            (Kind::Message(entry), Js::Obj(_)) if field.is_map() => {
                let kind = entry.map_entry_value_field().kind();
                let mut entries = value.js_entries().into_iter();
                entries.find_map(|(key, value)| Some(format!(".{key}{}", within(&kind, value)?)))
            }
            (_, Js::Arr(items)) => {
                let mut items = items.iter().enumerate();
                items.find_map(|(at, item)| Some(format!("[{at}]{}", within(&kind, item)?)))
            }
            _ => within(&kind, value),
        };
        path.map(|path| format!("{key}{path}"))
    })
}

/// The first key that an object in the JSON text `body` has twice.
fn duplicate_key(body: &str) -> Option<String> {
    // The keys of each open object; none for an array.
    let mut open: Vec<Option<HashSet<String>>> = Vec::new();
    let mut key_next = false;
    let mut at = 0;
    let bytes = body.as_bytes();
    while at < bytes.len() {
        match bytes[at] {
            b'{' => {
                open.push(Some(HashSet::new()));
                key_next = true;
            }
            b'[' => {
                open.push(None);
                key_next = false;
            }
            b'}' | b']' => {
                open.pop();
                key_next = false;
            }
            b',' => key_next = matches!(open.last(), Some(Some(_))),
            b':' => key_next = false,
            b'"' => {
                let start = at;
                at += 1;
                while bytes[at] != b'"' {
                    at += if bytes[at] == b'\\' { 2 } else { 1 };
                }
                if let (true, Some(Some(keys))) = (key_next, open.last_mut()) {
                    let key: String = serde_json::from_str(&body[start..=at]).ok()?;
                    if let Some(twice) = keys.replace(key) {
                        return Some(twice);
                    }
                }
                key_next = false;
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// protobuf-es's `formatVal`.
fn shown(value: &Js) -> String {
    match value {
        Js::Undef => "undefined".to_owned(),
        Js::Null => "null".to_owned(),
        Js::Bool(value) => value.to_string(),
        Js::Num(_) => value.js_string(),
        Js::Str(text) if text.encode_utf16().count() > 30 => "string".to_owned(),
        Js::Str(text) => format!("\"{}\"", text.replace('"', "\\\"")),
        Js::Arr(items) => format!("Array({})", items.len()),
        Js::Obj(_) => "object".to_owned(),
    }
}

fn no_message(desc: &MessageDescriptor, why: &str) -> String {
    format!("cannot decode message {} from JSON: {why}", desc.full_name())
}

fn no_field(field: &FieldDescriptor, why: &str) -> String {
    let message = field.parent_message().full_name().to_owned();
    format!("cannot decode field {message}.{} from JSON: {why}", field.name())
}

fn read_message(desc: &MessageDescriptor, json: &Js, depth: usize) -> Read<Vec<u8>> {
    if depth > MAX_DEPTH {
        return Err(no_message(desc, &too_deep()));
    }
    if desc.full_name().starts_with("google.protobuf.") {
        return read_well_known(desc, json, depth);
    }
    if !matches!(json, Js::Obj(_)) {
        return Err(no_message(desc, &shown(json)));
    }
    let mut message = Vec::new();
    let mut fields = HashSet::new();
    let mut oneofs: Vec<(OneofDescriptor, String)> = Vec::new();
    for (key, value) in json.js_entries() {
        let field = desc.get_field_by_json_name(key).or_else(|| desc.get_field_by_name(key));
        let Some(field) = field else { continue };
        if !fields.insert(field.number()) {
            return Err(no_field(&field, "set multiple times"));
        }
        let kind = field.kind();
        let oneof = field.containing_oneof().filter(|oneof| !oneof.is_synthetic());
        if let Some(oneof) = oneof {
            if *value == Js::Null && !matches!(kind, Kind::Message(_) | Kind::Enum(_)) {
                continue;
            }
            if let Some((_, first)) = oneofs.iter().find(|(seen, _)| *seen == oneof) {
                let (message, name) = (desc.full_name(), oneof.name());
                return Err(format!(
                    "cannot decode oneof {message}.{name} from JSON: \
                     oneof set multiple times by {first} and {}",
                    field.name()
                ));
            }
            oneofs.push((oneof, field.name().to_owned()));
        }
        // `null` leaves a field unset, except the type that holds a null.
        if *value == Js::Null && !holds_null(&kind) {
            continue;
        }
        read_field(&mut message, &field, value, depth)?;
    }
    Ok(message)
}

fn too_deep() -> String {
    format!("maximum recursion depth of {MAX_DEPTH} reached")
}

fn holds_null(kind: &Kind) -> bool {
    matches!(kind, Kind::Message(message) if message.full_name() == "google.protobuf.Value")
}

fn read_field(out: &mut Vec<u8>, field: &FieldDescriptor, json: &Js, depth: usize) -> Read<()> {
    let kind = field.kind();
    if let (true, Kind::Message(entry)) = (field.is_map(), &kind) {
        if !matches!(json, Js::Obj(_)) {
            return Err(no_field(field, &format!("expected object, got {}", shown(json))));
        }
        // `coc.v1` has only string keys.
        let kind = entry.map_entry_value_field().kind();
        for (key, value) in json.js_entries() {
            if *value == Js::Null && !holds_null(&kind) {
                return Err(no_field(field, "map value must not be null"));
            }
            let mut entry = Vec::new();
            put_bytes(&mut entry, 1, key.as_bytes());
            let place = || format!("map entry {}: ", shown(&Js::str(key)));
            if read_value(&mut entry, (field, 2), &kind, value, depth, &place)? {
                put_bytes(out, field.number(), &entry);
            }
        }
        return Ok(());
    }
    if field.cardinality() == Cardinality::Repeated {
        let Js::Arr(items) = json else {
            return Err(no_field(field, &format!("expected Array, got {}", shown(json))));
        };
        let mut read = 0;
        for item in items {
            if *item == Js::Null && !holds_null(&kind) {
                return Err(no_field(field, "list item must not be null"));
            }
            let place = || format!("list item #{}: ", read + 1);
            read +=
                usize::from(read_value(out, (field, field.number()), &kind, item, depth, &place)?);
        }
        return Ok(());
    }
    read_value(out, (field, field.number()), &kind, json, depth, &String::new).map(|_| ())
}

/// Writes one value of `field` as field `number` of a message. `false`: it is
/// an enum name this version doesn't know, which is left out. `place` says
/// which value of the field it is.
fn read_value(
    out: &mut Vec<u8>,
    (field, number): (&FieldDescriptor, u32),
    kind: &Kind,
    json: &Js,
    depth: usize,
    place: &dyn Fn() -> String,
) -> Read<bool> {
    let expected =
        |what: &str| no_field(field, &format!("{}expected {what}, got {}", place(), shown(json)));
    let out_of_range = |what: &str, value: String| {
        no_field(field, &format!("{}expected {what}: {value} out of range", place()))
    };
    let value = match kind {
        Kind::Bool => match json {
            Js::Bool(value) => u64::from(*value),
            _ => return Err(expected("boolean")),
        },
        Kind::Double => read_double(json).ok_or_else(|| expected("number (float64)"))?.to_bits(),
        Kind::Int32 | Kind::Uint32 | Kind::Enum(_) => {
            let (what, value) = match (kind, json) {
                (Kind::Enum(desc), Js::Str(name)) => {
                    let Some(value) = desc.get_value_by_name(name) else { return Ok(false) };
                    (String::new(), f64::from(value.number()))
                }
                (Kind::Enum(desc), Js::Num(value)) if value.fract() == 0.0 => {
                    (format!("enum {}", desc.full_name()), *value)
                }
                (Kind::Enum(desc), _) => {
                    let (name, value) = (desc.full_name(), shown(json));
                    return Err(format!("cannot decode enum {name} from JSON: {value}"));
                }
                _ => {
                    let what = if *kind == Kind::Int32 { "int32" } else { "uint32" };
                    let what = format!("number ({what})");
                    let read = numeric(json);
                    let Js::Num(value) = read else { return Err(expected(&what)) };
                    if value.fract() != 0.0 {
                        let got = format!("{}expected {what}, got {}", place(), shown(&read));
                        return Err(no_field(field, &got));
                    }
                    (what, value)
                }
            };
            let range = if *kind == Kind::Uint32 {
                0.0..=f64::from(u32::MAX)
            } else {
                f64::from(i32::MIN)..=f64::from(i32::MAX)
            };
            if !range.contains(&value) {
                // `toFixed` writes every digit up to this size.
                let digits =
                    if value.abs() < 1e21 { format!("{value:.0}") } else { shown(&Js::Num(value)) };
                return Err(out_of_range(&what, digits));
            }
            // A negative int32 is sign-extended.
            value as i64 as u64
        }
        Kind::Int64 => {
            const WHAT: &str = "bigint (int64)";
            match json {
                Js::Num(_) | Js::Str(_) if *json != Js::str("") => {}
                _ => return Err(expected(WHAT)),
            }
            read_int64(json).ok_or_else(|| out_of_range(WHAT, json.js_string()))? as u64
        }
        Kind::String => match json {
            Js::Str(text) => {
                put_bytes(out, number, text.as_bytes());
                return Ok(true);
            }
            _ => return Err(expected("string")),
        },
        Kind::Bytes => match json {
            Js::Str(text) => {
                let bytes = read_base64(text);
                let bytes = bytes.ok_or_else(|| no_field(field, "invalid base64 string"))?;
                put_bytes(out, number, &bytes);
                return Ok(true);
            }
            _ => return Err(expected("Uint8Array")),
        },
        Kind::Message(desc) => {
            put_bytes(out, number, &read_message(desc, json, depth + 1)?);
            return Ok(true);
        }
        // The other number types: `coc.v1` has none.
        other => return Err(no_field(field, &format!("{other:?} can't be read"))),
    };
    let wire_type = wire_type(kind);
    put_varint(out, u64::from(number) << 3 | wire_type);
    match wire_type {
        1 => out.extend(value.to_le_bytes()),
        5 => out.extend((value as u32).to_le_bytes()),
        _ => put_varint(out, value),
    }
    Ok(true)
}

fn put_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// A string, bytes or message field.
fn put_bytes(out: &mut Vec<u8>, number: u32, bytes: &[u8]) {
    put_varint(out, u64::from(number) << 3 | 2);
    put_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

/// `Number(text)` of a text that is one, without white space around it; any
/// other value as it is.
fn numeric(json: &Js) -> Js {
    match json {
        Js::Str(text) if !text.is_empty() && js_trim(text) == text => {
            let number = json.to_number();
            if number.is_nan() {
                json.clone()
            } else {
                Js::Num(number)
            }
        }
        _ => json.clone(),
    }
}

fn read_double(json: &Js) -> Option<f64> {
    match json {
        Js::Str(text) if text == "NaN" => return Some(f64::NAN),
        Js::Str(text) if text == "Infinity" => return Some(f64::INFINITY),
        Js::Str(text) if text == "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    match numeric(json) {
        Js::Num(value) => Some(value).filter(|value| value.is_finite()),
        _ => None,
    }
}

/// `BigInt(value)`, if it is a 64-bit integer.
fn read_int64(json: &Js) -> Option<i64> {
    let Js::Str(text) = json else {
        let Js::Num(value) = json else { return None };
        // 2^63 is the first one too large; every float below it is exact.
        let fits = value.fract() == 0.0 && (-(2f64.powi(63))..2f64.powi(63)).contains(value);
        return fits.then_some(*value as i64);
    };
    let text = js_trim(text);
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        let lower = text.get(..2).map(str::to_ascii_lowercase);
        if lower.as_deref() == Some(prefix) {
            let digits = &text[2..];
            return i64::from_str_radix(digits, radix)
                .ok()
                .filter(|_| !digits.starts_with(['+', '-']));
        }
    }
    if text.is_empty() {
        Some(0)
    } else {
        text.parse().ok()
    }
}

/// protobuf-es's `base64Decode`: either alphabet, with white space and with or
/// without padding.
fn read_base64(text: &str) -> Option<Vec<u8>> {
    if let Ok(bytes) = BASE64_STANDARD.decode(text) {
        return Some(bytes);
    }
    let mut bytes = Vec::with_capacity(text.len() / 4 * 3);
    let (mut place, mut before) = (0, 0u8);
    for c in text.bytes() {
        let six = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => {
                place = 0;
                continue;
            }
            b'\n' | b'\r' | b'\t' | b' ' => continue,
            _ => return None,
        };
        match place {
            1 => bytes.push(before << 2 | six >> 4),
            2 => bytes.push(before << 4 | six >> 2),
            3 => bytes.push(before << 6 | six),
            _ => {}
        }
        before = six;
        place = (place + 1) % 4;
    }
    (place != 1).then_some(bytes)
}

fn read_well_known(desc: &MessageDescriptor, json: &Js, depth: usize) -> Read<Vec<u8>> {
    Ok(match (desc.name(), json) {
        ("Timestamp", Js::Str(text)) => {
            read_timestamp(text).map_err(|why| no_message(desc, why))?.encode_to_vec()
        }
        ("FieldMask", Js::Str(text)) => {
            if text.contains('_') {
                return Err(no_message(desc, "path names must be lowerCamelCase"));
            }
            let paths = text.split(',').filter(|_| !text.is_empty()).map(snake_case);
            prost_types::FieldMask { paths: paths.collect() }.encode_to_vec()
        }
        ("Struct", Js::Obj(_)) => {
            check_depth(json, depth - 1)?;
            json_struct(json).encode_to_vec()
        }
        ("Value", _) => {
            check_depth(json, depth)?;
            json_value(json).encode_to_vec()
        }
        ("ListValue", Js::Arr(items)) => {
            check_depth(json, depth - 1)?;
            ListValue { values: items.iter().map(json_value).collect() }.encode_to_vec()
        }
        ("Struct" | "ListValue", _) => {
            let name = desc.full_name();
            return Err(format!("cannot decode message {name} from JSON {}", shown(json)));
        }
        _ => return Err(no_message(desc, &shown(json))),
    })
}

/// Refuses a value whose parts are nested too deeply, `depth` around it.
fn check_depth(json: &Js, depth: usize) -> Read<()> {
    let depth = depth + 1;
    if depth > MAX_DEPTH {
        return Err(format!("cannot decode google.protobuf.Value from JSON: {}", too_deep()));
    }
    match json {
        Js::Arr(items) => items.iter().try_for_each(|item| check_depth(item, depth)),
        Js::Obj(_) => json.js_entries().iter().try_for_each(|(_, value)| check_depth(value, depth)),
        _ => Ok(()),
    }
}

fn read_timestamp(text: &str) -> Result<prost_types::Timestamp, &'static str> {
    const INVALID: &str = "invalid RFC 3339 string";
    let like = |pattern: &str, text: &str| {
        text.len() == pattern.len()
            && text.bytes().zip(pattern.bytes()).all(|(c, wanted)| match wanted {
                b'0' => c.is_ascii_digit(),
                b'+' => matches!(c, b'+' | b'-'),
                _ => c == wanted,
            })
    };
    let (date, rest) = text.split_at_checked(19).ok_or(INVALID)?;
    let (digits, zone) = match rest.strip_prefix('.') {
        Some(rest) => rest.split_at(rest.bytes().take_while(u8::is_ascii_digit).count()),
        None => ("0", rest),
    };
    let valid = like("0000-00-00T00:00:00", date)
        && (1..=9).contains(&digits.len())
        && (zone == "Z" || like("+00:00", zone));
    // `Date.parse` takes 31 days in every month and counts on into the next.
    let day = date.get(8..10).and_then(|day| day.parse().ok()).filter(|day| (1..=31).contains(day));
    let day: i64 = day.filter(|_| valid).ok_or(INVALID)?;
    let ms = date_parse(&format!("{}01{}{zone}", &date[..8], &date[10..]));
    if ms.is_nan() {
        return Err(INVALID);
    }
    let seconds = (ms / 1000.0) as i64 + (day - 1) * 24 * 60 * 60;
    if !(-62_135_596_800..=253_402_300_799).contains(&seconds) {
        return Err("must be from 0001-01-01T00:00:00Z to 9999-12-31T23:59:59Z inclusive");
    }
    let nanos = format!("{digits:0<9}").parse().map_err(|_| INVALID)?;
    Ok(prost_types::Timestamp { seconds, nanos })
}

/// A JSON object as a `Struct`, its fields in JavaScript's order.
pub fn json_struct(value: &Js) -> Struct {
    let field =
        |(key, value): &(String, Js)| Entry { key: key.clone(), value: Some(json_value(value)) };
    let fields = value.js_entries().into_iter().filter(|(_, value)| *value != Js::Undef);
    Struct { fields: fields.map(field).collect() }
}

/// Any JSON value as a `Value`.
pub fn json_value(value: &Js) -> JsonValue {
    let kind = match value {
        Js::Undef | Js::Null => JsonKind::Null(0),
        // `JSON.stringify` writes `null` for these.
        Js::Num(n) if !n.is_finite() => JsonKind::Null(0),
        Js::Num(n) => JsonKind::Number(*n),
        Js::Bool(value) => JsonKind::Bool(*value),
        Js::Str(text) => JsonKind::Text(text.clone()),
        Js::Arr(items) => {
            JsonKind::List(ListValue { values: items.iter().map(json_value).collect() })
        }
        Js::Obj(_) => JsonKind::Struct(json_struct(value)),
    };
    JsonValue { kind: Some(kind) }
}

/// The JSON object of a `Struct`, its fields in the order they came.
pub fn struct_json(value: &Struct) -> Js {
    let field =
        |entry: &Entry| (entry.key.clone(), entry.value.as_ref().map_or(Js::Null, value_json));
    Js::Obj(value.fields.iter().map(field).collect())
}

fn value_json(value: &JsonValue) -> Js {
    match &value.kind {
        None | Some(JsonKind::Null(_)) => Js::Null,
        Some(JsonKind::Bool(value)) => Js::Bool(*value),
        Some(JsonKind::Number(value)) => Js::Num(*value),
        Some(JsonKind::Text(text)) => Js::Str(text.clone()),
        Some(JsonKind::Struct(fields)) => struct_json(fields),
        Some(JsonKind::List(list)) => Js::Arr(list.values.iter().map(value_json).collect()),
    }
}

fn snake_case(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 4);
    for c in path.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

// ── Writing ─────────────────────────────────────────────────────────────────

/// The message as JSON text.
pub fn encode<M: Message + Name>(message: &M) -> String {
    encode_named(&M::full_name(), &message.encode_to_vec())
        .expect("a message decodes with its own descriptor")
}

/// [`encode`] by message name, from wire bytes; `None` for undecodable ones.
pub fn encode_named(full_name: &str, bytes: &[u8]) -> Option<String> {
    let mut out = String::with_capacity(bytes.len() * 2);
    write_message(&mut out, &descriptor(full_name), bytes)?;
    Some(out)
}

/// A field's value on the wire.
#[derive(Clone, Copy)]
enum Wire<'a> {
    Number(u64),
    Bytes(&'a [u8]),
}

/// The fields of a message on the wire, in the order they came.
struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn varint(&mut self) -> Option<u64> {
        let mut value = 0;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = self.0.split_first()?;
            self.0 = rest;
            value |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    }

    fn take(&mut self, length: usize) -> Option<&'a [u8]> {
        let (taken, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        Some(taken)
    }

    /// A value of a wire type.
    fn value(&mut self, wire_type: u64) -> Option<Wire<'a>> {
        Some(match wire_type {
            0 => Wire::Number(self.varint()?),
            1 => Wire::Number(u64::from_le_bytes(self.take(8)?.try_into().ok()?)),
            2 => {
                let length = usize::try_from(self.varint()?).ok()?;
                Wire::Bytes(self.take(length)?)
            }
            5 => Wire::Number(u32::from_le_bytes(self.take(4)?.try_into().ok()?).into()),
            _ => return None,
        })
    }

    fn all(mut self) -> Option<Vec<(u32, Wire<'a>)>> {
        let mut fields = Vec::new();
        while !self.0.is_empty() {
            let tag = self.varint()?;
            fields.push((u32::try_from(tag >> 3).ok()?, self.value(tag & 7)?));
        }
        Some(fields)
    }
}

/// A `,` before every item but the first.
fn separate(out: &mut String, first: &mut bool) {
    if !std::mem::take(first) {
        out.push(',');
    }
}

fn write_key(out: &mut String, first: &mut bool, key: &str) {
    separate(out, first);
    write_js_string(out, key);
    out.push(':');
}

fn write_message(out: &mut String, desc: &MessageDescriptor, bytes: &[u8]) -> Option<()> {
    if desc.full_name().starts_with("google.protobuf.") {
        return write_well_known(out, desc.name(), bytes);
    }
    let mut values = Fields(bytes).all()?;
    // Stable: a repeated field keeps its order.
    values.sort_by_key(|(number, _)| *number);
    let mut first = true;
    out.push('{');
    for values in values.chunk_by(|a, b| a.0 == b.0) {
        let Some(field) = desc.get_field(values[0].0) else { continue };
        let last = values[values.len() - 1].1;
        let kind = field.kind();
        if field.is_map() {
            write_key(out, &mut first, field.json_name());
            write_map(out, &kind, values)?;
        } else if field.cardinality() == Cardinality::Repeated {
            write_key(out, &mut first, field.json_name());
            write_list(out, &kind, values)?;
        } else if field.supports_presence() || !is_default(last) {
            write_key(out, &mut first, field.json_name());
            write_value(out, &kind, last)?;
        }
    }
    out.push('}');
    Some(())
}

fn is_default(value: Wire<'_>) -> bool {
    match value {
        Wire::Number(number) => number == 0,
        Wire::Bytes(bytes) => bytes.is_empty(),
    }
}

/// A map's entries, sorted by key: Rust's maps keep no order.
fn write_map(out: &mut String, kind: &Kind, entries: &[(u32, Wire<'_>)]) -> Option<()> {
    let Kind::Message(entry) = kind else { return None };
    let kind = entry.map_entry_value_field().kind();
    let mut sorted = BTreeMap::new();
    for (_, bytes) in entries {
        let Wire::Bytes(bytes) = bytes else { return None };
        let (mut key, mut value) = ("", None);
        for (number, part) in Fields(bytes).all()? {
            match (number, part) {
                (1, Wire::Bytes(bytes)) => key = std::str::from_utf8(bytes).ok()?,
                (2, part) => value = Some(part),
                // `coc.v1` has only string keys.
                _ => return None,
            }
        }
        // An entry leaves out its value when it is the default.
        let value = value.unwrap_or(match kind {
            Kind::String | Kind::Bytes | Kind::Message(_) => Wire::Bytes(&[]),
            _ => Wire::Number(0),
        });
        sorted.insert(key, value);
    }
    let mut first = true;
    out.push('{');
    for (key, value) in sorted {
        write_key(out, &mut first, key);
        write_value(out, &kind, value)?;
    }
    out.push('}');
    Some(())
}

/// How one value of `kind` is framed on the wire.
fn wire_type(kind: &Kind) -> u64 {
    match kind {
        Kind::String | Kind::Bytes | Kind::Message(_) => 2,
        Kind::Double | Kind::Fixed64 | Kind::Sfixed64 => 1,
        Kind::Float | Kind::Fixed32 | Kind::Sfixed32 => 5,
        _ => 0,
    }
}

fn write_list(out: &mut String, kind: &Kind, values: &[(u32, Wire<'_>)]) -> Option<()> {
    let wire_type = wire_type(kind);
    let mut first = true;
    out.push('[');
    for (_, value) in values {
        match value {
            // Numbers come packed in one field.
            Wire::Bytes(bytes) if wire_type != 2 => {
                let mut packed = Fields(bytes);
                while !packed.0.is_empty() {
                    separate(out, &mut first);
                    write_value(out, kind, packed.value(wire_type)?)?;
                }
            }
            value => {
                separate(out, &mut first);
                write_value(out, kind, *value)?;
            }
        }
    }
    out.push(']');
    Some(())
}

fn write_value(out: &mut String, kind: &Kind, value: Wire<'_>) -> Option<()> {
    let number = match (kind, value) {
        (Kind::String, Wire::Bytes(bytes)) => {
            write_js_string(out, std::str::from_utf8(bytes).ok()?);
            return Some(());
        }
        (Kind::Bytes, Wire::Bytes(bytes)) => {
            write_js_string(out, &BASE64_STANDARD.encode(bytes));
            return Some(());
        }
        (Kind::Message(desc), Wire::Bytes(bytes)) => return write_message(out, desc, bytes),
        (_, Wire::Bytes(_)) => return None,
        (_, Wire::Number(number)) => number,
    };
    // A negative int32 is sign-extended to 64 bits, so the low half is it.
    match kind {
        Kind::Bool => out.push_str(if number != 0 { "true" } else { "false" }),
        Kind::Int32 | Kind::Sfixed32 => out.push_str(&(number as i32).to_string()),
        Kind::Uint32 | Kind::Fixed32 => out.push_str(&(number as u32).to_string()),
        Kind::Int64 | Kind::Sfixed64 => write_js_string(out, &(number as i64).to_string()),
        Kind::Uint64 | Kind::Fixed64 => write_js_string(out, &number.to_string()),
        Kind::Float => write_number(out, f64::from(f32::from_bits(number as u32))),
        Kind::Double => write_number(out, f64::from_bits(number)),
        Kind::Enum(desc) => match desc.get_value(number as i32) {
            Some(value) => write_js_string(out, value.name()),
            None => out.push_str(&(number as i32).to_string()),
        },
        // `coc.v1` uses no zigzag integers.
        _ => return None,
    }
    Some(())
}

fn write_number(out: &mut String, value: f64) {
    match value {
        value if value.is_nan() => out.push_str("\"NaN\""),
        f64::INFINITY => out.push_str("\"Infinity\""),
        f64::NEG_INFINITY => out.push_str("\"-Infinity\""),
        value => write_js_number(out, value),
    }
}

fn write_well_known(out: &mut String, name: &str, bytes: &[u8]) -> Option<()> {
    match name {
        "Timestamp" => {
            write_js_string(out, &prost_types::Timestamp::decode(bytes).ok()?.to_string());
        }
        "FieldMask" => {
            let mask = prost_types::FieldMask::decode(bytes).ok()?;
            let paths: Vec<String> = mask.paths.iter().map(|path| camel_case(path)).collect();
            write_js_string(out, &paths.join(","));
        }
        "Struct" => write_struct(out, &Struct::decode(bytes).ok()?),
        "Value" => write_json(out, &JsonValue::decode(bytes).ok()?),
        "ListValue" => write_json_list(out, &ListValue::decode(bytes).ok()?),
        name => unreachable!("coc.v1 uses no google.protobuf.{name}"),
    }
    Some(())
}

fn camel_case(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut upper = false;
    for c in path.chars() {
        match c {
            '_' => upper = true,
            c if upper => {
                out.push(c.to_ascii_uppercase());
                upper = false;
            }
            c => out.push(c),
        }
    }
    out
}

fn write_struct(out: &mut String, value: &Struct) {
    let mut first = true;
    out.push('{');
    for entry in &value.fields {
        write_key(out, &mut first, &entry.key);
        match &entry.value {
            Some(value) => write_json(out, value),
            None => out.push_str("null"),
        }
    }
    out.push('}');
}

fn write_json_list(out: &mut String, list: &ListValue) {
    let mut first = true;
    out.push('[');
    for item in &list.values {
        separate(out, &mut first);
        write_json(out, item);
    }
    out.push(']');
}

fn write_json(out: &mut String, value: &JsonValue) {
    match &value.kind {
        None | Some(JsonKind::Null(_)) => out.push_str("null"),
        Some(JsonKind::Bool(value)) => out.push_str(if *value { "true" } else { "false" }),
        Some(JsonKind::Number(value)) => write_number(out, *value),
        Some(JsonKind::Text(value)) => write_js_string(out, value),
        Some(JsonKind::Struct(value)) => write_struct(out, value),
        Some(JsonKind::List(list)) => write_json_list(out, list),
    }
}
