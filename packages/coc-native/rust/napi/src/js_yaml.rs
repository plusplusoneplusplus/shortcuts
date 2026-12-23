//! N-API bindings for js-yaml's `load` and `dump`.
//!
//! `loadYaml` builds the JavaScript value itself rather than crossing as JSON
//! text: YAML also holds dates, bytes, infinities and collections that share
//! or contain each other.

use coc_native_core::js_yaml;
use coc_native_core::js_yaml_load::{self, Document, Value};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Array, JsObjectValue, Null, Object, ToNapiValue, Uint8Array, Unknown};
use napi::{Env, Error, JsString, JsValue, Property, PropertyAttributes, Result, Status};
use napi_derive::napi;

/// Turns a document's collections into JavaScript ones, each once.
struct Builder<'env, 'doc> {
    env: &'env Env,
    document: &'doc Document,
    sequences: Vec<Option<Array<'env>>>,
    mappings: Vec<Option<Object<'env>>>,
    /// Collections created but not filled yet.
    pending: Vec<Value>,
}

impl<'env> Builder<'env, '_> {
    fn unknown(&self, value: impl ToNapiValue) -> Result<Unknown<'env>> {
        value.into_unknown(self.env)
    }

    fn value(&mut self, value: &Value) -> Result<Unknown<'env>> {
        match value {
            Value::Null => self.unknown(Null),
            Value::Bool(value) => self.unknown(*value),
            Value::Num(value) => self.unknown(*value),
            Value::Str(text) => Ok(self.env.create_string_utf16(text)?.to_unknown()),
            Value::Date(ms) => Ok(self.env.create_date(*ms)?.to_unknown()),
            Value::Binary(bytes) => self.unknown(Uint8Array::from(bytes.to_vec())),
            Value::Seq(id) => {
                if self.sequences[*id].is_none() {
                    let length = self.document.sequences[*id].len() as u32;
                    self.sequences[*id] = Some(self.env.create_array(length)?);
                    self.pending.push(value.clone());
                }
                Ok(self.sequences[*id].as_ref().expect("just created").to_unknown())
            }
            Value::Map(id) => {
                if self.mappings[*id].is_none() {
                    self.mappings[*id] = Some(Object::new(self.env)?);
                    self.pending.push(value.clone());
                }
                Ok(self.mappings[*id].as_ref().expect("just created").to_unknown())
            }
        }
    }

    fn fill(&mut self) -> Result<()> {
        while let Some(collection) = self.pending.pop() {
            match collection {
                Value::Seq(id) => {
                    for (at, item) in self.document.sequences[id].iter().enumerate() {
                        let item = self.value(item)?;
                        self.sequences[id].as_mut().expect("created").set(at as u32, item)?;
                    }
                }
                Value::Map(id) => {
                    for (key, value) in self.document.mappings[id].entries() {
                        let name = self.env.create_string_utf16(key)?;
                        let value = self.value(value)?;
                        let mapping = self.mappings[id].as_mut().expect("created");
                        if key.iter().copied().eq("__proto__".encode_utf16()) {
                            // Assigning it would set the prototype.
                            let property = Property::new()
                                .with_utf8_name("__proto__")?
                                .with_value(&value)
                                .with_property_attributes(
                                    PropertyAttributes::Writable
                                        | PropertyAttributes::Enumerable
                                        | PropertyAttributes::Configurable,
                                );
                            mapping.define_properties(&[property])?;
                        } else {
                            mapping.set_property(name, value)?;
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// js-yaml's `load(text)`: `undefined` for an empty text, and its error text
/// (reason, line, column and snippet) when the text is not one document.
#[napi(ts_return_type = "unknown")]
pub fn load_yaml<'env>(env: &'env Env, text: JsString<'env>) -> Result<Unknown<'env>> {
    let mut input = text.into_utf16()?.as_slice().to_vec();
    // N-API's own closing 0, which JavaScript does not count.
    input.pop();
    let document = js_yaml_load::load_utf16(input)
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))?;
    let Some(document) = document else { return ().into_unknown(env) };
    let mut builder = Builder {
        env,
        sequences: vec![None; document.sequences.len()],
        mappings: vec![None; document.mappings.len()],
        document: &document,
        pending: Vec::new(),
    };
    let root = builder.value(&document.root)?;
    builder.fill()?;
    Ok(root)
}

/// js-yaml's `dump(value, { lineWidth })` for a value given as JSON text;
/// `lineWidth` -1 never folds.
#[napi]
pub fn dump_yaml(json: String, line_width: i64) -> Result<String> {
    let value = Json::parse(&json).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))?;
    Ok(js_yaml::dump(&value, line_width))
}
