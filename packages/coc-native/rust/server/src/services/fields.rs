//! Answers written field by field, for messages with a `google.protobuf.Struct`:
//! prost sorts its keys, while Node writes them in the object's own order.

use bytes::Bytes;
use coc_api::{Message, Name};
use coc_native_core::storage_snapshot::json::JsJson;

use super::Codec;
use crate::json;

/// A message written field by field, in field number order, in the request's
/// codec.
pub struct Fields {
    pub codec: Codec,
    pub out: Vec<u8>,
}

impl Fields {
    pub fn new(codec: Codec) -> Self {
        Fields { codec, out: Vec::new() }
    }

    /// One length-delimited field.
    pub fn field(
        mut self,
        number: u32,
        name: &str,
        proto: impl FnOnce() -> Vec<u8>,
        json: impl FnOnce() -> String,
    ) -> Self {
        match self.codec {
            Codec::Proto => put(&mut self.out, number, &proto()),
            Codec::Json => {
                self.comma();
                self.out.extend_from_slice(format!("\"{name}\":").as_bytes());
                self.out.extend_from_slice(json().as_bytes());
            }
        }
        self
    }

    fn comma(&mut self) {
        if !self.out.is_empty() {
            self.out.push(b',');
        }
    }

    /// The set fields of `part`.
    pub fn part<M: Message + Name>(mut self, part: &M) -> Self {
        match self.codec {
            Codec::Proto => part.encode(&mut self.out).expect("a Vec grows"),
            Codec::Json => {
                let text = json::encode(part);
                let fields = &text[1..text.len() - 1];
                if !fields.is_empty() {
                    self.comma();
                    self.out.extend_from_slice(fields.as_bytes());
                }
            }
        }
        self
    }

    pub fn end(self) -> Bytes {
        match self.codec {
            Codec::Proto => Bytes::from(self.out),
            Codec::Json => Bytes::from([b"{", &self.out[..], b"}"].concat()),
        }
    }
}

/// A length-delimited protobuf field.
pub fn put(out: &mut Vec<u8>, number: u32, bytes: &[u8]) {
    varint(out, u64::from(number << 3 | 2));
    varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// `google.protobuf.Struct` with the object's own key order.
pub fn struct_bytes(object: &JsJson) -> Vec<u8> {
    let mut out = Vec::new();
    if let JsJson::Obj(fields) = object {
        for (key, value) in fields {
            let mut entry = Vec::new();
            put(&mut entry, 1, String::from_utf16_lossy(key).as_bytes());
            put(&mut entry, 2, &value_bytes(value));
            put(&mut out, 1, &entry);
        }
    }
    out
}

/// `google.protobuf.Value`.
fn value_bytes(value: &JsJson) -> Vec<u8> {
    let mut out = Vec::new();
    match value {
        JsJson::Null => out.extend([1 << 3, 0]),
        JsJson::Num(n) => {
            out.push(2 << 3 | 1);
            out.extend(n.to_le_bytes());
        }
        JsJson::Str(units) => put(&mut out, 3, String::from_utf16_lossy(units).as_bytes()),
        JsJson::Bool(b) => out.extend([4 << 3, u8::from(*b)]),
        JsJson::Obj(_) => put(&mut out, 5, &struct_bytes(value)),
        JsJson::Arr(items) => {
            let mut list = Vec::new();
            items.iter().for_each(|item| put(&mut list, 1, &value_bytes(item)));
            put(&mut out, 6, &list);
        }
    }
    out
}
