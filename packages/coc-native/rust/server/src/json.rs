//! Connect JSON for any `coc.v1` message, from the schema's descriptors, as
//! connect-es (protobuf-es) reads and writes it.
//!
//! [`encode`] writes fields in proto number order under their JSON names and
//! leaves out what is unset or, without presence, at its default. A `Struct`
//! keeps the order of its fields. The entries of a `map` field come out sorted
//! by key: Rust keeps no insertion order, so theirs can differ from Node's.
//!
//! [`decode`] is strict: it reads only the spelling clients write and answers
//! `None` for everything else, also for some bodies connect-es would take, so
//! Node decides those and words their errors. The fields of a `Struct` come out
//! in JavaScript's order.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::json::{Entry, Kind as JsonKind, ListValue, Struct, Value as JsonValue};
use coc_api::{Message, Name};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::{write_js_number, write_js_string};
use prost_reflect::{Cardinality, DescriptorPool, FieldDescriptor, Kind, MessageDescriptor};

static POOL: LazyLock<DescriptorPool> =
    LazyLock::new(|| DescriptorPool::decode(coc_api::DESCRIPTORS).expect("the coc.v1 descriptors"));

/// Messages nested deeper than this go to Node, which stops at 100.
const MAX_DEPTH: usize = 50;
/// The largest integer a JSON number holds exactly.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn descriptor(full_name: &str) -> MessageDescriptor {
    POOL.get_message_by_name(full_name).expect("a message of the coc.v1 descriptors")
}

// ── Reading ─────────────────────────────────────────────────────────────────

/// The message in a JSON body, or `None` to leave the body to Node.
pub fn decode<M: Message + Name + Default>(body: &[u8]) -> Option<M> {
    M::decode(decode_named(&M::full_name(), body)?.as_slice()).ok()
}

/// [`decode`] by message name, to wire bytes.
pub fn decode_named(full_name: &str, body: &[u8]) -> Option<Vec<u8>> {
    let body = std::str::from_utf8(body).ok()?;
    // Refuses the half of a surrogate pair, which `Js` would replace.
    serde_json::from_str::<serde_json::Value>(body).ok()?;
    read_message(&descriptor(full_name), &Js::parse(body)?, 0)
}

fn read_message(desc: &MessageDescriptor, json: &Js, depth: usize) -> Option<Vec<u8>> {
    if depth > MAX_DEPTH {
        return None;
    }
    if desc.full_name().starts_with("google.protobuf.") {
        return read_well_known(desc, json);
    }
    if !matches!(json, Js::Obj(_)) {
        return None;
    }
    let mut message = Vec::new();
    let mut oneofs = Vec::new();
    for field in desc.fields() {
        let (name, json_name) = (field.name(), field.json_name());
        let value = match (json.get(json_name), json.get(name)) {
            (Some(_), Some(_)) if name != json_name => return None,
            (Some(value), _) | (None, Some(value)) => value,
            (None, None) => continue,
        };
        // `null` leaves a field unset, except the type that holds a null.
        if *value == Js::Null
            && !matches!(field.kind(), Kind::Message(m) if m.full_name() == "google.protobuf.Value")
        {
            continue;
        }
        if let Some(oneof) = field.containing_oneof() {
            if oneofs.contains(&oneof) {
                return None;
            }
            oneofs.push(oneof);
        }
        read_field(&mut message, &field, value, depth)?;
    }
    Some(message)
}

fn read_field(out: &mut Vec<u8>, field: &FieldDescriptor, json: &Js, depth: usize) -> Option<()> {
    let kind = field.kind();
    if field.is_map() {
        let Kind::Message(entry) = kind else { return None };
        if entry.map_entry_key_field().kind() != Kind::String || !matches!(json, Js::Obj(_)) {
            return None;
        }
        let kind = entry.map_entry_value_field().kind();
        for (key, value) in json.js_entries() {
            let mut entry = Vec::new();
            put_bytes(&mut entry, 1, key.as_bytes());
            read_value(&mut entry, 2, &kind, value, depth)?;
            put_bytes(out, field.number(), &entry);
        }
        return Some(());
    }
    if field.cardinality() == Cardinality::Repeated {
        let Js::Arr(items) = json else { return None };
        return items
            .iter()
            .try_for_each(|item| read_value(out, field.number(), &kind, item, depth));
    }
    read_value(out, field.number(), &kind, json, depth)
}

/// Writes one value as field `number` of a message.
fn read_value(out: &mut Vec<u8>, number: u32, kind: &Kind, json: &Js, depth: usize) -> Option<()> {
    let value = match (kind, json) {
        (Kind::Bool, Js::Bool(value)) => u64::from(*value),
        (Kind::Double, Js::Num(value)) => value.to_bits(),
        // A negative int32 is sign-extended.
        (Kind::Int32 | Kind::Sfixed32, _) => {
            i64::from(i32::try_from(read_integer(json)?).ok()?) as u64
        }
        (Kind::Uint32 | Kind::Fixed32, _) => u32::try_from(read_integer(json)?).ok()?.into(),
        (Kind::Int64 | Kind::Sfixed64, _) => read_int64(json)? as u64,
        (Kind::Uint64 | Kind::Fixed64, _) => u64::try_from(read_int64(json)?).ok()?,
        (Kind::Enum(desc), Js::Str(name)) => {
            i64::from(desc.values().find(|v| v.name() == name)?.number()) as u64
        }
        (Kind::String, Js::Str(text)) => {
            put_bytes(out, number, text.as_bytes());
            return Some(());
        }
        (Kind::Bytes, Js::Str(text)) => {
            put_bytes(out, number, &BASE64_STANDARD.decode(text).ok()?);
            return Some(());
        }
        (Kind::Message(desc), _) => {
            put_bytes(out, number, &read_message(desc, json, depth + 1)?);
            return Some(());
        }
        // Also float and the zigzag integers, which `coc.v1` doesn't use.
        _ => return None,
    };
    let wire_type = wire_type(kind);
    put_varint(out, u64::from(number) << 3 | wire_type);
    match wire_type {
        1 => out.extend(value.to_le_bytes()),
        5 => out.extend((value as u32).to_le_bytes()),
        _ => put_varint(out, value),
    }
    Some(())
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

/// A number that is an exact integer.
fn read_integer(json: &Js) -> Option<i64> {
    match json {
        Js::Num(n) if n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64 => Some(*n as i64),
        _ => None,
    }
}

/// A 64-bit integer as a client writes it: its decimal text, or a number that
/// is exact.
fn read_int64(json: &Js) -> Option<i64> {
    match json {
        Js::Str(text) => text.parse().ok().filter(|n: &i64| n.to_string() == *text),
        _ => read_integer(json),
    }
}

fn read_well_known(desc: &MessageDescriptor, json: &Js) -> Option<Vec<u8>> {
    Some(match (desc.name(), json) {
        ("Timestamp", Js::Str(text)) => {
            // As `Date.toISOString` and connect-es write it.
            if text.len() < 20
                || !text.is_ascii()
                || !text.ends_with('Z')
                || &text[10..11] != "T"
                || text.starts_with("0000")
            {
                return None;
            }
            text.parse::<prost_types::Timestamp>().ok()?.encode_to_vec()
        }
        ("FieldMask", Js::Str(text)) => {
            let paths = text.split(',').filter(|_| !text.is_empty()).map(|path| {
                let plain = !path.is_empty()
                    && path.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.');
                plain.then(|| snake_case(path))
            });
            prost_types::FieldMask { paths: paths.collect::<Option<_>>()? }.encode_to_vec()
        }
        ("Struct", Js::Obj(_)) => json_struct(json).encode_to_vec(),
        ("Value", _) => json_value(json).encode_to_vec(),
        ("ListValue", Js::Arr(items)) => {
            ListValue { values: items.iter().map(json_value).collect() }.encode_to_vec()
        }
        _ => return None,
    })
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
