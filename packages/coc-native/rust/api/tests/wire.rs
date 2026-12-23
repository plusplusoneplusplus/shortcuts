//! The Rust types decode what the TypeScript code (protobuf-es) encodes, and
//! encode it back to the same bytes. `fixtures/golden.json` comes from
//! `fixtures/generate-golden.cjs`.

use coc_api::json::Kind;
use coc_api::v1::*;
use coc_api::Message;

fn golden(name: &str) -> Vec<u8> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden.json");
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let hex = json[name].as_str().unwrap();
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

fn round_trip<M: Message + Default>(name: &str) -> M {
    let bytes = golden(name);
    let message = M::decode(bytes.as_slice()).unwrap();
    assert_eq!(message.encode_to_vec(), bytes, "{name} re-encodes to the same bytes");
    message
}

#[test]
fn scalars_and_flags() {
    let m: ModelChoice = round_trip("ModelChoice");
    assert_eq!(
        (m.provider.as_str(), m.model.as_str(), m.effort.as_str()),
        ("copilot", "gpt", "high")
    );
    assert!(m.auto);
    assert_eq!(m.effort_tier, "deep");

    let a: Attachment = round_trip("Attachment");
    assert_eq!(a.size_bytes, 10_000_000_000);
    assert_eq!(a.data, [0, 1, 2, 255]);
}

#[test]
fn nested_optional_and_repeated() {
    let n: SideNote = round_trip("SideNote");
    assert_eq!(n.turn_index, 3);
    assert_eq!(n.anchor.unwrap().context_after, "after");
    assert_eq!(n.question.as_deref(), Some("why?"));
    assert_eq!(n.model, None);
    assert_eq!(n.turns.len(), 2);
    assert_eq!(n.turns[0].question, None);
    assert_eq!(n.turns[1].question.as_deref(), Some("more?"));
    assert!(n.used_vision);
}

#[test]
fn well_known_types() {
    let t: QueueTask = round_trip("QueueTask");
    assert_eq!(t.position, -1);
    let created = t.created_at.unwrap();
    assert_eq!((created.seconds, created.nanos), (1_700_000_000, 123_000_000));
    assert!(t.frozen_until.is_none());
    let details = t.details.unwrap();
    let priority = details.fields.iter().find(|entry| entry.key == "priority").unwrap();
    let kind = &priority.value.as_ref().unwrap().kind;
    assert!(matches!(kind, Some(Kind::Text(s)) if s == "high"));
    assert_eq!(t.images, ["x", "y"]);
}
