//! The first step of a chat turn ([`crate::chat_turns`]): where and on what it
//! runs. The rules are those of coc's `server/executors` (`chat-base-executor.ts`,
//! `follow-up-executor.ts`, `chat-turn-policy-resolver.ts`).
//!
//! Node is asked twice for what only it has. `turn-context` readies the chat's
//! workspace (a closed sandbox is brought back, a project's repos are cloned),
//! checks its attachments and gives the live config; `turn-model` finds a model
//! in the provider's list. Everything else is read here.

use std::path::Path;

use coc_native_core::agent_rules::models::{
    claude_context_window, context_window, mismatch, resolve_for_provider,
};
use coc_native_core::attachments::{remove_temp, save_images, SavedFile};
use coc_native_core::executors::turn_policy::{
    resolve_reasoning, ReasoningInput, ReasoningOutcome,
};
use coc_native_core::executors::{chat_image, continuation, normalize_chat_mode_or_ask};
use coc_native_core::plugins::state::{is_enabled, read_state};
use coc_native_core::processes::{auto_compact, chat_rules};
use coc_native_core::queue_support::image_blobs::load_images;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::change_process_json;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_turns::{Ask, Settings, Start};
use crate::rpc::{self, Upstream};
use crate::services::turn_place::{self, Asked};
use crate::services::Answer;
use crate::turn_prompt::Kind;

const MAX_IMAGES: usize = 10;
/// What a note chat starts on when its repo names no model.
const NOTE_MODEL: &str = "claude-sonnet-4.6";

/// `<data dir>/<this>`: the context window Claude last reported, by model id or
/// `default`.
const CLAUDE_WINDOWS_FILE: &str = "claude-context-windows.json";

/// Node's answer to `turn-context` (coc's `server/executors/front-turns.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    /// Why the turn can't run, for the user.
    error: Option<String>,
    #[serde(default)]
    data_dir: String,
    #[serde(default)]
    home: String,
    /// The one asked for, else the server's default.
    #[serde(default)]
    provider: String,
    /// Where the chat runs, now that its workspace is ready.
    #[serde(default)]
    folder: String,
    #[serde(default)]
    timeout_ms: f64,
    #[serde(default)]
    idle_timeout_ms: f64,
    #[serde(default)]
    guard_commands: bool,
    #[serde(default)]
    plugins_enabled: bool,
    /// The plugins a sandbox was sent with; `None` for any other chat.
    sandbox_plugins: Option<Vec<Plugin>>,
    #[serde(default)]
    clone_failures: Value,
    /// The config file's `models`.
    #[serde(default)]
    models: Value,
    #[serde(default)]
    codex_background_compaction: bool,
    #[serde(default)]
    codex_base_url: String,
    #[serde(default)]
    orchestrator_auto_compact_tokens: f64,
}

#[derive(Deserialize)]
struct Plugin {
    dir: String,
    providers: Vec<String>,
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.is_empty())
}

fn value_of(value: &Js) -> Value {
    value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

fn json_of(value: &Value) -> Option<Json> {
    Json::parse(&value.to_string()).filter(|value| *value != Json::Null)
}

fn strings(value: &Value) -> Vec<String> {
    let items = value.as_array().into_iter().flatten();
    items.filter_map(Value::as_str).map(str::to_owned).collect()
}

fn message(answer: Answer) -> String {
    match answer {
        Answer::Error(error) => error.message,
        _ => "The chat database is not open in coc-server.".to_owned(),
    }
}

async fn ask_node(node: &Upstream, name: &str, body: &Value) -> Result<Value, String> {
    // Cloning a project's repos has no limit of its own in Node either.
    let answer = rpc::query_and_wait(node, name, body).await;
    answer.map_err(|error| format!("The Node server did not prepare the turn: {error}"))
}

/// How the turn continues the chat.
struct Continues {
    /// Empty for the server's default.
    provider: String,
    session_id: Option<String>,
    strict: bool,
    /// The provider the chat ran on until now, when it changes.
    left: Option<String>,
}

/// The provider and its session come from the same record, and a session is
/// never given to another provider than the one that made it.
fn continues(ask: &Ask) -> Result<Continues, String> {
    // The answers after a restart go to whatever the chat runs on now.
    let asked = |key: &str| text(&ask.payload, key).filter(|_| ask.start != Start::Answers);
    if ask.start == Start::First {
        let provider = asked("provider").unwrap_or_default().to_owned();
        return Ok(Continues { provider, session_id: None, strict: false, left: None });
    }
    let chat = &ask.chat;
    let binding = chat_rules::run(&Js::from_value(&json!({
        "op": "activeSession",
        "stored": chat["activeProviderSession"],
        "provider": chat["metadata"]["provider"],
        "sessionId": chat["sdkSessionId"],
    })))?;
    let binding = value_of(&binding);
    let strict = asked("resumeSessionId");
    let mut wish = json!({ "binding": binding, "requestedProvider": asked("provider") });
    // Even a `null` would ask for exactly that session.
    if let Some(strict) = strict {
        wish["strictResumeSessionId"] = strict.into();
    }
    let plan = continuation::resolve(Some(&wish));
    if let Some(strict) = strict.filter(|_| plan["strictResume"] == true) {
        let changed = match text(&binding, "sessionId") {
            None => Some("no SDK session was saved"),
            Some(saved) if saved != strict => {
                Some("the saved SDK session changed before execution")
            }
            Some(_) => None,
        };
        if let Some(why) = changed {
            return Err(format!("Cannot continue this stopped chat because {why}."));
        }
    }
    Ok(Continues {
        provider: text(&plan, "provider").unwrap_or_default().to_owned(),
        session_id: text(&plan, "resumeSessionId").map(str::to_owned),
        strict: plan["strictResume"] == true,
        left: text(&binding, "provider")
            .filter(|_| plan["providerChanged"] == true)
            .map(str::to_owned),
    })
}

/// What was sent with the message.
#[derive(Default)]
struct Sent {
    files: Vec<Value>,
    /// The folder they are in, to remove once the turn is over.
    dir: Option<String>,
    /// The images as data URLs.
    images: Vec<String>,
}

/// The images sent with a message, as data URLs: in the payload, or in the file
/// they were moved to.
pub fn sent_images(payload: &Value) -> Vec<String> {
    let images = strings(&payload["images"]);
    let Some(file) = text(payload, "imagesFilePath").filter(|_| images.is_empty()) else {
        return images;
    };
    let text_of = |image| match image {
        Json::Str(image) => Some(image),
        _ => None,
    };
    load_images(file).into_iter().filter_map(text_of).collect()
}

/// A first message may have only its images' data URLs, in the payload or in
/// the file they were moved to; those are saved here.
fn sent(ask: &Ask) -> Result<Sent, String> {
    if ask.start == Start::Answers {
        return Ok(Sent::default());
    }
    let payload = &ask.payload;
    let files = payload["attachments"].as_array().cloned().unwrap_or_default();
    let dir = text(payload, "imageTempDir").map(str::to_owned);
    let images = sent_images(payload);
    if ask.start == Start::FollowUp {
        return Ok(Sent { files, dir, images });
    }
    let is_file = |file: &Value| file["type"] == "file" && file["path"].is_string();
    let files: Vec<Value> = files.into_iter().filter(is_file).collect();
    if !files.is_empty() || dir.as_deref().is_some_and(is_incoming) || images.is_empty() {
        return Ok(Sent { files, dir, images });
    }
    let saved = images.iter().take(MAX_IMAGES).map(String::as_str);
    let (dir, saved) = save_images(saved, &std::env::temp_dir().to_string_lossy())
        .map_err(|error| format!("The images could not be saved: {}", error.message))?;
    let file = |file: SavedFile| json!({ "type": "file", "path": file.path, "displayName": file.display_name });
    Ok(Sent { files: saved.into_iter().map(file).collect(), dir: Some(dir), images })
}

/// A folder a messaging app's images were saved in.
fn is_incoming(dir: &str) -> bool {
    Path::new(dir).file_name().is_some_and(|name| name.to_string_lossy().starts_with("incoming-"))
}

fn has_images(attachments: &[Value]) -> bool {
    attachments.iter().any(|file| {
        chat_image::is_image_attachment(&chat_image::AttachmentRef {
            kind: file["type"].as_str(),
            path: file["path"].as_str().unwrap_or_default(),
        })
    })
}

/// Copilot takes images only for a model known to see them.
async fn check_sees_images(node: &Upstream, model: Option<&str>) -> Result<(), String> {
    let known = match model {
        Some(_) => catalog_entry(node, "copilot", model, true).await?,
        None => None,
    };
    let known = known.map(
        |known| json!({ "id": known["id"], "vision": known["capabilities"]["supports"]["vision"] }),
    );
    let known = known.as_ref().and_then(json_of);
    let Some(failure) = chat_image::copilot_model_failure(model, known.as_ref()) else {
        return Ok(());
    };
    Err(chat_image::failure_text(failure).to_owned())
}

/// The provider's entry for the model, when it has one; with `own`, only from
/// its own list.
async fn catalog_entry(
    node: &Upstream,
    provider: &str,
    model: Option<&str>,
    own: bool,
) -> Result<Option<Value>, String> {
    let ask = json!({ "provider": provider, "model": model, "own": own });
    let mut answer = ask_node(node, "turn-model", &ask).await?;
    if let Some(error) = text(&answer, "error") {
        return Err(error.to_owned());
    }
    Ok(Some(answer["model"].take()).filter(Value::is_object))
}

/// The model to run, and whether it is the repo's default. A name somebody
/// `chose` that the provider can't run is an error; any other is dropped.
fn model(
    provider: &str,
    asked: Option<&str>,
    chose: bool,
    default: Option<&str>,
) -> Result<(Option<String>, bool), String> {
    let takes = |name: Option<&str>, chosen: bool| {
        if chosen {
            if let Some(refusal) = name.and_then(|name| mismatch(provider, name)) {
                return Err(refusal);
            }
        }
        let answer = resolve_for_provider(&Js::str(provider), &Js::opt_str(name))?;
        if answer.prop("coerced").truthy() {
            let name = name.unwrap_or_default();
            eprintln!("[coc-server] {provider} cannot run the model {name}; using its default");
        }
        Ok::<_, String>(text(&value_of(&answer), "model").map(str::to_owned))
    };
    if let Some(model) = takes(asked, chose)? {
        return Ok((Some(model), false));
    }
    let model = takes(default, false)?;
    let is_default = model.is_some();
    Ok((model, is_default))
}

struct Effort {
    model: Option<String>,
    effort: Option<String>,
    long_context: bool,
}

fn effort(ask: &Ask, input: &ReasoningInput) -> Result<Effort, String> {
    match resolve_reasoning(input) {
        ReasoningOutcome::Selected { selection, long_context, warning } => {
            if let Some(warning) = warning {
                eprintln!("[coc-server] {warning}");
            }
            Ok(Effort {
                model: selection.model_id,
                effort: selection.reasoning_effort.map(|effort| effort.as_str().to_owned()),
                long_context,
            })
        }
        // A later message runs without an effort its model does not take; a
        // chat is not started with one.
        ReasoningOutcome::Failed { recoverable: true, long_context, message, .. }
            if ask.start != Start::First && input.requested_effort.is_some() =>
        {
            eprintln!("[coc-server] running without the chosen effort: {message}");
            Ok(Effort { model: input.model_id.map(str::to_owned), effort: None, long_context })
        }
        ReasoningOutcome::Failed { message, .. } => Err(message),
    }
}

/// The folders of the plugins that are on for the chat; `None` when the
/// provider or the server has none.
fn plugins(
    context: &Context,
    provider: &str,
    repo: &str,
    chat: &str,
) -> Result<Option<Vec<String>>, String> {
    let takes = matches!(provider, "claude" | "copilot");
    if let Some(sent) = &context.sandbox_plugins {
        if !context.plugins_enabled {
            return Err("Remote sandbox plugins require plugins.enabled on this server".into());
        }
        let on = sent.iter().filter(|plugin| plugin.providers.iter().any(|p| p == provider));
        return Ok(takes.then(|| on.map(|plugin| plugin.dir.clone()).collect()));
    }
    if !context.plugins_enabled || !takes {
        return Ok(None);
    }
    let root = Path::new(&context.data_dir).join("plugins");
    let state = value_of(&js(&read_state(&root.to_string_lossy())));
    let enablement = json_of(&state["enablement"]).unwrap_or(Json::Null);
    let installed = state["plugins"].as_array().into_iter().flatten();
    let on = installed.filter(|plugin| {
        let id = plugin["id"].as_str().unwrap_or_default();
        strings(&plugin["manifest"]["providers"]).iter().any(|p| p == provider)
            && is_enabled(&enablement, id, Some(repo), Some(chat))
    });
    Ok(Some(on.filter_map(|plugin| text(plugin, "dir")).map(str::to_owned).collect()))
}

fn js(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or(Js::Null)
}

/// The model's window, for a chat that has not reported one yet.
fn window(
    data_dir: &str,
    provider: &str,
    model: Option<&str>,
    info: Option<&Value>,
) -> Option<f64> {
    let of = |rule: fn(&Js) -> Js| match rule(&Js::opt_str(model)) {
        Js::Num(tokens) => Some(tokens),
        _ => None,
    };
    match provider {
        "claude" => {
            let file = std::fs::read(Path::new(data_dir).join(CLAUDE_WINDOWS_FILE)).ok();
            let known = file.and_then(|text| serde_json::from_slice::<Value>(&text).ok());
            let known = known.and_then(|known| known[model.unwrap_or("default")].as_f64());
            known.filter(|tokens| *tokens > 0.0).or_else(|| of(claude_context_window))
        }
        "copilot" => info
            .and_then(|info| info["capabilities"]["limits"]["max_context_window_tokens"].as_f64())
            .or_else(|| model.and_then(|_| of(context_window))),
        _ => None,
    }
}

/// The chat's metadata, once an orchestrator chat has its default threshold to
/// compact at. It is saved, so the chat's settings show it.
async fn metadata(
    chats: &ChatDatabase,
    ask: &Ask,
    orchestrator: bool,
    tokens: f64,
) -> Result<Option<Json>, String> {
    let metadata = json_of(&ask.chat["metadata"]);
    let now = coc_native_core::store::task_group_domain::now_iso();
    let planned = auto_compact::plan_orchestrator_auto_compact(metadata.as_ref(), tokens, &now);
    let Some(planned) = planned.filter(|_| orchestrator) else { return Ok(metadata) };
    let database = chats.get().ok_or("The chat database is not open in coc-server.")?;
    let id = ask.turn.process_id.clone();
    let update = Json::Obj(vec![("metadata".to_owned(), planned.clone())]).stringify();
    let made_from = metadata.as_ref().map(Json::stringify).unwrap_or_default();
    let saved = tokio::task::spawn_blocking(move || {
        change_process_json(&database, &id, &update, &["metadata".to_owned()], &made_from)
    });
    let saved = saved.await.map_err(|error| error.to_string())?;
    saved.map_err(|error| format!("The chat's compaction setting could not be saved: {error}"))?;
    Ok(Some(planned))
}

/// Works out what the turn runs on, or says why it can't run. What was saved for
/// it is then gone again.
pub async fn resolve(node: &Upstream, chats: &ChatDatabase, ask: &Ask) -> Result<Settings, String> {
    let sent = sent(ask)?;
    let dir = sent.dir.clone();
    let settings = settings(node, chats, ask, sent).await;
    if let (Err(_), Some(dir)) = (&settings, dir) {
        remove_temp(&dir);
    }
    settings
}

async fn settings(
    node: &Upstream,
    chats: &ChatDatabase,
    ask: &Ask,
    sent: Sent,
) -> Result<Settings, String> {
    let first = ask.start == Start::First;
    let (payload, chat) = (&ask.payload, &ask.chat);
    let continues = continues(ask)?;
    let changes_model = continues.left.is_some()
        || (ask.start == Start::FollowUp
            && text(payload, "model").is_some_and(|model| chat["metadata"]["model"] != model));
    let repo = if first { payload } else { &chat["metadata"] };
    let repo = text(repo, "workspaceId").unwrap_or(&ask.turn.repo_id);
    let folder = match first {
        true => text(payload, "workingDirectory").or_else(|| text(payload, "folderPath")),
        false => text(chat, "workingDirectory"),
    };
    let chat_mode = match ask.start {
        Start::Answers => &chat["metadata"]["mode"],
        _ => &payload["mode"],
    };
    let chat_mode = normalize_chat_mode_or_ask(Some(chat_mode));
    let kind = first.then(|| Kind::of(Some(payload)));
    let mode = match kind {
        Some(Kind::Task) => "",
        Some(Kind::Commit | Kind::Comments { many_files: false }) => "interactive",
        Some(Kind::Comments { many_files: true }) => "autopilot",
        _ if chat_mode == "ask" => "interactive",
        _ => "autopilot",
    };
    let runs_once = kind.is_some_and(Kind::runs_once);
    let orchestrator = chat["metadata"]["orchestrator"] == true
        || (first && payload["context"]["orchestrator"] == true);

    let context = ask_node(
        node,
        "turn-context",
        &json!({
            "repoId": repo,
            "chatId": ask.turn.process_id,
            "provider": continues.provider,
            "folder": folder.unwrap_or(&ask.turn.root_path),
            "attachments": sent.files,
            "attachmentsDir": sent.dir,
            // Checked against the files, which a messaging app sent.
            "images": sent.dir.as_deref().filter(|dir| is_incoming(dir)).map(|_| &sent.images),
            "left": continues.left.filter(|_| orchestrator),
        }),
    )
    .await?;
    let context: Context = serde_json::from_value(context)
        .map_err(|error| format!("The Node server did not prepare the turn: {error}"))?;
    if let Some(error) = context.error {
        return Err(error);
    }
    let provider = context.provider.as_str();

    let model_slot = match (first, chat_mode) {
        (false, _) => "followUp",
        (true, "ask") => "ask",
        (true, _) => "task",
    };
    let place = Asked {
        repo_id: repo.to_owned(),
        folder: context.folder.clone(),
        home: context.home.clone(),
        clone_failures: Js::from_value(&context.clone_failures),
        model_slot,
    };
    let place = turn_place::find(chats, place).await.map_err(message)?;

    // Only the model of this message or chat start is somebody's choice.
    let (asked_model, chose) = match ask.start {
        Start::First => match text(&ask.config, "model") {
            Some(model) => (Some(model), ask.config["modelIsDefault"] != true),
            None => {
                let model = place.note_model.as_deref().unwrap_or(NOTE_MODEL);
                ((kind == Some(Kind::Note)).then_some(model), false)
            }
        },
        Start::FollowUp => match text(payload, "model") {
            Some(model) => (Some(model), true),
            None => (text(&chat["metadata"], "model"), false),
        },
        Start::Answers => (text(&chat["metadata"], "model"), false),
    };
    let (asked, model_is_default) =
        model(provider, asked_model, chose, place.default_model.as_deref())?;
    let info = catalog_entry(node, provider, asked.as_deref(), false).await?;
    let info = info.as_ref();
    let asked_effort = match ask.start {
        Start::First => text(&ask.config, "reasoningEffort"),
        Start::FollowUp => {
            text(payload, "reasoningEffort").or_else(|| text(&ask.config, "reasoningEffort"))
        }
        Start::Answers => None,
    };
    let chat_effort =
        text(&chat["metadata"], "reasoningEffort").filter(|_| !first && !changes_model);
    let effort = effort(
        ask,
        &ReasoningInput {
            provider,
            model_id: asked.as_deref(),
            model: info,
            requested_effort: asked_effort,
            chat_effort,
            lowest_effort: orchestrator,
            models: Some(&context.models),
        },
    )?;

    // A default isn't recorded, and the chat's own stays while the model's
    // levels aren't known.
    let chosen = orchestrator || effort.effort.as_deref() == asked_effort.or(chat_effort);
    let unknown = asked_effort.is_none() && chat_effort.is_some() && info.is_none();
    let new_chat_effort = (!first && !unknown).then(|| effort.effort.clone().filter(|_| chosen));

    if provider == "copilot" && has_images(&sent.files) {
        check_sees_images(node, effort.model.as_deref()).await?;
    }
    let metadata =
        metadata(chats, ask, orchestrator, context.orchestrator_auto_compact_tokens).await?;
    let limit = auto_compact::turn_token_limit(
        json_of(&chat["tokenLimit"]).as_ref(),
        window(&context.data_dir, provider, effort.model.as_deref(), info),
    );
    let compaction = value_of(&js(&auto_compact::native_compaction_options(
        provider,
        metadata.as_ref(),
        limit.as_ref(),
        context.codex_background_compaction,
    )));
    let mut environment = Map::new();
    for env in [
        &place.environment.as_ref().map(value_of),
        &Some(compaction["environmentVariables"].clone()),
    ] {
        if let Some(Value::Object(env)) = env {
            environment.extend(env.clone());
        }
    }
    let mut infinite_sessions = json!({ "enabled": true });
    if let Some(threshold) = compaction.get("backgroundCompactionThreshold") {
        infinite_sessions["backgroundCompactionThreshold"] = threshold.clone();
    }

    let project = value_of(&place.project);
    let attended = match first {
        true => !runs_once,
        false => chat_rules::run(&Js::obj(vec![
            ("op", Js::str("automationSource")),
            ("context", Js::from_value(&payload["context"])),
        ]))?
        .is_nullish(),
    };
    let timeout = ask.config["timeoutMs"].as_f64().filter(|_| first);
    Ok(Settings {
        // The runner's: Node says it with the turn.
        sign_ins: false,
        provider: provider.to_owned(),
        chat_mode: chat_mode.to_owned(),
        mode: mode.to_owned(),
        model_is_default: model_is_default && effort.model == asked,
        model: effort.model,
        model_info: info.cloned(),
        reasoning_effort: effort.effort,
        chat_effort: new_chat_effort,
        context_tier: effort.long_context.then(|| "long_context".to_owned()),
        session_id: continues.session_id,
        strict_resume: continues.strict,
        plugin_directories: plugins(&context, provider, repo, &ask.turn.process_id)?,
        working_directory: context.folder,
        additional_directories: strings(&project["additionalDirectories"]),
        read_only_directories: strings(&project["readOnlyDirectories"]),
        project_context: text(&project, "promptBlock").map(str::to_owned),
        attachments: sent.files,
        attachments_dir: sent.dir,
        environment_variables: Some(environment).filter(|env| !env.is_empty()),
        mcp_servers: match value_of(&place.mcp_servers) {
            Value::Object(servers) => Some(servers),
            _ => None,
        },
        infinite_sessions,
        codex_thread_config: compaction.get("codexThreadConfig").cloned(),
        codex_base_url: context.codex_base_url,
        timeout_ms: timeout.unwrap_or(context.timeout_ms),
        idle_timeout_ms: context.idle_timeout_ms,
        keep_warm: !runs_once,
        pin_warm: orchestrator,
        // Dangerous commands are stopped by the guard, not here.
        approve_permissions: true,
        guard_commands: context.guard_commands && mode != "autopilot",
        attended,
    })
}

#[cfg(test)]
mod model_tests {
    use super::model;

    #[test]
    fn a_chosen_model_the_agent_cannot_run_is_refused_for_each_agent() {
        for (agent, name, model_name) in [
            ("claude", "Claude", "no-such-model-xyz"),
            ("codex", "Codex", "claude-sonnet-4.6"),
            ("copilot", "Copilot", "claude-provider-default"),
        ] {
            let refused = model(agent, Some(model_name), true, None).unwrap_err();
            assert_eq!(
                refused,
                format!("The model {model_name} can't be used with {name}. Pick one of {name}'s models, or leave the model out.")
            );
        }
    }

    #[test]
    fn a_default_nobody_chose_is_skipped() {
        // A repo default of another family, a stored model, and a not-chosen name.
        assert_eq!(model("codex", None, false, Some("claude-sonnet-4.6")), Ok((None, false)));
        assert_eq!(model("claude", Some("gpt-5"), false, None), Ok((None, false)));
        assert_eq!(model("copilot", Some("codex-x"), false, None), Ok((None, false)));
    }

    #[test]
    fn a_name_of_the_right_family_or_no_name_goes_on() {
        assert_eq!(
            model("claude", Some("claude-something-new"), true, None),
            Ok((Some("claude-something-new".to_owned()), false))
        );
        for empty in ["", "default", "provider-default"] {
            assert_eq!(model("codex", Some(empty), true, None), Ok((None, false)));
        }
    }
}
