//! Which answers from a desktop window are a browser command's result.

use std::collections::{HashMap, HashSet};

use super::{count, only_keys, text};
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::voice::js::{is_js_space, trim as js_trim};

const KEYS: [&str; 17] = [
    "tab",
    "title",
    "url",
    "tabs",
    "elements",
    "interactiveElements",
    "frames",
    "frame",
    "document",
    "truncated",
    "text",
    "textTotal",
    "value",
    "valueJson",
    "valueTruncated",
    "image",
    "handoffNote",
];
const FRAME_KEYS: [&str; 7] = ["id", "parent", "origin", "name", "document", "status", "depth"];
const ELEMENT_KEYS: [&str; 6] = ["ref", "role", "name", "depth", "checked", "frame"];

/// A frame, document or check id: 1 to 256 characters without spaces, `|`, `[` or `]`.
pub fn handle(value: Option<&Js>) -> Option<&str> {
    match value {
        Some(Js::Str(id))
            if !id.is_empty()
                && utf16_len(id) <= 256
                && !id.contains(|c| is_js_space(c) || matches!(c, '|' | '[' | ']')) =>
        {
            Some(id)
        }
        _ => None,
    }
}

/// The key is absent, or its value passes.
fn optional(value: &Js, key: &str, check: impl Fn(&Js) -> bool) -> bool {
    value.get(key).is_none_or(check)
}

fn is_str(value: &Js) -> bool {
    matches!(value, Js::Str(_))
}

fn is_bool(value: &Js) -> bool {
    matches!(value, Js::Bool(_))
}

fn short_text(value: &Js, key: &str, max: usize) -> bool {
    text(value, key).is_some_and(|text| utf16_len(text) <= max)
}

pub fn is_result(value: &Js) -> bool {
    let Js::Obj(entries) = value else { return false };
    only_keys(entries, &KEYS)
        && optional(value, "valueTruncated", is_bool)
        && ["valueJson", "tab", "title", "url", "text", "handoffNote"]
            .iter()
            .all(|key| optional(value, key, is_str))
        && ["frame", "document"]
            .iter()
            .all(|key| optional(value, key, |id| handle(Some(id)).is_some()))
        && optional(
            value,
            "truncated",
            |note| matches!(note, Js::Str(note) if !js_trim(note).is_empty() && utf16_len(note) <= 1024),
        )
        && optional(value, "frames", are_frames)
        && optional(value, "tabs", are_tabs)
        && ["elements", "interactiveElements"].iter().all(|key| optional(value, key, are_elements))
        && frames_agree(value)
        && optional(value, "textTotal", |total| count(Some(total)).is_some())
        && optional(value, "image", is_image)
}

fn are_frames(frames: &Js) -> bool {
    let Js::Arr(frames) = frames else { return false };
    let mut ids = HashSet::new();
    frames.len() <= 32
        && frames.iter().all(|frame| {
            let Js::Obj(entries) = frame else { return false };
            let id = handle(frame.get("id"));
            only_keys(entries, &FRAME_KEYS)
                && id.is_some_and(|id| ids.insert(id))
                && handle(frame.get("document")).is_some()
                && optional(frame, "parent", |parent| {
                    handle(Some(parent)).is_some_and(|parent| Some(parent) != id)
                })
                && short_text(frame, "name", 160)
                && short_text(frame, "origin", 256)
                && matches!(text(frame, "status"), Some("ready" | "loading" | "unavailable"))
                && count(frame.get("depth")).is_some_and(|depth| depth <= 8.0)
        })
}

fn are_tabs(tabs: &Js) -> bool {
    let Js::Arr(tabs) = tabs else { return false };
    tabs.iter().all(|tab| {
        matches!(tab, Js::Obj(_))
            && ["id", "title", "url"].iter().all(|key| text(tab, key).is_some())
            && matches!(text(tab, "engine"), Some("electron" | "webview2" | "wkwebview"))
    })
}

fn are_elements(elements: &Js) -> bool {
    let Js::Arr(elements) = elements else { return false };
    let mut refs = HashSet::new();
    elements.iter().all(|element| {
        let Js::Obj(entries) = element else { return false };
        only_keys(entries, &ELEMENT_KEYS)
            && text(element, "ref").is_some_and(|id| refs.insert(id))
            && text(element, "role").is_some()
            && text(element, "name").is_some()
            && count(element.get("depth")).is_some()
            && optional(element, "checked", is_bool)
            && optional(element, "frame", |id| handle(Some(id)).is_some())
    })
}

/// With a frame list, frames nest by depth without cycles, the result's own
/// frame shows the listed document, and every element names a listed frame.
fn frames_agree(value: &Js) -> bool {
    let Some(Js::Arr(list)) = value.get("frames") else { return true };
    let frames: HashMap<&str, &Js> =
        list.iter().filter_map(|frame| Some((text(frame, "id")?, frame))).collect();
    let shown = text(value, "frame").and_then(|id| frames.get(id));
    if shown.is_some_and(|frame| text(frame, "document") != text(value, "document")) {
        return false;
    }
    // A listed parent is less deep than its child, so there is no cycle either.
    let depth = |frame: &Js| frame.prop("depth").to_number();
    let nested = list.iter().all(|frame| {
        let parent = text(frame, "parent").and_then(|id| frames.get(id));
        parent.is_none_or(|parent| depth(parent) < depth(frame))
    });
    if !nested {
        return false;
    }
    let mut refs: HashMap<&str, &str> = HashMap::new();
    let elements = ["elements", "interactiveElements"]
        .into_iter()
        .filter_map(|key| match value.get(key) {
            Some(Js::Arr(elements)) => Some(elements),
            _ => None,
        })
        .flatten();
    for element in elements {
        let (Some(id), Some(frame)) = (text(element, "ref"), text(element, "frame")) else {
            return false;
        };
        if !is_element_ref(id)
            || !frames.contains_key(frame)
            || *refs.entry(id).or_insert(frame) != frame
        {
            return false;
        }
    }
    true
}

/// `e1`, `e2`, …
fn is_element_ref(id: &str) -> bool {
    id.strip_prefix('e').is_some_and(|digits| {
        !digits.is_empty()
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

/// A JPEG as base64 text.
fn is_image(image: &Js) -> bool {
    let Some(data) = text(image, "data") else { return false };
    let body = data.strip_suffix('=').unwrap_or(data);
    let body = body.strip_suffix('=').unwrap_or(body);
    text(image, "mimeType") == Some("image/jpeg")
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

/// Whether a result is enough for its action: every action but `tabs` says
/// which frame and document it saw, and `frames` lists them.
pub fn is_frame_aware(action: &str, result: &Js) -> bool {
    let named = |key| text(result, key).is_some();
    action == "tabs"
        || named("frame")
            && named("document")
            && (action != "frames" || result.get("frames").is_some())
}
