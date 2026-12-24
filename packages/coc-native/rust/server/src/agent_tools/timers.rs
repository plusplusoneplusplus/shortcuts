//! What `cron`, `scheduleWakeup` and `create_pull_request` do to the chat's
//! timers and pull request watches, when this process owns those.

use coc_native_core::ralph::json::Js;
use coc_native_core::store::cron::{CronRecord, WakeupRecord};
use serde_json::{json, Value};

use super::{text, BoundHost, ToolError, ToolResult};
use crate::chat_timers::{ChatTimers, CronChange};
use crate::pr_watches::{workspace_of_chat, NotCreated, PrWatches};

/// The timers that this process owns; Node has the others.
#[derive(Clone, Default)]
pub struct Timers {
    pub chats: Option<ChatTimers>,
    pub pull_requests: Option<PrWatches>,
}

fn new_cron(cron: &Js) -> CronRecord {
    CronRecord {
        id: cron.prop("id").js_string(),
        process_id: cron.prop("processId").js_string(),
        description: cron.prop("description").js_string(),
        interval_ms: cron.prop("intervalMs").to_number(),
        status: cron.prop("status").js_string(),
        created_at: cron.prop("createdAt").js_string(),
        last_tick_at: None,
        next_tick_at: text(cron, "nextTickAt"),
        tick_count: 0.0,
        consecutive_failures: 0.0,
        expires_at: cron.prop("expiresAt").js_string(),
        paused_reason: None,
        prompt: cron.prop("prompt").js_string(),
        model: text(cron, "model"),
        workspace_id: text(cron, "workspaceId"),
    }
}

/// The fields of a stored cron that the tool reads.
fn cron_json(cron: CronRecord) -> Js {
    let optional = |text: Option<String>| text.map_or(Js::Null, Js::Str);
    Js::obj(vec![
        ("id", Js::Str(cron.id)),
        ("processId", Js::Str(cron.process_id)),
        ("description", Js::Str(cron.description)),
        ("status", Js::Str(cron.status)),
        ("intervalMs", Js::Num(cron.interval_ms)),
        ("tickCount", Js::Num(cron.tick_count)),
        ("lastTickAt", optional(cron.last_tick_at)),
        ("nextTickAt", optional(cron.next_tick_at)),
        ("expiresAt", Js::Str(cron.expires_at)),
        ("pausedReason", optional(cron.paused_reason)),
    ])
}

/// The watch that was made; `None` for a chat that only Node knows.
fn created(made: Result<Js, NotCreated>) -> Option<ToolResult> {
    match made {
        Ok(watch) => Some(Ok(watch)),
        Err(NotCreated::UnknownChat) => None,
        Err(NotCreated::Invalid(why) | NotCreated::Conflict(why) | NotCreated::Failed(why)) => {
            Some(Err(ToolError::new(why)))
        }
    }
}

impl BoundHost<'_> {
    /// `None`: Node answers it.
    pub(super) async fn timer_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let timers = &self.host.tools.0.timers;
        match op.split_once('.')? {
            ("cron" | "wakeup", _) => self.chat_timer(timers.chats.as_ref()?, op, args).await,
            ("triggers", _) => {
                let watches = timers.pull_requests.as_ref().filter(|watches| watches.on())?;
                self.watch(watches, op, args).await
            }
            _ => None,
        }
    }

    async fn chat_timer(&self, timers: &ChatTimers, op: &str, args: &[Js]) -> Option<ToolResult> {
        let first = args.first().unwrap_or(&Js::Undef);
        let done = |done: Result<(), String>| done.map(|()| Js::Undef).map_err(ToolError::new);
        Some(match op {
            "cron.workspaceId" => {
                let chat = self.chat.clone();
                let find = self.host.tools.database(move |db| workspace_of_chat(db, &chat));
                match find.await {
                    Ok(workspace) => Ok(Js::Str(workspace?)),
                    Err(error) => Err(error),
                }
            }
            "cron.insert" => done(timers.add_cron(new_cron(first)).await),
            // Adding and cancelling a cron set its clock and tell the pages.
            "cron.arm" | "cron.disarm" | "cron.changed" => Ok(Js::Undef),
            "cron.get" => match timers.cron(first.js_string()).await {
                Ok(cron) => Ok(cron.map_or(Js::Undef, cron_json)),
                Err(error) => Err(ToolError::new(error)),
            },
            "cron.ofChat" => match timers.crons_of(self.chat.clone()).await {
                Ok(crons) => Ok(Js::Arr(crons.into_iter().map(cron_json).collect())),
                Err(error) => Err(ToolError::new(error)),
            },
            // The tool changes a cron only to cancel it.
            "cron.update" => {
                let id = first.prop("id").js_string();
                done(timers.change_cron(id, CronChange::Cancel).await.map(|_| ()))
            }
            "wakeup.enqueue" => {
                let wakeup = WakeupRecord {
                    id: first.prop("wakeupId").js_string(),
                    process_id: first.prop("processId").js_string(),
                    prompt: first.prop("prompt").js_string(),
                    model: text(first, "model"),
                    status: "pending".to_owned(),
                    created_at: String::new(),
                    fires_at: String::new(),
                    fired_at: None,
                    failure_reason: None,
                    workspace_id: text(first, "workspaceId"),
                };
                done(timers.add_wakeup(wakeup, first.prop("delayMs").to_number()).await)
            }
            _ => return None,
        })
    }

    async fn watch(&self, watches: &PrWatches, op: &str, args: &[Js]) -> Option<ToolResult> {
        let workspace = self.context.prop("workspaceId").js_string();
        match op {
            "triggers.available" => Some(Ok(Js::Bool(true))),
            "triggers.create" => {
                let event = args.first().and_then(Js::stringify).unwrap_or_default();
                match serde_json::from_str::<Value>(&event) {
                    Ok(event) => {
                        let request = json!({ "processId": self.chat, "event": event });
                        created(watches.create(workspace, request, true).await)
                    }
                    Err(error) => Some(Err(ToolError::new(error.to_string()))),
                }
            }
            "triggers.autoArm" => {
                let [origin, pr] = args else { return None };
                match self.host.node("triggers.autoArmOn", vec![]).await {
                    Ok(on) if on.truthy() => {}
                    Ok(_) => return Some(Ok(Js::Undef)),
                    Err(error) => return Some(Err(error)),
                }
                let (origin, pr) = (origin.js_string(), pr.js_string());
                let made = watches.create_once(workspace, self.chat.clone(), origin, pr).await;
                match created(made.map(|watch| watch.unwrap_or(Js::Undef)))? {
                    // The pull request is open: not watching it never fails the call.
                    Err(error) => {
                        eprintln!(
                            "[coc-server] a new pull request is not watched: {}",
                            error.message
                        );
                        Some(Ok(Js::Undef))
                    }
                    watched => Some(watched),
                }
            }
            _ => None,
        }
    }
}
