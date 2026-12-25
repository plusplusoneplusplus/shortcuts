//! What `CommentService` asks to have done with comments when no Node server
//! runs: asking an AI about one, starting the chat of "Resolve with AI", and sending the comments on a
//! web page to their chat. Coc's `server/comments/front-registration.ts`.

use bytes::Bytes;
use coc_api::v1::SendMessageRequest;
use coc_native_core::comments::items::{resolution_task_input, PathFlavour};
use coc_native_core::comments::JsJson;
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::json::utf16;
use serde_json::{json, Value};

use crate::json::{encode, json_struct};

use crate::rpc::Upstream;
use crate::services::chat_service::SEND_MESSAGE;
use crate::services::chat_side_notes::ask_copilot;
use crate::services::{Answer, Codec, Registry};
use crate::transforms::Transforms;

/// `comments-ask-ai` `{prompt}`: `{response}`, or `{error, status}`. `node` is
/// where this process answers for the Node server.
pub async fn ask_ai(transforms: &Transforms, node: &Upstream, prompt: &str) -> Value {
    match ask_copilot(transforms, node, prompt, None, None).await {
        Ok(response) => json!({ "response": response }),
        Err(error) if error.is_empty() => json!({ "error": "AI request failed", "status": 502 }),
        Err(error) => json!({ "error": error, "status": 502 }),
    }
}

/// The queue task of `comments-resolve-chat` `{workspaceId, rootPath, run}`, as
/// `queue-add` takes it. Without a workspace folder it runs in this process's.
pub fn resolve_task(body: &Value) -> Option<Value> {
    let mut run = JsJson::parse(body["run"].as_str()?).ok()?;
    let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let root = body["rootPath"].as_str().filter(|root| !root.is_empty()).unwrap_or(&cwd);
    run.assign(&utf16("workspaceId"), JsJson::string(body["workspaceId"].as_str()?));
    run.assign(&utf16("rootPath"), JsJson::string(root));
    let flavour = if cfg!(windows) { PathFlavour::Win32 } else { PathFlavour::Posix };
    Some(json!({ "task": resolution_task_input(&run, flavour, &cwd).stringify() }))
}

/// `comments-resolve-chat`'s answer for that of `queue-add`.
pub fn resolve_started(added: Result<Value, String>) -> Value {
    match added.as_ref().map(|added| added["id"].as_str()) {
        Ok(Some(id)) => json!({ "taskId": id }),
        _ => {
            let error = "Queue unavailable: unable to enqueue resolve task";
            json!({ "error": error, "status": 503 })
        }
    }
}

/// `page-comments-send` `{workspaceId, processId, message}`: `{}`, or
/// `{error, status}` when the chat refuses them.
pub async fn send_page(served: Option<&Registry>, body: &Value) -> Result<Value, String> {
    let named = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
    let message = &body["message"];
    let mut options = Vec::new();
    if let Some(attachments) = message["attachments"].as_array().filter(|all| !all.is_empty()) {
        let images = attachments.iter().map(|one| Js::from_value(&one["dataUrl"]));
        options.push(("images", Js::Arr(images.collect())));
        options.push(("attachments", Js::from_value(&message["attachments"])));
    }
    let ask = SendMessageRequest {
        chat_id: named("processId"),
        workspace_id: named("workspaceId"),
        text: message["content"].as_str().unwrap_or_default().to_owned(),
        options: Some(json_struct(&Js::obj(options))),
        delivery_only: true,
        ..Default::default()
    };
    let send = served.and_then(|served| served.handler(SEND_MESSAGE));
    let send = send.ok_or("this process sends no messages")?;
    match send(Codec::Json, Bytes::from(encode(&ask))).await {
        Answer::Message(_) => Ok(json!({})),
        Answer::Error(error) => {
            let status = error.headers().find(|(name, _)| *name == "coc-http-status");
            let status = status.and_then(|(_, status)| status.parse::<u16>().ok());
            let status = status.unwrap_or(error.code.status().as_u16());
            Ok(json!({ "error": error.message, "status": status }))
        }
        Answer::Decline => {
            Err(format!("this CoC server runs without Node, which {SEND_MESSAGE} still needs"))
        }
    }
}
