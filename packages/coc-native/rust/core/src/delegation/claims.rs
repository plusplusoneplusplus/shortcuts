//! What two servers exchange about one request: its binding, the private
//! secret that owns the receipt, and the digest of the exact work.
//!
//! The secret and the token digests never appear in a refusal.

use sha2::{Digest, Sha256};

use super::shapes::{self, BINDING, CLAIM, INTENT, RECEIPT};
use super::{object, parse, string, unknown, Answer, Refusal};
use crate::ralph::json::Js;

pub(super) fn run(step: &str, op: &Js) -> Answer {
    match step {
        "parse" => parse(&CLAIM, &op.prop("claim")),
        "admit" => admitted_claim(&op.prop("claim"), &op.prop("serverIdentity")),
        "receipt" => receipt(op),
        "body" => parse(&shapes::body(&string(&op.prop("kind"))), &op.prop("body")),
        "intentDigest" => intent_digest(&string(&op.prop("canonical"))),
        "tokenDigest" => Ok(Js::Str(token_digest(&string(&op.prop("token"))))),
        "ownsReceipt" => Ok(Js::Bool(owns(&op.prop("digest"), &op.prop("token")))),
        "same" => Ok(Js::Bool(same_binding(&op.prop("a"), &op.prop("b")))),
        _ => unknown(step),
    }
}

/// The fields of a binding alone: a claim's secret never enters a receipt.
pub(super) fn pick_binding(input: &Js) -> Js {
    let keys = [
        "version",
        "requestId",
        "originServerIdentity",
        "parent",
        "destination",
        "kind",
        "targetProcessId",
        "intentDigest",
    ];
    object(keys.into_iter().map(|key| (key, input.prop(key))).collect())
}

/// `input`'s binding, for this destination and from another server.
pub(super) fn binding_for(input: &Js, server_identity: &Js) -> Answer {
    let binding = parse(&BINDING, &pick_binding(input))?;
    if binding.prop("destination").prop("serverIdentity") != *server_identity
        || binding.prop("originServerIdentity") == *server_identity
        || !shapes::target_fits(&binding)
    {
        return Refusal::text("Invalid destination admission owner or target");
    }
    Ok(binding)
}

fn admitted_claim(claim: &Js, server_identity: &Js) -> Answer {
    match CLAIM.parse(claim) {
        Ok(claim)
            if claim.prop("destination").prop("serverIdentity") == *server_identity
                && claim.prop("originServerIdentity") != *server_identity =>
        {
            Ok(claim)
        }
        _ => Refusal::text("Invalid remote delegation claim"),
    }
}

/// Compares the fields, so property order cannot change what a request is.
pub(super) fn same_binding(a: &Js, b: &Js) -> bool {
    let same = |key: &str| a.prop(key) == b.prop(key);
    let same_in = |key: &str, inner: &str| a.prop(key).prop(inner) == b.prop(key).prop(inner);
    ["version", "requestId", "originServerIdentity", "kind", "targetProcessId", "intentDigest"]
        .into_iter()
        .all(same)
        && same_in("parent", "workspaceId")
        && same_in("parent", "processId")
        && same_in("destination", "serverIdentity")
        && same_in("destination", "workspaceId")
}

/// A receipt the destination answered to `claim`.
fn receipt(op: &Js) -> Answer {
    let receipt = parse(&RECEIPT, &op.prop("receipt"))?;
    if !same_binding(&op.prop("claim"), &receipt) {
        return Refusal::text("Remote receipt owner mismatch");
    }
    Ok(receipt)
}

/// `[origin, parent workspace, request]`: what names a request at its
/// destination, where other origins' ids may repeat.
pub(super) fn request_key(binding: &Js) -> String {
    let key = Js::Arr(vec![
        binding.prop("originServerIdentity"),
        binding.prop("parent").prop("workspaceId"),
        binding.prop("requestId"),
    ]);
    key.stringify().unwrap_or_default()
}

/// The result event of a request; it holds the origin's exact request.
pub(super) fn terminal_event_id(binding: &Js) -> String {
    format!("remote:{}:terminal", request_key(binding))
}

fn hex(bytes: impl AsRef<[u8]>) -> String {
    bytes.as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The bytes of the leading hex pairs, as Node's `hex` encoding reads them.
fn from_hex(text: &str) -> Vec<u8> {
    text.as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map_while(|pair| {
            let digit = |byte: u8| char::from(byte).to_digit(16);
            u8::try_from(digit(pair[0])? * 16 + digit(pair[1])?).ok()
        })
        .collect()
}

/// Only this digest of the secret is ever saved at the destination.
pub(super) fn token_digest(token: &str) -> String {
    hex(Sha256::digest(from_hex(token)))
}

/// Whether `token` made `digest`, in constant time. A row without a digest
/// (from before receipts had secrets) belongs to no one.
pub(super) fn owns(digest: &Js, token: &Js) -> bool {
    let (Js::Str(digest), Js::Str(token)) = (digest, token) else { return false };
    let (saved, given) = (from_hex(digest), Sha256::digest(from_hex(token)));
    saved.len() == given.len()
        && saved.iter().zip(given).fold(0, |differs, (a, b)| differs | (a ^ b)) == 0
}

/// The digest of an intent's canonical text, once it has an intent's shape.
fn intent_digest(canonical: &str) -> Answer {
    let Some(intent) = Js::parse(canonical) else {
        return Refusal::text("Invalid or oversized remote execution intent");
    };
    parse(&INTENT, &intent)?;
    Ok(Js::Str(hex(Sha256::digest(canonical))))
}
