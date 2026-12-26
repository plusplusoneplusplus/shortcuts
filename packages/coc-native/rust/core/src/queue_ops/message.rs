//! A message to a chat that is there already: its checks and defaults, and its
//! files. Gives what coc's `ProcessMessageDeliveryService` delivers.
//!
//! Same rules as `sendMessage` in coc's `processes/chat-message-ops.ts` and
//! `normalizeFollowUpInput`, which Node still uses for the messages it sends
//! itself: change both.

use std::fs;
use std::path::Path;

use serde_json::Value as Json;

use super::create::{
    chat_mode, file_facts, named_files, provider, text, upload, EFFORTS, PROVIDERS,
};
use crate::agent_rules::models::resolve_chosen;
use crate::attachments::{process_message, MessageFiles};
use crate::devtunnel::js::utf16_len;
use crate::executors::chat_mode::{follow_up_display_block, prepend_directive};
use crate::executors::prompt_text::prepend_selected_skills_directive;
use crate::executors::turn_context::browser_mode_requested;
use crate::forge_git::branch_service::mkdtemp;
use crate::forge_utils::js_trim;
use crate::forge_utils::paste::PASTE_THRESHOLD;
use crate::processes::chat_rules::active_session;
use crate::ralph::json::Js;
pub use crate::refusal::Refusal;
use crate::refusal::{bad_request, missing, refuse};
use crate::shared_reference::is_style;
use crate::shared_runtime::STOPPED_MESSAGE;

const NO_SESSION: &str = "Cannot continue this stopped chat because no SDK session was saved. Start a new chat manually.";
const NOT_RESUMABLE: Option<&str> = Some("SESSION_NOT_RESUMABLE");
const DEFAULT_STYLE: &str = "default";

/// What the server knows that a message depends on.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    /// The style of a message that names none.
    pub style: String,
    /// `/browser` in a message gives the chat a browser.
    pub browser: bool,
}

/// The fields of a message, checked.
struct Fields {
    /// The provider it asks for.
    provider: Option<String>,
    mode: Option<&'static str>,
    now: bool,
    skills: Option<Vec<Js>>,
    model: Option<Js>,
    effort: Option<Js>,
    style: String,
    demo: bool,
}

fn style(value: &Js) -> Option<&str> {
    text(value).filter(|style| is_style(&style.encode_utf16().collect::<Vec<_>>(), false))
}

/// The provider session that continues `chat`.
fn session(chat: &Js) -> Js {
    active_session(&Js::obj(vec![
        ("stored", chat.prop("activeProviderSession")),
        ("provider", chat.prop("metadata").prop("provider")),
        ("sessionId", chat.prop("sdkSessionId")),
    ]))
}

fn fields(body: &Js, own_provider: &str, settings: &Settings) -> Result<Fields, Refusal> {
    let asked = body.prop("provider");
    let asked = match provider(&asked) {
        None if !asked.is_nullish() => {
            let message = format!("Invalid provider: must be one of {}", PROVIDERS.join(", "));
            return Err(refuse(400, Some("INVALID_PROVIDER"), message));
        }
        asked => asked.map(str::to_owned),
    };
    let delivery = body.prop("deliveryMode");
    let now = match text(&delivery) {
        Some("immediate" | "steer") => true,
        Some("enqueue") => false,
        None if delivery.is_nullish() => false,
        _ => {
            let message = "Invalid deliveryMode: must be one of immediate, enqueue, steer";
            return Err(bad_request(message));
        }
    };
    let skills = match body.prop("skillNames") {
        Js::Arr(names) => {
            let mut skills = Vec::new();
            for name in names {
                let filled = text(&name).is_some_and(|name| !js_trim(name).is_empty());
                if filled && !skills.contains(&name) {
                    skills.push(name);
                }
            }
            Some(skills)
        }
        _ => None,
    };
    let target = asked.as_deref().unwrap_or(own_provider);
    let model = body.prop("model");
    let model = text(&model).map_or(Js::Undef, Js::str);
    let resolved = resolve_chosen(&Js::str(target), &model).map_err(bad_request)?;
    let effort = body.prop("reasoningEffort");
    let named = body.prop("chatStyle");
    if !named.is_nullish() && style(&named).is_none() {
        let message = "Invalid chatStyle: must be one of default, human, direct, terse, structured";
        return Err(bad_request(message));
    }
    let demo = body.prop("browserDemo");
    let is_demo = demo != Js::Undef;
    if is_demo && demo != Js::obj(vec![("inputAllowed", Js::Bool(false))]) {
        return Err(bad_request("Invalid browserDemo: expected { inputAllowed: false }"));
    }
    Ok(Fields {
        provider: asked,
        // Ralph is not a mode of one message.
        mode: chat_mode(&body.prop("mode")).filter(|mode| *mode != "ralph"),
        now,
        skills,
        model: Some(resolved.prop("model")).filter(Js::truthy),
        effort: Some(effort).filter(|effort| text(effort).is_some_and(|e| EFFORTS.contains(&e))),
        style: style(&named).unwrap_or(&settings.style).to_owned(),
        demo: is_demo,
    })
}

/// The session a stopped chat goes on with; `None` for any other chat.
fn resumed_session(chat: &Js, session: &Js) -> Result<Option<Js>, Refusal> {
    let state = chat.prop("metadata").prop("stoppedChatResume");
    if state.prop("resumable") == Js::Bool(false)
        && state.prop("reason") == Js::str("strict-resume-failed")
    {
        let own = state.prop("message");
        let message = text(&own).filter(|message| !message.is_empty());
        return Err(refuse(409, NOT_RESUMABLE, message.unwrap_or(STOPPED_MESSAGE)));
    }
    if chat.prop("status") != Js::str("cancelled") {
        return Ok(None);
    }
    let id = session.prop("sessionId");
    if !id.truthy() {
        return Err(refuse(409, NOT_RESUMABLE, NO_SESSION));
    }
    Ok(Some(id))
}

/// Why `chat` can't go on in `mode` (`ask` or `autopilot`), as another chat
/// asks: coc's `validateFollowUpModeBoundary`.
pub fn mode_refusal(chat: &Js, mode: &str) -> Option<&'static str> {
    let (metadata, payload) = (chat.prop("metadata"), chat.prop("payload"));
    let current = chat_mode(&metadata.prop("mode")).unwrap_or("ask");
    let is_object = |value: Js| matches!(value, Js::Obj(_));
    let ralph = current == "ralph"
        || is_object(payload.prop("context").prop("ralph"))
        || is_object(metadata.prop("ralph"));
    if ralph && mode != current {
        return Some("Cannot change the mode of a Ralph conversation through send_message.");
    }
    let readonly = metadata.prop("orchestrator") == Js::Bool(true)
        || payload.prop("readonly") == Js::Bool(true);
    (mode == "autopilot" && readonly).then_some("This conversation must remain read-only.")
}

/// The mode notice shown above the message, when its turn will carry one.
pub fn mode_notice(chat: &Js, mode: &str, previous: &str) -> Option<String> {
    let turn = |turn: &Js| {
        let keys = ["role", "displayOnly", "timestamp", "chatModeContext"];
        let mut slim: Vec<_> = keys.map(|key| (key, turn.prop(key))).into();
        if let Js::Arr(timeline) = turn.prop("timeline") {
            let compactions =
                timeline.into_iter().filter(|item| item.prop("type") == Js::str("compaction"));
            slim.push(("timeline", Js::Arr(compactions.collect())));
        }
        Js::obj(slim)
    };
    let turns = match chat.prop("conversationTurns") {
        Js::Arr(turns) => Js::Arr(turns.iter().map(turn).collect()),
        _ => Js::Undef,
    };
    let metadata = chat.prop("metadata");
    let kept = ["compaction", "orchestrator"].map(|key| (key, metadata.prop(key)));
    // The agent of a turn that runs may not have told its session yet.
    let session = match chat.prop("status") == Js::str("running") {
        true => Js::Bool(true),
        false => chat.prop("sdkSessionId"),
    };
    let process = Js::obj(vec![
        ("conversationTurns", turns),
        ("metadata", Js::obj(kept.into())),
        ("sdkSessionId", session),
    ]);
    let input = Js::obj(vec![
        ("mode", Js::str(mode)),
        ("previousMode", Js::str(previous)),
        ("process", process),
    ]);
    let input: Json = serde_json::from_str(&input.stringify()?).ok()?;
    follow_up_display_block(Some(&input))
}

/// The chat's metadata with what this message changes in it; `None` when it
/// changes nothing.
fn metadata_update(
    chat: &Js,
    style_now: Option<&str>,
    browser: bool,
    zone: Option<&str>,
) -> Option<Js> {
    let metadata = chat.prop("metadata");
    let recorded = metadata.prop("chatStyle");
    let changed = style_now.filter(|now| *now != style(&recorded).unwrap_or(DEFAULT_STYLE));
    let zone = zone.filter(|zone| metadata.prop("timeZone") != Js::str(*zone));
    if changed.is_none() && !browser && zone.is_none() {
        return None;
    }
    let mut update = Js::obj(vec![("type", Js::str("chat"))]);
    for (key, value) in metadata.spread_entries() {
        if key != "type" || !value.is_nullish() {
            update.set(&key, value);
        }
    }
    if let Some(style) = changed {
        update.set("chatStyle", Js::str(style));
    }
    if browser {
        update.set("browserMode", Js::Bool(true));
    }
    if let Some(zone) = zone {
        update.set("timeZone", Js::str(zone));
    }
    Some(update)
}

/// Save the files of `body` in a folder of their own under `tmp_dir`; `None`
/// when it has none.
fn save_files(body: &Js, tmp_dir: &Path) -> Result<Option<(String, MessageFiles)>, Refusal> {
    let list = |key: &str| match body.prop(key) {
        Js::Arr(items) => items,
        _ => Vec::new(),
    };
    let (sent, images) = (list("attachments"), list("images"));
    if sent.is_empty() && images.is_empty() {
        return Ok(None);
    }
    let failed = |message: String| refuse(500, None, message);
    let dir = mkdtemp(tmp_dir, "coc-attach-").map_err(failed)?.to_string_lossy().into_owned();
    let images: Vec<_> = images.iter().map(|image| text(image).map(str::to_owned)).collect();
    let uploads = sent.iter().map(upload).collect();
    let saved = process_message(Some(uploads), &images, &dir, &tmp_dir.to_string_lossy())
        .map_err(|error| failed(error.message))?;
    Ok(Some((dir, saved)))
}

/// The text files of a reviewed browser demo, which the history shows whole.
fn demo_files(files: &MessageFiles) -> Result<String, Refusal> {
    let accepted = files.accepted.as_deref().unwrap_or_default();
    let mut shown = String::new();
    for file in &files.files {
        let name = &file.display_name;
        if accepted.iter().any(|known| known.category == "text" && known.name == *name) {
            let content = fs::read(&file.path).map_err(|error| {
                refuse(500, None, format!("reading the attached {name} failed: {error}"))
            })?;
            let content = String::from_utf8_lossy(&content);
            shown.push_str(&format!("\n\n## Reviewed browser demo: {name}\n\n{content}"));
        }
    }
    Ok(shown)
}

/// Check the message `body` to `chat` (its whole record) and make of it what
/// is delivered (coc's `FollowUpMessageInput`). Its files are saved under
/// `tmp_dir`, in the folder it names as `imageTempDir`.
pub fn prepare(chat: &Js, body: &Js, settings: &Settings, tmp_dir: &Path) -> Result<Js, Refusal> {
    let content = body.prop("content");
    // A message can be only images.
    let has_images = matches!(body.prop("images"), Js::Arr(images) if !images.is_empty());
    let content = text(&content).filter(|content| has_images || !content.is_empty());
    let content = content.ok_or_else(|| missing("content"))?;
    let session = session(chat);
    let own_provider = session.prop("provider");
    let own_provider = provider(&own_provider).unwrap_or("copilot");
    let fields = fields(body, own_provider, settings)?;
    let new_turn = body.prop("modeBoundary") == Js::Bool(true);
    if new_turn && fields.mode.is_none() {
        return Err(bad_request("A follow-up mode must be ask or autopilot."));
    }
    let provider = fields.provider.as_deref().unwrap_or(own_provider);
    let resumed = match provider == own_provider {
        true => resumed_session(chat, &session)?,
        false => None,
    };

    let metadata = chat.prop("metadata");
    let previous = chat_mode(&metadata.prop("mode")).unwrap_or("ask");
    let mode = fields.mode.unwrap_or(previous);
    let style = (mode != "ralph").then_some(fields.style.as_str());
    let browser = settings.browser
        && text(&metadata.prop("workspaceId")).is_some()
        && browser_mode_requested(content);
    let files = save_files(body, tmp_dir)?;
    let context = files.as_ref().map_or("", |(_, files)| &*files.context);
    let demo = match &files {
        Some((_, files)) if fields.demo => demo_files(files)?,
        _ => String::new(),
    };
    let notice = mode_notice(chat, mode, previous);
    let noted = prepend_directive(content, notice.as_deref());
    let skills = fields
        .skills
        .as_ref()
        .map(|skills| Json::Array(skills.iter().filter_map(text).map(Json::from).collect()));
    let shown = prepend_selected_skills_directive(&noted, skills.as_ref(), None);
    let shown = format!("{shown}{}", if fields.demo { &demo } else { context });

    let mut input =
        Js::obj(vec![("content", Js::str(content)), ("displayContent", Js::Str(shown))]);
    let mut set = |key: &str, value: Option<Js>| {
        if let Some(value) = value {
            input.set(key, value);
        }
    };
    let with_files = (!context.is_empty()).then(|| Js::Str(format!("{content}{context}")));
    set("contentWithContext", with_files);
    set("chatStyle", style.map(Js::str));
    set("browserDemo", fields.demo.then(|| body.prop("browserDemo")));
    if let Some((dir, files)) = files {
        let source = body.prop(if files.from_images { "images" } else { "attachments" });
        let images = files.image_indexes.iter().filter_map(|index| match &source {
            Js::Arr(items) if files.from_images => items.get(*index).cloned(),
            Js::Arr(items) => items.get(*index).map(|item| item.prop("dataUrl")),
            _ => None,
        });
        let images: Vec<Js> = images.collect();
        set("attachments", (!files.files.is_empty()).then(|| named_files(files.files)));
        set("images", (!images.is_empty()).then_some(Js::Arr(images)));
        set("imageTempDir", Some(Js::Str(dir)));
        set("fileAttachmentMeta", files.accepted.map(file_facts));
    }
    set("selectedSkillNames", fields.skills.map(Js::Arr));
    set("mode", Some(Js::str(mode)));
    set("modeBoundary", new_turn.then_some(Js::Bool(true)));
    set("model", fields.model);
    set("effort", fields.effort);
    set("deliveryMode", Some(Js::str(if fields.now { "immediate" } else { "enqueue" })));
    set("resumeSessionId", resumed);
    set("optimisticId", Some(body.prop("optimisticId")).filter(|id| text(id).is_some()));
    set("pasteExternalized", Some(Js::Bool(utf16_len(content) > PASTE_THRESHOLD)));
    let zone = body.prop("timeZone");
    let zone = text(&zone).filter(|zone| !zone.is_empty());
    set("metadataUpdate", metadata_update(chat, style, browser, zone));
    set("provider", Some(Js::str(provider)));
    Ok(input)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(json: &str) -> Js {
        Js::parse(json).unwrap()
    }

    fn prepared(chat: &str, body: &str) -> Result<Js, (u16, String)> {
        let settings = Settings { style: "terse".into(), browser: true };
        let dir = tempfile::tempdir().unwrap();
        prepare(&js(chat), &js(body), &settings, dir.path())
            .map_err(|refusal| (refusal.status, refusal.message))
    }

    fn display_rules(mode: &str) -> String {
        follow_up_display_block(Some(&serde_json::json!({ "mode": mode }))).unwrap()
    }

    const CHAT: &str = r#"{"status":"completed","sdkSessionId":"s","metadata":{"type":"chat","mode":"ask","provider":"claude","workspaceId":"w","chatStyle":"terse"}}"#;

    #[test]
    fn a_plain_message_keeps_the_chats_settings() {
        let input =
            prepared(CHAT, r#"{"content":"Hi","model":"default","reasoningEffort":"most"}"#);
        let input = input.unwrap();
        for (key, value) in [("mode", "ask"), ("provider", "claude"), ("deliveryMode", "enqueue")] {
            assert_eq!(input.prop(key), Js::str(value));
        }
        assert_eq!(input.prop("chatStyle"), Js::str("terse"));
        for key in ["model", "effort", "metadataUpdate", "imageTempDir", "resumeSessionId"] {
            assert_eq!(input.prop(key), Js::Undef, "{key}");
        }
        // The chat never carried the read-only rules.
        assert!(input.prop("displayContent").js_string().contains("coc-read-only-mode"));
    }

    #[test]
    fn a_chosen_model_the_agent_cannot_run_is_refused() {
        let refused = |agent: &str, model: &str| {
            let chat = CHAT.replace("claude", agent);
            prepared(&chat, &format!(r#"{{"content":"Hi","model":"{model}"}}"#))
        };
        let text = "can't be used with";
        for (agent, name, model) in [
            ("claude", "Claude", "no-such-model-xyz"),
            ("claude", "Claude", "gpt-5"),
            ("codex", "Codex", "claude-sonnet-4.6"),
            ("copilot", "Copilot", "codex-mini"),
        ] {
            let (status, message) = refused(agent, model).unwrap_err();
            assert_eq!(status, 400);
            assert_eq!(
                message,
                format!("The model {model} {text} {name}. Pick one of {name}'s models, or leave the model out.")
            );
        }
        // Its own family, whatever the name, is the agent's to judge.
        assert!(refused("claude", "claude-something-new").is_ok());
        assert!(refused("codex", "gpt-9-new").is_ok());
        assert!(refused("copilot", "no-such-model-xyz").is_ok());
        for model in ["", "default", "provider-default"] {
            assert_eq!(refused("claude", model).unwrap().prop("model"), Js::Undef);
        }
        // The message's own agent is the one the model is judged for.
        let body = r#"{"content":"Hi","provider":"codex","model":"claude-sonnet-4.6"}"#;
        assert!(prepared(CHAT, body).unwrap_err().1.contains("with Codex"));
    }

    #[test]
    fn rules_the_session_has_are_not_shown_again() {
        let rules = display_rules("ask");
        let chat = |extra: &str| {
            let turns = format!(
                r#"[{{"role":"user","timestamp":"2026-01-01T00:00:00.000Z","chatModeContext":{},"timeline":[]}},{{"role":"assistant","timestamp":"2026-01-01T00:00:01.000Z","timeline":[{extra}]}}]"#,
                Json::from(rules.clone()),
            );
            format!(r#"{},"conversationTurns":{turns}}}"#, &CHAT[..CHAT.len() - 1])
        };
        let shown = |chat: &str| {
            prepared(chat, r#"{"content":"Hi"}"#).unwrap().prop("displayContent").js_string()
        };
        assert_eq!(shown(&chat("")), "Hi");
        let starting = |status: &str, extra: &str| {
            let chat = chat(extra).replace(r#""sdkSessionId":"s","#, "");
            chat.replace(r#""status":"completed""#, &format!(r#""status":"{status}""#))
        };
        let compaction = r#"{"type":"compaction","compaction":{"phase":"completed"}}"#;
        assert_eq!(shown(&chat(compaction)), format!("{rules}\n\nHi"));

        let again = format!("{rules}\n\nHi");
        assert_eq!(shown(&starting("running", "")), "Hi", "its agent has them, but no session yet");
        assert_eq!(shown(&starting("failed", "")), again, "the next agent does not have them");
        assert_eq!(shown(&starting("running", compaction)), again, "it lost them");
        let never = CHAT.replace("completed", "running");
        assert_eq!(shown(&never), again, "nobody told them yet");
        let switched = prepared(&starting("running", ""), r#"{"content":"Hi","mode":"autopilot"}"#);
        let switched = switched.unwrap().prop("displayContent").js_string();
        assert!(switched.starts_with("<coc-chat-mode>") && switched != again, "{switched}");
    }

    #[test]
    fn another_style_and_a_browser_are_noted_on_the_chat() {
        let body = r#"{"content":"/browser go","chatStyle":"human","mode":"autopilot"}"#;
        let input = prepared(CHAT, body).unwrap();
        assert_eq!(
            input.prop("metadataUpdate").to_json(),
            r#"{"type":"chat","mode":"ask","provider":"claude","workspaceId":"w","chatStyle":"human","browserMode":true}"#
        );
        // So is the time zone it was written in, until it is another one.
        let zoned = r#"{"content":"Hi","chatStyle":"terse","timeZone":"America/Phoenix"}"#;
        let update = prepared(CHAT, zoned).unwrap().prop("metadataUpdate");
        assert_eq!(update.prop("timeZone"), Js::str("America/Phoenix"));
        let known = CHAT.replace(r#""mode":"ask""#, r#""mode":"ask","timeZone":"America/Phoenix""#);
        assert_eq!(prepared(&known, zoned).unwrap().prop("metadataUpdate"), Js::Undef);
        let moved = zoned.replace("Phoenix", "New_York");
        let update = prepared(&known, &moved).unwrap().prop("metadataUpdate");
        assert_eq!(update.prop("timeZone"), Js::str("America/New_York"));
        // A Ralph chat has no style of its own.
        let ralph = r#"{"status":"completed","metadata":{"mode":"ralph"}}"#;
        let input = prepared(ralph, r#"{"content":"Hi"}"#).unwrap();
        assert_eq!(input.prop("chatStyle"), Js::Undef);
        assert_eq!(input.prop("metadataUpdate"), Js::Undef);
    }

    #[test]
    fn a_message_can_be_only_images() {
        assert!(prepared(CHAT, r#"{"content":"","images":[]}"#).is_err());
        assert!(prepared(CHAT, r#"{"images":["data:image/png;base64,AAAA"]}"#).is_err());
        let input = prepared(CHAT, r#"{"content":"","images":["data:image/png;base64,AAAA"]}"#);
        assert_eq!(input.unwrap().prop("content"), Js::str(""));
    }

    #[test]
    fn a_stopped_chat_needs_its_session_unless_it_moves() {
        let stopped = r#"{"status":"cancelled","metadata":{"provider":"claude"}}"#;
        let hi = r#"{"content":"Hi"}"#;
        assert_eq!(prepared(stopped, hi), Err((409, NO_SESSION.into())));
        assert!(prepared(stopped, r#"{"content":"Hi","provider":"codex"}"#).is_ok());
        let resumed = prepared(&CHAT.replace("completed", "cancelled"), hi).unwrap();
        assert_eq!(resumed.prop("resumeSessionId"), Js::str("s"));
        let lost = r#"{"status":"failed","metadata":{"stoppedChatResume":{"resumable":false,"reason":"strict-resume-failed"}}}"#;
        assert_eq!(prepared(lost, hi), Err((409, STOPPED_MESSAGE.into())));
    }

    #[test]
    fn a_demos_files_are_shown_whole() {
        let body = r#"{"content":"Look","browserDemo":{"inputAllowed":false},"attachments":[{"name":"a.md","mimeType":"text/markdown","size":2,"dataUrl":"data:text/markdown;base64,aGk="}]}"#;
        let input = prepared(CHAT, body).unwrap();
        let shown = input.prop("displayContent").js_string();
        assert!(shown.ends_with("Look\n\n## Reviewed browser demo: a.md\n\nhi"), "{shown}");
        assert!(input.prop("contentWithContext").js_string().contains("<attached_file"));
    }
}
