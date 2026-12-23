//! `google.protobuf.Struct`, `Value` and `ListValue` as the `coc.v1` types
//! hold them. The wire form is the same as `prost_types`', which keeps the
//! fields of an object sorted by name: these keep the order they came in, as
//! a JavaScript object does.

use prost::{Message, Oneof};

#[derive(Clone, PartialEq, Message)]
pub struct Struct {
    /// A `map` field is a list of its entries on the wire.
    #[prost(message, repeated, tag = "1")]
    pub fields: Vec<Entry>,
}

#[derive(Clone, PartialEq, Message)]
pub struct Entry {
    #[prost(string, tag = "1")]
    pub key: String,
    #[prost(message, optional, tag = "2")]
    pub value: Option<Value>,
}

#[derive(Clone, PartialEq, Message)]
pub struct Value {
    #[prost(oneof = "Kind", tags = "1, 2, 3, 4, 5, 6")]
    pub kind: Option<Kind>,
}

#[derive(Clone, PartialEq, Oneof)]
pub enum Kind {
    /// Always 0, `NULL_VALUE`.
    #[prost(int32, tag = "1")]
    Null(i32),
    #[prost(double, tag = "2")]
    Number(f64),
    #[prost(string, tag = "3")]
    Text(String),
    #[prost(bool, tag = "4")]
    Bool(bool),
    #[prost(message, tag = "5")]
    Struct(Struct),
    #[prost(message, tag = "6")]
    List(ListValue),
}

#[derive(Clone, PartialEq, Message)]
pub struct ListValue {
    #[prost(message, repeated, tag = "1")]
    pub values: Vec<Value>,
}
