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
//! Node decides those and words their errors. The fields of a `Struct` it read
//! are in no order.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::json::{Kind as JsonKind, ListValue, Struct, Value as JsonValue};
use coc_api::{Message, Name};
use coc_native_core::transcripts::json::{write_js_number, write_js_string};
use prost_reflect::{
    Cardinality, DescriptorPool, DynamicMessage, FieldDescriptor, Kind, MapKey, MessageDescriptor,
    Value,
};
use serde_json::Value as Json;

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
    let body: Json = serde_json::from_slice(body).ok()?;
    Some(read_message(&descriptor(full_name), &body, 0)?.encode_to_vec())
}

fn read_message(desc: &MessageDescriptor, json: &Json, depth: usize) -> Option<DynamicMessage> {
    if depth > MAX_DEPTH {
        return None;
    }
    if desc.full_name().starts_with("google.protobuf.") {
        return read_well_known(desc, json);
    }
    let object = json.as_object()?;
    let mut message = DynamicMessage::new(desc.clone());
    for field in desc.fields() {
        let (name, json_name) = (field.name(), field.json_name());
        let value = match (object.get(json_name), object.get(name)) {
            (Some(_), Some(_)) if name != json_name => return None,
            (Some(value), _) | (None, Some(value)) => value,
            (None, None) => continue,
        };
        // `null` leaves a field unset, except the type that holds a null.
        if value.is_null()
            && !matches!(field.kind(), Kind::Message(m) if m.full_name() == "google.protobuf.Value")
        {
            continue;
        }
        if let Some(oneof) = field.containing_oneof() {
            if oneof.fields().any(|other| message.has_field(&other)) {
                return None;
            }
        }
        message.set_field(&field, read_field(&field, value, depth)?);
    }
    Some(message)
}

fn read_field(field: &FieldDescriptor, json: &Json, depth: usize) -> Option<Value> {
    if field.is_map() {
        let Kind::Message(entry) = field.kind() else { return None };
        if entry.map_entry_key_field().kind() != Kind::String {
            return None;
        }
        let kind = entry.map_entry_value_field().kind();
        let read = |(key, value): (&String, &Json)| {
            Some((MapKey::String(key.clone()), read_value(&kind, value, depth)?))
        };
        return json.as_object()?.iter().map(read).collect::<Option<_>>().map(Value::Map);
    }
    let kind = field.kind();
    if field.cardinality() == Cardinality::Repeated {
        let items = json.as_array()?.iter().map(|item| read_value(&kind, item, depth));
        return items.collect::<Option<_>>().map(Value::List);
    }
    read_value(&kind, json, depth)
}

fn read_value(kind: &Kind, json: &Json, depth: usize) -> Option<Value> {
    Some(match kind {
        Kind::Bool => Value::Bool(json.as_bool()?),
        Kind::String => Value::String(json.as_str()?.to_owned()),
        Kind::Bytes => Value::Bytes(BASE64_STANDARD.decode(json.as_str()?).ok()?.into()),
        Kind::Double => Value::F64(json.as_f64()?),
        Kind::Int32 | Kind::Sint32 | Kind::Sfixed32 => {
            Value::I32(i32::try_from(json.as_i64()?).ok()?)
        }
        Kind::Uint32 | Kind::Fixed32 => Value::U32(u32::try_from(json.as_i64()?).ok()?),
        Kind::Int64 | Kind::Sint64 | Kind::Sfixed64 => Value::I64(read_int64(json)?),
        Kind::Uint64 | Kind::Fixed64 => Value::U64(u64::try_from(read_int64(json)?).ok()?),
        Kind::Float => return None,
        Kind::Enum(desc) => {
            Value::EnumNumber(desc.values().find(|v| Some(v.name()) == json.as_str())?.number())
        }
        Kind::Message(desc) => Value::Message(read_message(desc, json, depth + 1)?),
    })
}

/// A 64-bit integer as a client writes it: its decimal text, or a number that
/// is exact.
fn read_int64(json: &Json) -> Option<i64> {
    match json {
        Json::String(text) => text.parse().ok().filter(|n: &i64| n.to_string() == *text),
        _ => json.as_i64().filter(|n| n.unsigned_abs() <= MAX_SAFE_INTEGER as u64),
    }
}

fn read_well_known(desc: &MessageDescriptor, json: &Json) -> Option<DynamicMessage> {
    let mut message = DynamicMessage::new(desc.clone());
    match desc.name() {
        "Timestamp" => {
            // As `Date.toISOString` and connect-es write it.
            let text = json.as_str()?;
            if text.len() < 20
                || !text.is_ascii()
                || !text.ends_with('Z')
                || &text[10..11] != "T"
                || text.starts_with("0000")
            {
                return None;
            }
            let time: prost_types::Timestamp = text.parse().ok()?;
            message.transcode_from(&time).ok()?;
        }
        "FieldMask" => {
            let text = json.as_str()?;
            let paths = text.split(',').filter(|_| !text.is_empty()).map(|path| {
                let plain = !path.is_empty()
                    && path.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.');
                plain.then(|| Value::String(snake_case(path)))
            });
            message.set_field_by_name("paths", Value::List(paths.collect::<Option<_>>()?));
        }
        "Struct" => message.transcode_from(&read_struct(json.as_object()?)?).ok()?,
        "Value" => message.transcode_from(&read_json(json)?).ok()?,
        "ListValue" => {
            let values = json.as_array()?.iter().map(read_json).collect::<Option<_>>()?;
            message.transcode_from(&prost_types::ListValue { values }).ok()?;
        }
        _ => return None,
    }
    Some(message)
}

fn read_struct(object: &serde_json::Map<String, Json>) -> Option<prost_types::Struct> {
    let fields = object.iter().map(|(key, value)| Some((key.clone(), read_json(value)?)));
    Some(prost_types::Struct { fields: fields.collect::<Option<_>>()? })
}

fn read_json(json: &Json) -> Option<prost_types::Value> {
    use prost_types::value::Kind;
    let kind = match json {
        Json::Null => Kind::NullValue(0),
        Json::Bool(value) => Kind::BoolValue(*value),
        Json::Number(value) => Kind::NumberValue(value.as_f64()?),
        Json::String(value) => Kind::StringValue(value.clone()),
        Json::Array(items) => {
            let values = items.iter().map(read_json).collect::<Option<_>>()?;
            Kind::ListValue(prost_types::ListValue { values })
        }
        Json::Object(object) => Kind::StructValue(read_struct(object)?),
    };
    Some(prost_types::Value { kind: Some(kind) })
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

fn write_list(out: &mut String, kind: &Kind, values: &[(u32, Wire<'_>)]) -> Option<()> {
    let wire_type = match kind {
        Kind::String | Kind::Bytes | Kind::Message(_) => 2,
        Kind::Double | Kind::Fixed64 | Kind::Sfixed64 => 1,
        Kind::Float | Kind::Fixed32 | Kind::Sfixed32 => 5,
        _ => 0,
    };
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
