//! What a turn's settings start from when no Node server runs
//! (`without_node`): the answer to the query `turn-context` of
//! [`crate::turn_settings`], as coc's `server/executors/front-turns.ts` gives it.
//! Before it answers, the chat's sandbox is back ([`crate::turn_folder`]) and
//! its project's repos are cloned ([`crate::project_clones`]).

use std::sync::Arc;

use coc_base::workspace::{translate_for_execution, ExecutionContext, Host};
use coc_native_core::executors::chat_image::{failure_text, is_image_attachment, AttachmentRef};
use coc_native_core::messaging::incoming_images::intact;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};

use crate::live_config::LiveConfig;
use crate::own_changes::OwnChanges;
use crate::project_clones::ProjectClones;
use crate::sandbox_plugins::SandboxPlugins;
use crate::services::sandbox_messages::items;
use crate::stores::Stores;
use crate::turn_end::to_value;
use crate::turn_folder::TurnFolders;

/// How long a turn may take, and be silent, unless the settings say otherwise.
const TIMEOUT_MS: f64 = 8.0 * 3_600_000.0;
const IDLE_TIMEOUT_MS: f64 = 3_600_000.0;
/// `chat.orchestratorAutoCompactTokens`, unless the settings say otherwise.
const ORCHESTRATOR_TOKENS: f64 = 100_000.0;

/// What gets the places ready that turns run in.
#[derive(Clone)]
pub struct TurnPlaces {
    pub folders: TurnFolders,
    pub clones: ProjectClones,
    pub plugins: SandboxPlugins,
}

impl TurnPlaces {
    pub fn new(stores: &Stores, data_dir: &str, changes: Arc<OwnChanges>) -> Self {
        Self {
            folders: TurnFolders::new(stores),
            clones: ProjectClones::new(stores.chats.clone(), data_dir, changes),
            plugins: SandboxPlugins::new(data_dir),
        }
    }
}

/// The answer; `None` for a body that is no such query. Why the turn can't run
/// goes to the user as it is, so it is part of the answer.
pub async fn answer(
    settings: &LiveConfig,
    data_dir: &str,
    places: &TurnPlaces,
    body: &Value,
) -> Result<Option<Value>, String> {
    let (Some(repo), Some(folder)) = (body["repoId"].as_str(), body["folder"].as_str()) else {
        return Ok(None);
    };
    let config = settings.snapshot().ok_or("the settings are not open")?.config;
    let context = context(&config, data_dir, places, (repo, folder), body).await;
    Ok(Some(context.unwrap_or_else(|error| json!({ "error": error }))))
}

async fn context(
    config: &Js,
    data_dir: &str,
    places: &TurnPlaces,
    (repo, folder): (&str, &str),
    body: &Value,
) -> Result<Value, String> {
    let folder = places.folders.before_turn(repo, folder).await?;
    let default = config.prop("defaultProvider");
    let provider = match (body["provider"].as_str(), &default) {
        (Some(asked), _) if !asked.is_empty() => asked,
        (_, Js::Str(default)) => default,
        _ => "copilot",
    };
    let on = |value: Js| value == Js::Bool(true);
    let name = match provider {
        "codex" => "Codex",
        "claude" => "Claude",
        "freehand" => "Freehand",
        _ => "",
    };
    if !name.is_empty() && !on(config.prop(provider).prop("enabled")) {
        return Err(format!(
            "{name} provider is currently disabled. Enable {name} in Admin settings to use it."
        ));
    }
    check_saved(body, data_dir, repo).await?;
    check_images(body, &folder)?;
    let chat = body["chatId"].as_str().unwrap_or_default();
    let plugins = places.plugins.enabled(repo, chat).await?;
    let plugins = plugins.map(|found| {
        let plugin = |plugin: &Js| {
            let providers = plugin.prop("manifest").prop("providers");
            json!({ "dir": plugin.prop("dir").js_string(), "providers": to_value(&providers) })
        };
        items(&found.prop("plugins")).iter().map(plugin).collect::<Vec<_>>()
    });
    let clone_failures = places.clones.ensure(repo).await?;
    let milliseconds = |key: &str, default| match config.prop(key) {
        Js::Num(seconds) if seconds > 0.0 => seconds * 1000.0,
        _ => default,
    };
    let codex = config.prop("codex");
    let codex_url = match codex.prop("baseUrl") {
        Js::Str(url) => url.trim().to_owned(),
        _ => String::new(),
    };
    Ok(json!({
        "dataDir": data_dir,
        "home": coc_base::paths::home_dir().unwrap_or_default().to_string_lossy(),
        "provider": provider,
        "folder": folder,
        "timeoutMs": milliseconds("timeout", TIMEOUT_MS),
        "idleTimeoutMs": milliseconds("idleTimeout", IDLE_TIMEOUT_MS),
        "guardCommands": on(config.prop("dangerousCommandGuard").prop("enabled")),
        "pluginsEnabled": on(config.prop("plugins").prop("enabled")),
        "sandboxPlugins": plugins,
        "cloneFailures": clone_failures,
        "models": to_value(&config.prop("models")),
        "codexBackgroundCompaction": on(codex.prop("backgroundCompaction")),
        "codexBaseUrl": codex_url,
        "orchestratorAutoCompactTokens": orchestrator_tokens(config),
    }))
}

/// How long a project's chat may get before it is compacted.
pub fn orchestrator_tokens(config: &Js) -> f64 {
    match config.prop("chat").prop("orchestratorAutoCompactTokens") {
        Js::Num(tokens) if tokens > 0.0 && tokens.fract() == 0.0 => tokens,
        _ => ORCHESTRATOR_TOKENS,
    }
}

/// The images a chat app sent must still be as they were saved. Only its
/// turns name `images` here.
async fn check_saved(body: &Value, data_dir: &str, repo: &str) -> Result<(), String> {
    if body["images"].is_null() {
        return Ok(());
    }
    let (body, data_dir, repo) = (body.clone(), data_dir.to_owned(), repo.to_owned());
    let check = tokio::task::spawn_blocking(move || {
        let files = strings(&body["attachments"], |file| match file["type"] == "file" {
            true => file["path"].as_str(),
            false => None,
        });
        let images = strings(&body["images"], Value::as_str);
        let dir = body["attachmentsDir"].as_str().unwrap_or_default();
        matches!((files, images), (Some(files), Some(images))
            if intact(&data_dir, &repo, dir, &files, &images))
    });
    match check.await {
        Ok(true) => Ok(()),
        _ => Err(failure_text("storage").to_owned()),
    }
}

/// What `of` finds in each item of a list; `None` when one has nothing.
fn strings(list: &Value, of: fn(&Value) -> Option<&str>) -> Option<Vec<&str>> {
    list.as_array()?.iter().map(of).collect()
}

/// A chat in WSL reads only images of its own distribution.
fn check_images(body: &Value, folder: &str) -> Result<(), String> {
    let context = Host::current().resolve_context(Some(folder));
    if !matches!(context, ExecutionContext::Wsl { .. }) {
        return Ok(());
    }
    let attachments = body["attachments"].as_array().into_iter().flatten();
    let images = attachments.filter_map(|attachment| {
        let path = attachment["path"].as_str()?;
        is_image_attachment(&AttachmentRef { kind: attachment["type"].as_str(), path })
            .then_some(path)
    });
    for path in images {
        if translate_for_execution(path, &context).is_err() {
            return Err(failure_text("wsl").to_owned());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn ask(config: &str, body: Value) -> Value {
        let settings = LiveConfig::default();
        settings.open("/nowhere/config.yaml", Js::parse(config)).unwrap();
        let mut whole =
            json!({ "repoId": "ws", "folder": "/repo", "provider": "", "attachments": [] });
        whole.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        let changes = Arc::new(OwnChanges::new("/data".to_owned()));
        let places = TurnPlaces::new(&Stores::default(), "/data", changes);
        answer(&settings, "/data", &places, &whole).await.unwrap().unwrap()
    }

    #[tokio::test]
    async fn a_turn_starts_from_the_settings() {
        let context = ask("{}", json!({})).await;
        assert_eq!(context["provider"], "copilot");
        assert_eq!(context["folder"], "/repo");
        assert_eq!(context["dataDir"], "/data");
        assert_eq!(context["timeoutMs"].as_f64(), Some(TIMEOUT_MS));
        assert_eq!(context["idleTimeoutMs"].as_f64(), Some(IDLE_TIMEOUT_MS));
        assert_eq!(context["orchestratorAutoCompactTokens"].as_f64(), Some(ORCHESTRATOR_TOKENS));
        let context = ask(
            r#"{"timeout":60,"idleTimeout":5,"defaultProvider":"codex",
                "codex":{"enabled":true,"baseUrl":" http://localhost:1 ","backgroundCompaction":true},
                "dangerousCommandGuard":{"enabled":false},"plugins":{"enabled":true}}"#,
            json!({}),
        )
        .await;
        assert_eq!(context["provider"], "codex");
        assert_eq!(context["timeoutMs"].as_f64(), Some(60_000.0));
        assert_eq!(context["idleTimeoutMs"].as_f64(), Some(5_000.0));
        assert_eq!(context["codexBaseUrl"], "http://localhost:1");
        assert_eq!(context["codexBackgroundCompaction"], true);
        assert_eq!(context["guardCommands"], false);
        assert_eq!(context["pluginsEnabled"], true);
    }

    #[tokio::test]
    async fn says_why_a_turn_cannot_run() {
        let off = r#"{"claude":{"enabled":false}}"#;
        let claude = ask(off, json!({ "provider": "claude" })).await;
        let error = claude["error"].as_str().unwrap();
        assert!(error.starts_with("Claude provider is currently disabled."), "{error}");
        let images = ask("{}", json!({ "images": [] })).await;
        assert_eq!(images["error"], failure_text("storage"));
        let sandbox = ask(off, json!({ "repoId": "sandbox-1" })).await;
        let error = "Could not prepare this chat's sandbox: the chat database is not open";
        assert_eq!(sandbox["error"], error);
    }
}
