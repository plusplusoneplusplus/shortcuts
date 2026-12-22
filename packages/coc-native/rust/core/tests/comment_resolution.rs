//! Replays `fixtures/comment_resolution/golden.json` (what coc's TypeScript
//! resolve-prompt renderers answered) against `comment_resolution`.

use coc_native_core::comment_resolution::{
    build_diff_resolve_prompt, build_document_resolve_prompt, ResolveCommentItem, ResolveFile,
    ResolveReply,
};
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/comment_resolution/golden.json")).unwrap()
}

fn s(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn order(v: &Value) -> f64 {
    match v.as_str() {
        Some("Infinity") => f64::INFINITY,
        Some("-Infinity") => f64::NEG_INFINITY,
        _ => v.as_f64().unwrap(),
    }
}

fn item(v: &Value) -> ResolveCommentItem {
    ResolveCommentItem {
        id: s(&v["id"]).unwrap(),
        location: s(&v["location"]),
        selected_text: s(&v["selectedText"]),
        context_before: s(&v["contextBefore"]),
        context_after: s(&v["contextAfter"]),
        comment: s(&v["comment"]).unwrap(),
        author: s(&v["author"]),
        category: s(&v["category"]),
        tags: v["tags"].as_array().map(|t| t.iter().filter_map(s).collect()),
        previous_ai_response: s(&v["previousAiResponse"]),
        replies: v["replies"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| ResolveReply { author: s(&r["author"]), text: s(&r["text"]) })
            .collect(),
        order: order(&v["order"]),
    }
}

fn items(v: &Value) -> Vec<ResolveCommentItem> {
    v.as_array().unwrap().iter().map(item).collect()
}

#[test]
fn document_prompts() {
    let g = golden();
    for c in g["document"].as_array().unwrap() {
        let i = &c["input"];
        let prompt = build_document_resolve_prompt(
            i["displayPath"].as_str().unwrap(),
            i["absolutePath"].as_str(),
            i["documentContent"].as_str(),
            &items(&i["items"]),
            i["userContext"].as_str(),
        );
        assert_eq!(prompt, c["prompt"].as_str().unwrap(), "input {i}");
    }
}

#[test]
fn diff_prompts() {
    let g = golden();
    for c in g["diff"].as_array().unwrap() {
        let i = &c["input"];
        let files: Vec<ResolveFile> = i["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| ResolveFile {
                file_path: s(&f["filePath"]).unwrap(),
                items: items(&f["items"]),
            })
            .collect();
        let prompt = build_diff_resolve_prompt(
            &files,
            i["oldRef"].as_str().unwrap(),
            i["newRef"].as_str().unwrap(),
            i["userContext"].as_str(),
        );
        assert_eq!(prompt, c["prompt"].as_str().unwrap(), "input {i}");
    }
}
