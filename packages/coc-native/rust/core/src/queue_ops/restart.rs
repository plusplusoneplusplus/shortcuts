//! The tasks `CreateChat` makes from other chats: a failed one started again
//! ([`restart`]) and a summary of several ([`summary`]).
//!
//! Same rules as `retry` and `summarize` in coc's `routes/queue-enqueue.ts`,
//! which Node still answers when its queue is its own: change both.

use super::create::{apply_tier, auto_requested, provider, Settings, PROVIDERS};
use super::input::OpError;
use crate::agent_rules::models::is_effort_tier;
use crate::copilot::request::is_model_unavailable_error;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

/// Most chats one summary covers.
const MAX_SUMMARIZED: usize = 20;
/// The user's instructions for a summary are cut here (in UTF-16 units).
const MAX_INSTRUCTIONS: usize = 2000;
/// A longer reply is cut in the logs a summary is made from.
const MAX_REPLY: usize = 3000;
/// Why a chat keeps its provider.
pub const NOT_WAITING: &str = "Only queued independent Ask/Autopilot chats can change provider";

fn error(status: u16, message: impl Into<String>) -> OpError {
    OpError { status, message: message.into() }
}

fn text(value: &Js) -> Option<&str> {
    match value {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

/// A chat's task and, when it got that far, its record.
#[derive(Clone, Debug)]
pub struct Source {
    pub task: Js,
    pub chat: Option<Js>,
}

impl Source {
    /// The chat this task goes on with: a failed follow-up starts that chat's
    /// first task again.
    pub fn follows(&self) -> Option<String> {
        let chat = self.task.prop("payload").prop("processId");
        let own = self.chat.as_ref().map_or(Js::Undef, |chat| chat.prop("id"));
        text(&chat).filter(|id| !id.is_empty() && chat != own).map(str::to_owned)
    }
}

#[derive(Debug, PartialEq)]
pub struct Restart {
    /// The request for the new task, for `create::parse_task`.
    pub spec: Js,
    /// The chat goes to another provider, which must be there.
    pub switches: bool,
}

/// The provider a restart asks for; empty for the chat's own.
pub fn asked_provider(name: &str) -> Result<Option<String>, OpError> {
    if name.is_empty() {
        return Ok(None);
    }
    match provider(&Js::str(name)) {
        Some(name) => Ok(Some(name.to_owned())),
        None => {
            Err(error(400, format!("Invalid provider: must be one of {}", PROVIDERS.join(", "))))
        }
    }
}

/// Start `source` again as a new chat. `failed` is what was asked
/// for: `source` itself, or a later turn of its chat. `asked` moves the chat to
/// another provider; only its first message goes along.
pub fn restart(source: &Source, failed: &Source, asked: Option<&str>) -> Result<Restart, OpError> {
    let task = &source.task;
    check_failed(&failed.task.prop("status"), source.chat.as_ref())?;
    let mut payload = Js::Obj(task.prop("payload").spread_entries());
    // The new chat is one of its own, and the files saved for the old one may be
    // gone; `images` and the prompt hold their content.
    for key in ["processId", "imageTempDir", "attachments", "fileAttachmentMeta"] {
        payload.remove(key);
    }
    if task.prop("type") == Js::str("chat") && !payload.prop("kind").truthy() {
        payload.set("kind", Js::str("chat"));
    }
    let mut config = Js::Obj(task.prop("config").spread_entries());

    let recorded =
        |chat: Option<&Js>| chat.map_or(Js::Undef, |c| c.prop("metadata").prop("provider"));
    let own = payload.prop("provider");
    let on_record = recorded(source.chat.as_ref());
    let own = provider(&own).or(provider(&on_record)).map(str::to_owned);
    let gone = model_is_gone(source, failed, own.as_deref());
    let current = if gone { Some("copilot") } else { own.as_deref() };
    let moved = asked.filter(|asked| Some(*asked) != current);
    if let Some(asked) = moved {
        if let Some(reason) = not_movable(&task.prop("type"), &payload) {
            return Err(error(409, reason));
        }
        // Model and effort are the old provider's, and so is what Auto chose.
        payload.set("provider", Js::str(asked));
        config.remove("model");
        drop_choice(&mut payload, &mut config);
        let mut context = payload.prop("context");
        if context.get("autoProviderRouting").is_some() {
            context.remove("autoProviderRouting");
            if context.js_entries().is_empty() {
                payload.remove("context");
            } else {
                payload.set("context", context);
            }
        }
    } else if gone {
        payload.set("provider", Js::str("copilot"));
        config.set("model", Js::str("auto"));
        drop_choice(&mut payload, &mut config);
    }
    if payload.prop("kind") == Js::str("chat") {
        let from = match &source.chat {
            Some(chat) => chat.prop("id"),
            None => Js::Str(format!("queue_{}", task.prop("id").js_string())),
        };
        payload.set("restartedFrom", from);
    }
    let mut spec = Js::obj(vec![
        ("type", task.prop("type")),
        ("priority", task.prop("priority")),
        ("payload", payload),
        ("config", config),
        ("displayName", task.prop("displayName")),
    ]);
    for key in ["repoId", "folderPath"] {
        spec.set(key, task.prop(key));
    }
    Ok(Restart { spec, switches: moved.is_some() })
}

/// A chat that waits or runs must not be doubled, and one that went well has
/// nothing to start again. The chat's record counts before a first turn that
/// went well: a later one may have failed.
fn check_failed(task: &Js, chat: Option<&Js>) -> Result<(), OpError> {
    let chat = chat.map(|chat| match chat.prop("status") {
        Js::Str(status) if status == "cancelling" => Js::str("cancelled"),
        status => status,
    });
    let statuses = [Some(task), chat.as_ref()];
    let any = |names: [&str; 2]| {
        statuses.iter().flatten().any(|status| text(status).is_some_and(|s| names.contains(&s)))
    };
    if any(["queued", "running"]) || !any(["failed", "cancelled"]) {
        let status = chat.as_ref().filter(|status| !status.is_nullish()).unwrap_or(task);
        let status = status.js_string();
        return Err(error(
            409,
            format!("Cannot retry task in status '{status}'; only failed or cancelled tasks can be retried"),
        ));
    }
    Ok(())
}

/// The chat failed because Copilot no longer has its model.
fn model_is_gone(source: &Source, failed: &Source, own: Option<&str>) -> bool {
    let ended_badly = |chat: &&Js| chat.prop("status") == Js::str("failed");
    let chat = failed.chat.as_ref().filter(ended_badly);
    let chat = chat.or(source.chat.as_ref().filter(ended_badly)).or(failed.chat.as_ref());
    let known = |value: Option<Js>| value.filter(|value| !value.is_nullish());
    let ran_on = known(chat.map(|chat| chat.prop("metadata").prop("provider")));
    let of =
        |key: &str| known(chat.map(|chat| chat.prop(key))).unwrap_or_else(|| failed.task.prop(key));
    ran_on.map_or(own == Some("copilot"), |provider| provider == Js::str("copilot"))
        && of("status") == Js::str("failed")
        && text(&of("error")).is_some_and(is_model_unavailable_error)
}

/// Forget the model and effort the task was made with.
fn drop_choice(payload: &mut Js, config: &mut Js) {
    for key in ["model", "reasoningEffort"] {
        payload.remove(key);
    }
    for key in ["reasoningEffort", "effortTier", "afterEffortTier", "customModelEffort"] {
        config.remove(key);
    }
}

/// Why a task can't start again on another provider. Only plain Ask and
/// Autopilot chats can: a run of several chats has state of the first one.
fn not_movable(kind: &Js, payload: &Js) -> Option<String> {
    if *kind != Js::str("chat") || payload.prop("kind") != Js::str("chat") {
        return Some("Only chat tasks can be restarted on another provider".into());
    }
    let mode = payload.prop("mode");
    let plain = matches!(mode, Js::Undef)
        || matches!(text(&mode), Some("ask" | "plan" | "sentinel" | "autopilot"));
    if !plain {
        let mode = mode.js_string();
        return Some(format!("Chats in '{mode}' mode can't be restarted on another provider"));
    }
    let context = payload.prop("context");
    let orchestrated = context.prop("ralph").truthy() || context.prop("taskGroup").truthy();
    orchestrated.then(|| "Orchestrated chats can't be restarted on another provider".into())
}

/// Whether a waiting task is the first message of a plain chat, which can go to
/// another provider.
pub fn stands_alone(task: &Js) -> bool {
    let payload = task.prop("payload");
    !payload.prop("processId").truthy()
        && !payload.prop("resumedFrom").truthy()
        && not_movable(&task.prop("type"), &payload).is_none()
}

/// The `payload` and `config` of the waiting `task` once it is for the provider
/// `to`, or for the one that `auto` routing picks. `settings` are those of `to`.
/// Same rules as coc's `routes/queue-provider.ts`.
pub fn move_waiting(task: &Js, to: &str, settings: &Settings) -> Result<Js, OpError> {
    let (mut payload, mut config) = (task.prop("payload"), task.prop("config"));
    if !stands_alone(task) {
        return Err(error(409, NOT_WAITING));
    }
    let mut context = Js::Obj(payload.prop("context").spread_entries());
    let current = match payload.prop("provider") {
        Js::Str(provider) => Some(provider),
        _ => auto_requested(&context).then(|| "auto".to_owned()),
    };
    if current.as_deref() != Some(to) {
        payload.remove("provider");
        context.remove("autoProviderRouting");
        for of in [&mut payload, &mut config] {
            of.remove("model");
            of.remove("reasoningEffort");
        }
        if to == "auto" {
            let requested = Js::obj(vec![("requested", Js::Bool(true))]);
            context.set("autoProviderRouting", requested);
        } else {
            payload.set("provider", Js::str(to));
        }
        payload.set("context", context);
        let tiers = [config.prop("afterEffortTier"), config.prop("effortTier")];
        if let Some(tier) = tiers.into_iter().find(|tier| !tier.is_nullish()) {
            if is_effort_tier(&tier) {
                config.set("effortTier", tier);
                apply_tier(&payload, &mut config, settings).map_err(|why| error(400, why))?;
            }
        }
    }
    Ok(Js::obj(vec![("payload", payload), ("config", config)]))
}

/// The chats a summary covers and the project it goes to, checked.
pub fn check_summary(chats: &[String], workspace: &str) -> Result<(), OpError> {
    if chats.len() > MAX_SUMMARIZED {
        return Err(error(400, format!("processIds cannot exceed {MAX_SUMMARIZED} items")));
    }
    if chats.iter().any(|id| js_trim(id).is_empty()) {
        return Err(error(400, "Each processId must be a non-empty string"));
    }
    if js_trim(workspace).is_empty() {
        return Err(error(400, "Missing required field: workspaceId"));
    }
    Ok(())
}

/// The request for a chat that summarizes `chats` (whole records), out of the
/// `asked` ones.
pub fn summary(
    chats: &[Js],
    asked: usize,
    workspace: &str,
    instructions: &str,
) -> Result<Js, OpError> {
    if chats.is_empty() {
        return Err(error(404, "None of the requested processes were found"));
    }
    let logs: Vec<String> = chats
        .iter()
        .zip(1..)
        .map(|(chat, at)| format!("═══ Conversation {at} ═══\n{}", log(chat)))
        .collect();
    let mut prompt = format!(
        "Summarize the following conversation logs. Each conversation is delimited by ═══ markers.\n\
         Produce a concise summary that highlights: key topics discussed, decisions made, \
         action items, and any unresolved questions.\n\n{}",
        logs.join("\n\n")
    );
    let instructions = utf16_prefix(js_trim(instructions), MAX_INSTRUCTIONS);
    let instructions = js_trim(&instructions);
    if !instructions.is_empty() {
        prompt.push_str("\n\nAdditional focus / question from the user:\n");
        prompt.push_str(instructions);
    }
    let payload = Js::obj(vec![
        ("kind", Js::str("chat")),
        ("mode", Js::str("ask")),
        ("prompt", Js::Str(prompt)),
        ("workspaceId", Js::str(js_trim(workspace))),
    ]);
    Ok(Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("payload", payload),
        ("displayName", Js::Str(format!("Summarize {asked} conversations"))),
    ]))
}

/// A chat as text, without its tool calls and its deleted messages.
fn log(chat: &Js) -> String {
    let (id, status) = (chat.prop("id").js_string(), chat.prop("status").js_string());
    let title = chat.prop("title");
    let mut log = match title.truthy() {
        true => format!("## Process {id} — {} [{status}]", title.js_string()),
        false => format!("## Process {id} [{status}]"),
    };
    let Js::Arr(turns) = chat.prop("conversationTurns") else { return log };
    for turn in turns.iter().filter(|turn| !turn.prop("deletedAt").truthy()) {
        let is_user = turn.prop("role") == Js::str("user");
        let mut content = turn.prop("content").js_string();
        if !is_user && utf16_len(&content) > MAX_REPLY {
            content = format!("{}… (truncated)", utf16_prefix(&content, MAX_REPLY));
        }
        let role = if is_user { "User" } else { "Assistant" };
        let at = turn.prop("turnIndex").js_string();
        log.push_str(&format!("\n[{role}] (turn {at}): {content}"));
    }
    log
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    fn source(task: &str, chat: Option<&str>) -> Source {
        Source { task: js(task), chat: chat.map(js) }
    }

    fn again(source: &Source, asked: Option<&str>) -> Result<Restart, OpError> {
        restart(source, source, asked)
    }

    const TASK: &str = r#"{"id":"1","type":"chat","status":"failed","payload":{"kind":"chat","mode":"ask","prompt":"Hi","provider":"claude","processId":"queue_1","imageTempDir":"/t","context":{"autoProviderRouting":{"requested":true}}},"config":{"model":"m","reasoningEffort":"high","timeoutMs":5}}"#;

    #[test]
    fn starts_a_failed_chat_again() {
        let restart = again(&source(TASK, None), Some("claude")).unwrap();
        assert!(!restart.switches);
        assert_eq!(
            restart.spec.stringify().unwrap(),
            r#"{"type":"chat","payload":{"kind":"chat","mode":"ask","prompt":"Hi","provider":"claude","context":{"autoProviderRouting":{"requested":true}},"restartedFrom":"queue_1"},"config":{"model":"m","reasoningEffort":"high","timeoutMs":5}}"#
        );
    }

    #[test]
    fn another_provider_gets_no_old_model() {
        let restart = again(&source(TASK, None), Some("codex")).unwrap();
        assert!(restart.switches);
        assert_eq!(restart.spec.prop("config"), js(r#"{"timeoutMs":5}"#));
        assert_eq!(
            restart.spec.prop("payload"),
            js(
                r#"{"kind":"chat","mode":"ask","prompt":"Hi","provider":"codex","restartedFrom":"queue_1"}"#
            )
        );
        let ralph = TASK.replace(r#""ask""#, r#""ralph""#);
        assert_eq!(again(&source(&ralph, None), Some("codex")).unwrap_err().status, 409);
    }

    #[test]
    fn a_model_that_is_gone_becomes_auto() {
        let chat = r#"{"id":"queue_1","status":"failed","error":"Model \"x\" is not available","metadata":{"provider":"copilot"}}"#;
        let task = TASK.replace("claude", "copilot");
        let restart = again(&source(&task, Some(chat)), Some("copilot")).unwrap();
        assert!(!restart.switches);
        assert_eq!(restart.spec.prop("config"), js(r#"{"model":"auto","timeoutMs":5}"#));
    }

    #[test]
    fn only_what_failed_starts_again() {
        let task = |status: &str| TASK.replace("failed", status);
        let chat = |status: &str| format!(r#"{{"id":"queue_1","status":"{status}"}}"#);
        assert!(again(&source(&task("completed"), Some(&chat("failed"))), None).is_ok());
        for (first, whole) in [("completed", "completed"), ("failed", "running")] {
            let error = again(&source(&task(first), Some(&chat(whole))), None).unwrap_err();
            assert!(error.message.contains(&format!("'{whole}'")), "{}", error.message);
        }
    }

    #[test]
    fn a_waiting_chat_takes_the_model_of_its_new_provider() {
        let settings = Settings {
            auto_routing: true,
            default_provider: "copilot".into(),
            browser: false,
            tiers: js(r#"{"high":{"model":"mine","reasoningEffort":null}}"#),
            models: None,
        };
        let moved = |task: &str, to: &str| move_waiting(&js(task), to, &settings);
        let task = r#"{"type":"chat","payload":{"kind":"chat","mode":"ask","provider":"claude","model":"m"},"config":{"model":"m","reasoningEffort":"low","afterEffortTier":"high"}}"#;
        assert_eq!(
            moved(task, "codex").unwrap().stringify().unwrap(),
            r#"{"payload":{"kind":"chat","mode":"ask","provider":"codex","context":{}},"config":{"afterEffortTier":"high","model":"mine"}}"#
        );
        // The tier is looked up once the provider is picked.
        let auto = moved(task, "auto").unwrap();
        assert_eq!(auto.prop("config"), js(r#"{"afterEffortTier":"high"}"#));
        assert_eq!(auto.prop("payload").prop("provider"), Js::Undef);
        assert!(auto_requested(&auto.prop("payload").prop("context")));
        let same = moved(task, "claude").unwrap();
        assert_eq!(same.prop("config").prop("model"), Js::str("m"));
        for kept in
            [task.replace("ask", "ralph"), task.replace(r#""mode""#, r#""processId":"c","mode""#)]
        {
            assert_eq!(moved(&kept, "codex").unwrap_err().status, 409);
        }
    }

    #[test]
    fn a_summary_quotes_each_chat() {
        let long = "x".repeat(3001);
        let chat = js(&format!(
            r#"{{"id":"a","title":"T","status":"completed","conversationTurns":[{{"role":"user","content":"Q","turnIndex":0}},{{"role":"assistant","content":"{long}","turnIndex":1}},{{"role":"user","content":"gone","turnIndex":2,"deletedAt":"2026-01-01"}}]}}"#
        ));
        let spec = summary(&[chat], 2, " ws ", " Why? ").unwrap();
        let prompt = spec.prop("payload").prop("prompt").js_string();
        assert!(prompt.contains("═══ Conversation 1 ═══\n## Process a — T [completed]\n[User] (turn 0): Q\n[Assistant] (turn 1): xxx"));
        assert!(
            prompt.ends_with("x… (truncated)\n\nAdditional focus / question from the user:\nWhy?")
        );
        assert_eq!(spec.prop("displayName"), Js::str("Summarize 2 conversations"));
        assert_eq!(summary(&[], 1, "ws", "").unwrap_err().status, 404);
    }
}
