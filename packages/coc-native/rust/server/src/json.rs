//! Connect JSON for any `coc.v1` message, from the schema's descriptors, as
//! connect-es (protobuf-es) reads and writes it.
//!
//! [`encode`] writes fields in proto number order under their JSON names and
//! leaves out what is unset or, without presence, at its default. The entries
//! of a `map` field and of a `Struct` come out sorted by key: Rust keeps no
//! insertion order, so their order can differ from Node's.
//!
//! [`decode`] is strict: it reads only the spelling clients write and answers
//! `None` for everything else, also for some bodies connect-es would take, so
//! Node decides those and words their errors.

use std::sync::LazyLock;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::{Message, Name};
use coc_native_core::transcripts::json::{write_js_number, write_js_string};
use prost_reflect::{
    Cardinality, DescriptorPool, DynamicMessage, FieldDescriptor, Kind, MapKey, MessageDescriptor,
    ReflectMessage, Value,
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
    let message = DynamicMessage::decode(descriptor(full_name), bytes).ok()?;
    let mut out = String::with_capacity(bytes.len() * 2);
    write_message(&mut out, &message);
    Some(out)
}

/// `{`, then each entry's name, `:` and whatever `write` adds, then `}`.
fn write_object<T>(
    out: &mut String,
    entries: impl Iterator<Item = (String, T)>,
    write: impl Fn(&mut String, &T),
) {
    out.push('{');
    for (index, (name, value)) in entries.enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_js_string(out, &name);
        out.push(':');
        write(out, &value);
    }
    out.push('}');
}

fn write_list(out: &mut String, items: &[Value], write: impl Fn(&mut String, &Value)) {
    out.push('[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write(out, item);
    }
    out.push(']');
}

fn write_message(out: &mut String, message: &DynamicMessage) {
    let desc = message.descriptor();
    if desc.full_name().starts_with("google.protobuf.") {
        return write_well_known(out, message);
    }
    let mut fields: Vec<FieldDescriptor> =
        desc.fields().filter(|field| message.has_field(field)).collect();
    fields.sort_by_key(FieldDescriptor::number);
    let entries = fields.into_iter().map(|field| (field.json_name().to_owned(), field));
    write_object(out, entries, |out, field| {
        write_field(out, field, &message.get_field(field));
    });
}

fn write_field(out: &mut String, field: &FieldDescriptor, value: &Value) {
    let kind = field.kind();
    match value {
        Value::List(items) => write_list(out, items, |out, item| write_value(out, &kind, item)),
        Value::Map(entries) => {
            let kind = match &kind {
                Kind::Message(entry) => entry.map_entry_value_field().kind(),
                _ => unreachable!("a map field's kind is its entry message"),
            };
            let mut sorted: Vec<(String, &Value)> =
                entries.iter().map(|(key, value)| (map_key(key), value)).collect();
            sorted.sort_by(|a, b| a.0.cmp(&b.0));
            write_object(out, sorted.into_iter(), |out, value| write_value(out, &kind, value));
        }
        value => write_value(out, &kind, value),
    }
}

fn map_key(key: &MapKey) -> String {
    match key {
        MapKey::Bool(key) => key.to_string(),
        MapKey::I32(key) => key.to_string(),
        MapKey::I64(key) => key.to_string(),
        MapKey::U32(key) => key.to_string(),
        MapKey::U64(key) => key.to_string(),
        MapKey::String(key) => key.clone(),
    }
}

fn write_value(out: &mut String, kind: &Kind, value: &Value) {
    match value {
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::I32(value) => out.push_str(&value.to_string()),
        Value::U32(value) => out.push_str(&value.to_string()),
        Value::I64(value) => write_js_string(out, &value.to_string()),
        Value::U64(value) => write_js_string(out, &value.to_string()),
        Value::F32(value) => write_number(out, f64::from(*value)),
        Value::F64(value) => write_number(out, *value),
        Value::String(value) => write_js_string(out, value),
        Value::Bytes(value) => write_js_string(out, &BASE64_STANDARD.encode(value)),
        Value::EnumNumber(number) => {
            match kind.as_enum().and_then(|desc| desc.get_value(*number)) {
                Some(value) => write_js_string(out, value.name()),
                None => out.push_str(&number.to_string()),
            }
        }
        Value::Message(message) => write_message(out, message),
        Value::List(_) | Value::Map(_) => unreachable!("a list or map holds single values"),
    }
}

fn write_number(out: &mut String, value: f64) {
    match value {
        value if value.is_nan() => out.push_str("\"NaN\""),
        f64::INFINITY => out.push_str("\"Infinity\""),
        f64::NEG_INFINITY => out.push_str("\"-Infinity\""),
        value => write_js_number(out, value),
    }
}

fn write_well_known(out: &mut String, message: &DynamicMessage) {
    match message.descriptor().name() {
        "Timestamp" => {
            let time: prost_types::Timestamp = message.transcode_to().unwrap_or_default();
            write_js_string(out, &time.to_string());
        }
        "FieldMask" => {
            let mask: prost_types::FieldMask = message.transcode_to().unwrap_or_default();
            let paths: Vec<String> = mask.paths.iter().map(|path| camel_case(path)).collect();
            write_js_string(out, &paths.join(","));
        }
        "Struct" => write_struct(out, &message.transcode_to().unwrap_or_default()),
        "Value" => write_json(out, &message.transcode_to().unwrap_or_default()),
        "ListValue" => {
            let list: prost_types::ListValue = message.transcode_to().unwrap_or_default();
            write_json(
                out,
                &prost_types::Value { kind: Some(prost_types::value::Kind::ListValue(list)) },
            );
        }
        name => unreachable!("coc.v1 uses no google.protobuf.{name}"),
    }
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

fn write_struct(out: &mut String, value: &prost_types::Struct) {
    let entries = value.fields.iter().map(|(key, value)| (key.clone(), value));
    write_object(out, entries, |out, value| write_json(out, value));
}

fn write_json(out: &mut String, value: &prost_types::Value) {
    use prost_types::value::Kind;
    match &value.kind {
        None | Some(Kind::NullValue(_)) => out.push_str("null"),
        Some(Kind::BoolValue(value)) => out.push_str(if *value { "true" } else { "false" }),
        Some(Kind::NumberValue(value)) => write_number(out, *value),
        Some(Kind::StringValue(value)) => write_js_string(out, value),
        Some(Kind::StructValue(value)) => write_struct(out, value),
        Some(Kind::ListValue(list)) => {
            out.push('[');
            for (index, item) in list.values.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(out, item);
            }
            out.push(']');
        }
    }
}
