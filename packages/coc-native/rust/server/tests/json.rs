//! `json` against protobuf-es: `fixtures/json/golden.json` comes from
//! `fixtures/json/generate-golden.cjs`.

use coc_server::json::{decode_named, encode_named};
use serde_json::Value;

fn golden(section: &str) -> Vec<Vec<Value>> {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/json/golden.json");
    let mut json: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    serde_json::from_value(json[section].take()).unwrap()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}

#[test]
fn writes_every_message_like_protobuf_es() {
    let rows = golden("write");
    assert!(rows.len() > 500, "{} samples", rows.len());
    for row in rows {
        let (name, bytes) = (row[0].as_str().unwrap(), unhex(row[1].as_str().unwrap()));
        let (ours, theirs) = (encode_named(name, &bytes).unwrap(), row[2].as_str().unwrap());
        let same = ours.bytes().zip(theirs.bytes()).take_while(|(a, b)| a == b).count();
        let from = |text: &str| String::from_utf8_lossy(&text.as_bytes()[same..]).into_owned();
        assert_eq!(from(&ours), from(theirs), "{name} differs after {same} bytes");
    }
}

/// Every body is read, or refused in its words, like protobuf-es does.
#[test]
fn reads_bodies_like_protobuf_es() {
    // The JSON is compared, because prost leaves out the empty value of a map
    // entry that protobuf-es writes.
    let mut wrong = Vec::new();
    let mut check = |name: &str, json: &str, hex: Option<&str>, why: Option<&str>| {
        let read = decode_named(name, json.as_bytes()).map(|bytes| encode_named(name, &bytes));
        let expected = match hex {
            Some(hex) => Ok(encode_named(name, &unhex(hex))),
            None => Err(why.unwrap().to_owned()),
        };
        if read != expected {
            wrong.push(format!("{name} {json}\n  read     {read:?}\n  expected {expected:?}"));
        }
    };
    for row in golden("read") {
        let text = |i: usize| row.get(i).and_then(Value::as_str);
        check(text(0).unwrap(), text(1).unwrap(), text(2), text(3));
    }
    for row in golden("write") {
        check(row[0].as_str().unwrap(), row[2].as_str().unwrap(), row[1].as_str(), None);
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Only a missing end is said in V8's words.
#[test]
fn refuses_what_is_no_json() {
    let cut_off = decode_named("coc.v1.DiffRequest", b"[").unwrap_err();
    assert!(cut_off.ends_with(" from JSON: Unexpected end of JSON input"), "{cut_off}");
    for body in ["", "{", "{\"a\":1}}", "{\"repoId\":\"\\ud800\"}"] {
        let why = decode_named("coc.v1.DiffRequest", body.as_bytes()).unwrap_err();
        assert!(why.starts_with("cannot decode message coc.v1.DiffRequest from JSON: "), "{why}");
    }
}

/// Deeper objects than prost reads are refused, not cut off.
#[test]
fn refuses_a_struct_nested_too_deeply() {
    let nested = |depth: usize| {
        format!("{{\"metadata\":{}1{}}}", "{\"a\":".repeat(depth), "}".repeat(depth)).into_bytes()
    };
    let read = |depth: usize| coc_server::json::decode::<coc_api::v1::Chat>(&nested(depth));
    assert!(read(25).is_ok());
    assert!(read(60).unwrap_err().ends_with("it is nested too deeply"));
    assert!(read(101).unwrap_err().ends_with("maximum recursion depth of 100 reached"));
}

/// The fields of an object are in JavaScript's order: array indexes, then the
/// rest as they came.
#[test]
fn an_object_keeps_its_order() {
    let read = |body: &str| {
        let bytes = decode_named("google.protobuf.Struct", body.as_bytes()).unwrap();
        encode_named("google.protobuf.Struct", &bytes).unwrap()
    };
    let body = r#"{"z":{"b":1,"a":[{"d":null,"c":true}]},"10":1,"y":"x","9":2,"a":3}"#;
    let ordered = r#"{"9":2,"10":1,"z":{"b":1,"a":[{"d":null,"c":true}]},"y":"x","a":3}"#;
    assert_eq!(read(body), ordered);
}

#[test]
fn reads_the_bodies_clients_send() {
    for (name, json) in [
        ("DiffRequest", r#"{"repoId":"r","stage":"CHANGE_STAGE_STAGED","unknown":1}"#),
        ("DiffRequest", r#"{"repo_id":"r","commitSha":""}"#),
        ("DiffRequest", r#"{"formatPatch":{"shas":["a","b"]},"path":null}"#),
        ("ListCommitsRequest", r#"{"repoId":"r","pageSize":50,"refresh":true}"#),
        ("Attachment", r#"{"sizeBytes":"10000000000","data":"AAH+/w=="}"#),
        ("Commit", r#"{"committedAt":"2023-11-14T22:13:20.123Z"}"#),
        ("UpdateRepoRequest", r#"{"updateMask":"name,rootPath"}"#),
    ] {
        assert!(decode_named(&format!("coc.v1.{name}"), json.as_bytes()).is_ok(), "{json}");
    }
}
