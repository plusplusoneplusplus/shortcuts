//! Replays `fixtures/comments/golden.json` (what coc's TypeScript comment code
//! answered before the port) against `comments`, plus page store scenarios
//! on a temp dir.

use coc_native_core::comment_resolution::ResolveCommentItem;
use coc_native_core::comments::items::{
    diff_comment_item, note_comment_item, resolution_task_input, task_comment_item, PathFlavour,
};
use coc_native_core::comments::ops::{mutate, Mutation};
use coc_native_core::comments::page::{
    format_message, is_valid_process_id, parse_image, parse_selection, parse_update,
};
use coc_native_core::comments::page_service;
use coc_native_core::comments::page_store::PageCommentStore;
use coc_native_core::comments::JsJson;
use coc_native_core::storage_snapshot::json::{utf16, ObjectBuilder};

fn golden() -> JsJson {
    JsJson::parse(include_str!("fixtures/comments/golden.json")).unwrap()
}

fn cases<'a>(g: &'a JsJson, key: &str) -> &'a [JsJson] {
    g.get(key).and_then(JsJson::as_array).unwrap()
}

fn text(v: &JsJson) -> String {
    v.as_units().map(String::from_utf16_lossy).unwrap()
}

fn input(case: &JsJson) -> Option<&JsJson> {
    match case.get("input") {
        Some(JsJson::Str(u)) if String::from_utf16_lossy(u) == "__undefined__" => None,
        other => other,
    }
}

fn out_or_null(v: Option<JsJson>) -> String {
    v.unwrap_or(JsJson::Null).stringify()
}

#[test]
fn selection_matches_typescript() {
    let g = golden();
    for case in cases(&g, "selection") {
        assert_eq!(
            out_or_null(parse_selection(input(case))),
            case.get("output").unwrap().stringify(),
            "{}",
            case.stringify()
        );
    }
}

#[test]
fn image_matches_typescript() {
    use base64::Engine;
    let g = golden();
    for case in cases(&g, "image") {
        let got = parse_image(input(case))
            .map(|png| base64::engine::general_purpose::STANDARD.encode(png));
        let want = case.get("output").and_then(JsJson::as_units).map(String::from_utf16_lossy);
        assert_eq!(got, want, "{}", case.stringify());
    }
}

#[test]
fn update_process_id_and_message_match_typescript() {
    let g = golden();
    for case in cases(&g, "update") {
        let got = match parse_update(input(case).unwrap()) {
            Ok(v) => v,
            Err(e) => ObjectBuilder::new().set("error", Some(JsJson::string(e))).build(),
        };
        assert_eq!(got.stringify(), case.get("output").unwrap().stringify());
    }
    for case in cases(&g, "processId") {
        assert_eq!(
            JsJson::Bool(is_valid_process_id(&text(input(case).unwrap()))),
            *case.get("output").unwrap()
        );
    }
    for case in cases(&g, "message") {
        assert_eq!(
            format_message(input(case).unwrap().as_array().unwrap()),
            text(case.get("output").unwrap())
        );
    }
}

#[test]
fn create_matches_typescript() {
    let g = golden();
    let now = text(g.get("now").unwrap());
    let dir = tempfile::tempdir().unwrap();
    let store = PageCommentStore::new(dir.path().to_str().unwrap());
    for (i, case) in cases(&g, "create").iter().enumerate() {
        let key = format!("chat_{i}");
        let no_key = case.get("noKey").is_some();
        let got = store
            .create(
                "ws",
                if no_key { None } else { Some(&key) },
                case.get("body").unwrap(),
                "uuid-1",
                &now,
            )
            .unwrap();
        let want = case.get("output").unwrap();
        match got {
            Ok(comment) => {
                assert_eq!(comment.stringify(), want.get("comment").unwrap().stringify());
                assert_eq!(store.read("ws", &key).unwrap(), vec![comment]);
            }
            Err(refusal) => {
                assert_eq!(
                    refusal.message,
                    text(want.get("error").unwrap()),
                    "{}",
                    case.stringify()
                );
                let status = want.get("status").map_or(400.0, |s| match s {
                    JsJson::Num(n) => *n,
                    _ => panic!(),
                });
                assert_eq!(f64::from(refusal.status), status);
            }
        }
    }
}

fn reopen(comment: JsJson, reply: &JsJson) -> JsJson {
    // The page kind's `onReply`, as the golden's in-memory kind had it.
    let status = comment.get("status").and_then(JsJson::as_units).map(String::from_utf16_lossy);
    let is_ai = reply.get("isAI").is_some_and(JsJson::truthy);
    if !is_ai && matches!(status.as_deref(), Some("fixed" | "sent")) {
        let mut out = comment;
        out.assign(&utf16("status"), JsJson::string("open"));
        out
    } else {
        comment
    }
}

#[test]
fn ops_match_typescript() {
    let g = golden();
    let now = text(g.get("now").unwrap());
    for case in cases(&g, "ops") {
        let op = text(case.get("op").unwrap());
        let id = text(case.get("commentId").unwrap());
        let args = case.get("args").unwrap().as_array().unwrap();
        let before = case.get("before").unwrap().as_array().unwrap();
        let on_reply = case.get("onReply") == Some(&JsJson::Bool(true));
        let mutation = match op.as_str() {
            "update" => Mutation::Update { updates: args[0].clone() },
            "delete" => Mutation::Delete,
            "addReply" => Mutation::AddReply { reply_id: "uuid-1".into(), body: args[0].clone() },
            "updateReply" => {
                Mutation::UpdateReply { reply_id: text(&args[0]), text: args.get(1).cloned() }
            }
            "deleteReply" => Mutation::DeleteReply { reply_id: text(&args[0]) },
            "askAI" => Mutation::AiReply { reply_id: "uuid-1".into(), text: "AI says hi".into() },
            other => panic!("{other}"),
        };
        let label = case.stringify();
        match mutate(before, &id, &mutation, &now) {
            Err(e) => {
                let want = case.get("error").unwrap();
                assert_eq!(e.message, text(want.get("message").unwrap()), "{label}");
                assert_eq!(
                    *want.get("status").unwrap(),
                    JsJson::Num(f64::from(e.status)),
                    "{label}"
                );
                assert_eq!(case.get("after").unwrap().as_array().unwrap(), before);
            }
            Ok(mut m) => {
                assert_eq!(*case.get("error").unwrap(), JsJson::Null, "{label}");
                if let (true, Mutation::AddReply { .. }, Some(i)) = (on_reply, &mutation, m.index) {
                    let comment = reopen(m.comment.take().unwrap(), m.reply.as_ref().unwrap());
                    m.comments[i] = comment.clone();
                    m.comment = Some(comment);
                }
                assert_eq!(
                    JsJson::Arr(m.comments.clone()).stringify(),
                    case.get("after").unwrap().stringify(),
                    "{label}"
                );
                let returned = case.get("returned").unwrap();
                match op.as_str() {
                    "update" => assert_eq!(m.comment.unwrap().stringify(), returned.stringify()),
                    "delete" | "deleteReply" => assert_eq!(*returned, JsJson::Null),
                    _ => {
                        assert_eq!(
                            m.reply.unwrap().stringify(),
                            returned.get("reply").unwrap().stringify(),
                            "{label}"
                        );
                        assert_eq!(
                            m.comment.unwrap().stringify(),
                            returned.get("comment").unwrap().stringify(),
                            "{label}"
                        );
                    }
                }
            }
        }
    }
}

fn item_json(item: &ResolveCommentItem) -> serde_json::Value {
    let mut v = serde_json::json!({ "id": item.id, "comment": item.comment });
    let o = v.as_object_mut().unwrap();
    for (k, x) in [
        ("location", &item.location),
        ("selectedText", &item.selected_text),
        ("contextBefore", &item.context_before),
        ("contextAfter", &item.context_after),
        ("author", &item.author),
        ("category", &item.category),
        ("previousAiResponse", &item.previous_ai_response),
    ] {
        if let Some(x) = x {
            o.insert(k.into(), x.clone().into());
        }
    }
    if let Some(tags) = &item.tags {
        o.insert("tags".into(), tags.clone().into());
    }
    let replies: Vec<serde_json::Value> = item
        .replies
        .iter()
        .map(|r| {
            let mut m = serde_json::Map::new();
            if let Some(a) = &r.author {
                m.insert("author".into(), a.clone().into());
            }
            if let Some(t) = &r.text {
                m.insert("text".into(), t.clone().into());
            }
            m.into()
        })
        .collect();
    o.insert("replies".into(), replies.into());
    let order: serde_json::Value = if item.order.is_nan() {
        "__NaN__".into()
    } else if item.order.fract() == 0.0 && item.order.abs() < 1e15 {
        (item.order as i64).into()
    } else {
        item.order.into()
    };
    o.insert("order".into(), order);
    v
}

#[test]
fn resolve_items_match_typescript() {
    let g: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/comments/golden.json")).unwrap();
    let gj = golden();
    for (kind, adapt) in [
        ("task", task_comment_item as fn(&JsJson) -> ResolveCommentItem),
        ("diff", diff_comment_item),
        ("note", note_comment_item),
    ] {
        let raw = gj.get("items").unwrap().get(kind).unwrap().as_array().unwrap();
        for (i, case) in raw.iter().enumerate() {
            let got = item_json(&adapt(case.get("input").unwrap()));
            assert_eq!(got, g["items"][kind][i]["output"], "{kind} {i}");
        }
    }
}

#[test]
fn task_input_matches_typescript_in_both_flavours() {
    let g = golden();
    for case in cases(&g, "taskInput") {
        let flavour = if text(case.get("flavour").unwrap()) == "win32" {
            PathFlavour::Win32
        } else {
            PathFlavour::Posix
        };
        let got = resolution_task_input(case.get("run").unwrap(), flavour, "/cwd");
        assert_eq!(got.stringify(), case.get("output").unwrap().stringify());
    }
}

fn comment(id: &str, has_image: bool) -> JsJson {
    ObjectBuilder::new()
        .set("id", Some(JsJson::string(id)))
        .set("number", Some(JsJson::Num(1.0)))
        .set("status", Some(JsJson::string("open")))
        .set("hasImage", Some(JsJson::Bool(has_image)))
        .set("updatedAt", Some(JsJson::string("u0")))
        .build()
}

#[test]
fn store_keeps_screenshots_with_their_comments() {
    let dir = tempfile::tempdir().unwrap();
    let store = PageCommentStore::new(dir.path().to_str().unwrap());
    assert_eq!(store.read("ws", "chat").unwrap(), Vec::<JsJson>::new());
    let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1];
    store.write_image("ws", "chat", "a", &png).unwrap();
    let both = vec![comment("a", true), comment("b", false)];
    store.write("ws", "chat", &[], &both).unwrap();
    let file = dir.path().join("repos/ws/page-comments/chat.json");
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        JsJson::Arr(both.clone()).stringify_pretty()
    );
    assert_eq!(
        store.read_image("ws", "chat", &both[0]).unwrap(),
        "data:image/png;base64,iVBORw0KGgoB"
    );
    assert_eq!(store.read_image("ws", "chat", &both[1]), None);

    // A send marks open comments sent unless they moved since.
    let prepared = store.prepare_send("ws", "chat", None).unwrap().unwrap();
    assert_eq!(prepared.attachments.len(), 1);
    assert_eq!(prepared.attachments[0].0, "page-comment-1.png");
    assert!(prepared.content.starts_with("2 comments on the web page"));
    let mut edited = both.clone();
    edited[1].assign(&utf16("updatedAt"), JsJson::string("u1"));
    store.write("ws", "chat", &both, &edited).unwrap();
    store.mark_sent("ws", "chat", &prepared.sent, "now").unwrap();
    let after = store.read("ws", "chat").unwrap();
    assert_eq!(after[0].get("status"), Some(&JsJson::string("sent")));
    assert_eq!(after[1].get("status"), Some(&JsJson::string("open")));
    let refused =
        store.prepare_send("ws", "chat", Some(&[JsJson::string("a")])).unwrap().unwrap_err();
    assert_eq!((refused.status, refused.message), (409, "No open comments to send"));

    store.write("ws", "chat", &after, &after[1..]).unwrap();
    assert!(!dir.path().join("repos/ws/page-comments/chat/a.png").exists());
    store.delete_chat("ws", "../x").unwrap();
    store.delete_chat("ws", "chat").unwrap();
    assert!(!file.exists());
    assert!(!dir.path().join("repos/ws/page-comments/chat").exists());
    // No temp file is left behind.
    assert_eq!(std::fs::read_dir(dir.path().join("repos/ws/page-comments")).unwrap().count(), 0);
}

#[test]
fn store_refuses_a_full_chat() {
    let dir = tempfile::tempdir().unwrap();
    let store = PageCommentStore::new(dir.path().to_str().unwrap());
    let full: Vec<JsJson> = (0..500).map(|i| comment(&format!("c{i}"), false)).collect();
    store.write("ws", "chat", &[], &full).unwrap();
    let body = JsJson::parse(r#"{"comment":"x","selection":{"kind":"area","rect":{"x":0,"y":0,"width":1,"height":1},"page":{"url":"http://x","viewport":{"width":1,"height":1,"devicePixelRatio":1}}}}"#).unwrap();
    let refused = store.create("ws", Some("chat"), &body, "id", "now").unwrap().unwrap_err();
    assert_eq!(refused.status, 409);
}

fn page_call(dir: &tempfile::TempDir, op: &str, args: &str) -> JsJson {
    page_service::call(dir.path().to_str().unwrap(), op, &JsJson::parse(args).unwrap()).unwrap()
}

#[test]
fn concurrent_edits_of_one_chat_all_land() {
    let dir = tempfile::tempdir().unwrap();
    let store = PageCommentStore::new(dir.path().to_str().unwrap());
    store.write("ws", "chat", &[], &[comment("a", false)]).unwrap();
    std::thread::scope(|scope| {
        for i in 0..16 {
            let dir = &dir;
            scope.spawn(move || {
                let args = match i % 2 {
                    0 => format!(
                        r#"{{"ws":"ws","chat":"chat","commentId":"a","now":"n","mutation":{{"op":"addReply","replyId":"r{i}","body":{{"text":"t"}}}}}}"#
                    ),
                    _ => r#"{"ws":"ws","chat":"chat","nowMs":0,"args":{"commentId":"a","text":"t"}}"#
                        .to_owned(),
                };
                page_call(dir, if i % 2 == 0 { "mutate" } else { "agentReply" }, &args);
            });
        }
    });
    let replies = store.read("ws", "chat").unwrap()[0].get("replies").cloned().unwrap();
    assert_eq!(replies.as_array().unwrap().len(), 16);
}

#[test]
fn page_operations_refuse_malformed_calls() {
    let dir = tempfile::tempdir().unwrap();
    let call = |op: &str, args: &str| {
        page_service::call(dir.path().to_str().unwrap(), op, &JsJson::parse(args).unwrap())
    };
    assert_eq!(call("list", r#"{"ws":"w"}"#).unwrap_err(), "page comments: chat must be a string");
    assert_eq!(
        call("nope", r#"{"ws":"w","chat":"c"}"#).unwrap_err(),
        "page comments: unknown operation nope"
    );
    let refused = page_call(&dir, "create", r#"{"ws":"w","id":"i","now":"n","body":{}}"#);
    assert_eq!(
        refused.stringify(),
        r#"{"error":"Missing required query parameter: key","status":400}"#
    );
}
