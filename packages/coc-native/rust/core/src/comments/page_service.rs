//! The operations of the page comment store, by name with JSON arguments, for
//! whichever process owns the store: the Node server through the addon, or
//! `coc-server` over its internal channel. Each runs to its end on the calling
//! thread, so a change is one step for its owner.
//!
//! Arguments: `ws` and `chat` (the process id) name the target, plus the
//! fields each arm of [`call`] reads. A client error is an answer,
//! `{ error, status }`; `Err` is a store failure or a malformed call.

use super::ops::Mutation;
use super::page::MAX_PAGE_COMMENT_LENGTH;
use super::page_store::{attachment_json, PageCommentStore, PreparedSend};
use super::{s, JsJson};
use crate::llm_tools::{run_ready, Host, HostFuture, ToolError};
use crate::ralph::json::Js;
use crate::storage_snapshot::json::ObjectBuilder;

/// The operations [`call`] answers.
pub const OPS: [&str; 8] =
    ["list", "image", "create", "mutate", "agentReply", "prepareSend", "markSent", "deleteChat"];

fn error(status: u16, message: &str) -> JsJson {
    ObjectBuilder::new()
        .set("error", Some(s(message)))
        .set("status", Some(JsJson::Num(f64::from(status))))
        .build()
}

fn text(args: &JsJson, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(JsJson::as_units)
        .map(String::from_utf16_lossy)
        .ok_or_else(|| format!("page comments: {key} must be a string"))
}

/// Run `op` on the store under `data_dir`.
pub fn call(data_dir: &str, op: &str, args: &JsJson) -> Result<JsJson, String> {
    let store = PageCommentStore::new(data_dir);
    let ws = text(args, "ws")?;
    // A create without a chat is refused in its own words.
    if op == "create" {
        let chat = args.get("chat").map(|_| text(args, "chat")).transpose()?;
        let body = args.get("body").unwrap_or(&JsJson::Null);
        let created =
            store.create(&ws, chat.as_deref(), body, &text(args, "id")?, &text(args, "now")?)?;
        return Ok(match created {
            Ok(comment) => ObjectBuilder::new()
                .set("comment", Some(comment))
                .set("key", chat.map(|k| s(&k)))
                .build(),
            Err(r) => error(r.status, r.message),
        });
    }
    let chat = text(args, "chat")?;
    match op {
        "list" => store.read(&ws, &chat).map(JsJson::Arr),
        "image" => {
            let comment = args.get("comment").unwrap_or(&JsJson::Null);
            Ok(store.read_image(&ws, &chat, comment).map_or(JsJson::Null, |url| s(&url)))
        }
        "mutate" => {
            let mutation = Mutation::from_json(args.get("mutation").unwrap_or(&JsJson::Null))?;
            let done = store.mutate(
                &ws,
                &chat,
                &text(args, "commentId")?,
                &mutation,
                &text(args, "now")?,
            )?;
            Ok(match done {
                Ok(done) => ObjectBuilder::new()
                    .set("comment", done.comment)
                    .set("reply", done.reply)
                    .build(),
                Err(e) => error(e.status, e.message),
            })
        }
        "agentReply" => agent_reply(&store, &ws, &chat, args),
        "prepareSend" => {
            let ids = match args.get("commentIds") {
                None => None,
                Some(JsJson::Arr(ids)) => Some(ids.as_slice()),
                Some(_) => return Ok(error(400, "commentIds must be a list")),
            };
            Ok(match store.prepare_send(&ws, &chat, ids)? {
                Ok(prepared) => prepared_json(prepared),
                Err(r) => error(r.status, r.message),
            })
        }
        "markSent" => {
            let sent: Vec<(String, JsJson)> = args
                .get("sent")
                .and_then(JsJson::as_array)
                .ok_or("page comments: sent must be a list")?
                .iter()
                .map(|c| Ok((text(c, "id")?, c.get("updatedAt").cloned().unwrap_or(JsJson::Null))))
                .collect::<Result<_, String>>()?;
            store.mark_sent(&ws, &chat, &sent, &text(args, "now")?).map(|()| JsJson::Null)
        }
        "deleteChat" => store.delete_chat(&ws, &chat).map(|()| JsJson::Null),
        _ => Err(format!("page comments: unknown operation {op}")),
    }
}

fn prepared_json(prepared: PreparedSend) -> JsJson {
    let count = prepared.sent.len();
    let attachments = prepared.attachments.iter().map(|(n, url)| attachment_json(n, url));
    let sent = prepared.sent.into_iter().map(|(id, updated)| {
        ObjectBuilder::new().set("id", Some(s(&id))).set("updatedAt", Some(updated)).build()
    });
    ObjectBuilder::new()
        .set("content", Some(s(&prepared.content)))
        .set("attachments", Some(JsJson::Arr(attachments.collect())))
        .set("sent", Some(JsJson::Arr(sent.collect())))
        .set("count", Some(JsJson::Num(count as f64)))
        .build()
}

/// The `reply_page_comment` tool on this store: `args` are the model's,
/// `nowMs` the time of the call. Answers the tool's result.
fn agent_reply(
    store: &PageCommentStore,
    ws: &str,
    chat: &str,
    args: &JsJson,
) -> Result<JsJson, String> {
    struct StoreHost<'a> {
        store: &'a PageCommentStore,
        ws: &'a str,
        chat: &'a str,
        current: &'a [JsJson],
    }
    impl Host for StoreHost<'_> {
        fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
            let result = match (op, args.first()) {
                ("pageComments.list", _) => to_js(&JsJson::Arr(self.current.to_vec())),
                ("pageComments.save", Some(next)) => from_js(next).and_then(|next| {
                    let next = next.as_array().unwrap_or(&[]);
                    self.store.write(self.ws, self.chat, self.current, next)?;
                    Ok(Js::Undef)
                }),
                _ => Err(format!("reply_page_comment: unknown operation {op}")),
            };
            Box::pin(std::future::ready(result.map_err(ToolError::new)))
        }
    }
    let now = args.get("nowMs").cloned().unwrap_or(JsJson::Null);
    let context = Js::obj(vec![
        ("nowMs", to_js(&now)?),
        ("maxLength", Js::Num(MAX_PAGE_COMMENT_LENGTH as f64)),
    ]);
    let tool_args = to_js(args.get("args").unwrap_or(&JsJson::Null))?;
    store.locked(|| {
        let current = store.read(ws, chat)?;
        let host = StoreHost { store, ws, chat, current: &current };
        let result = run_ready("reply_page_comment", &tool_args, &context, &host)
            .ok_or("reply_page_comment had to wait")?;
        from_js(&result.map_err(|e| e.message)?)
    })
}

fn to_js(value: &JsJson) -> Result<Js, String> {
    Js::parse(&value.stringify()).ok_or_else(|| "page comments: invalid JSON".to_owned())
}

fn from_js(value: &Js) -> Result<JsJson, String> {
    JsJson::parse(&value.to_json()).map_err(|_| "page comments: invalid JSON".to_owned())
}
