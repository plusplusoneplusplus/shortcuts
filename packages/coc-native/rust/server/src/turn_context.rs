//! What a turn's settings start from when no Node server runs
//! (`without_node`): the answer to the query `turn-context` of
//! [`crate::turn_settings`], as coc's `server/executors/front-turns.ts` gives it
//! for a chat in a repo of this computer.

use coc_base::workspace::{translate_for_execution, ExecutionContext, Host};
use coc_native_core::executors::chat_image::{
    failure_text_json, is_image_attachment, AttachmentRef,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use serde_json::{json, Value};

use crate::live_config::LiveConfig;
use crate::turn_end::to_value;

/// How long a turn may take, and be silent, unless the settings say otherwise.
const TIMEOUT_MS: f64 = 8.0 * 3_600_000.0;
const IDLE_TIMEOUT_MS: f64 = 3_600_000.0;
/// `chat.orchestratorAutoCompactTokens`, unless the settings say otherwise.
const ORCHESTRATOR_TOKENS: f64 = 100_000.0;

/// The answer; `None` for a body that is no such query. Why the turn can't run
/// goes to the user as it is, so it is part of the answer.
pub fn answer(
    settings: &LiveConfig,
    data_dir: &str,
    body: &Value,
) -> Result<Option<Value>, String> {
    let (Some(repo), Some(folder)) = (body["repoId"].as_str(), body["folder"].as_str()) else {
        return Ok(None);
    };
    let config = settings.snapshot().ok_or("the settings are not open")?.config;
    let context = context(&config, data_dir, (repo, folder), body);
    Ok(Some(context.unwrap_or_else(|error| json!({ "error": error }))))
}

fn context(
    config: &Js,
    data_dir: &str,
    (repo, folder): (&str, &str),
    body: &Value,
) -> Result<Value, String> {
    let missing = |what| Err(format!("this CoC server runs without Node, which {what} still need"));
    if repo.starts_with("sandbox-") || is_group_id(repo) {
        return missing("the chats of projects and sandboxes");
    }
    if !body["left"].is_null() {
        return missing("project chats that change their provider");
    }
    if !body["images"].is_null() {
        return missing("images from a chat app");
    }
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
    check_images(body, folder)?;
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
            let texts: Value = serde_json::from_str(&failure_text_json()).unwrap_or_default();
            return Err(texts["wsl"].as_str().unwrap_or_default().to_owned());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(config: &str, body: Value) -> Value {
        let settings = LiveConfig::default();
        settings.open("/nowhere/config.yaml", Js::parse(config)).unwrap();
        let mut whole =
            json!({ "repoId": "ws", "folder": "/repo", "provider": "", "attachments": [] });
        whole.as_object_mut().unwrap().extend(body.as_object().unwrap().clone());
        answer(&settings, "/data", &whole).unwrap().unwrap()
    }

    #[test]
    fn a_turn_starts_from_the_settings() {
        let context = ask("{}", json!({}));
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
        );
        assert_eq!(context["provider"], "codex");
        assert_eq!(context["timeoutMs"].as_f64(), Some(60_000.0));
        assert_eq!(context["idleTimeoutMs"].as_f64(), Some(5_000.0));
        assert_eq!(context["codexBaseUrl"], "http://localhost:1");
        assert_eq!(context["codexBackgroundCompaction"], true);
        assert_eq!(context["guardCommands"], false);
        assert_eq!(context["pluginsEnabled"], true);
    }

    #[test]
    fn says_why_a_turn_cannot_run() {
        let off = r#"{"claude":{"enabled":false}}"#;
        let error = |body| ask(off, body)["error"].as_str().unwrap().to_owned();
        assert!(error(json!({ "provider": "claude" }))
            .starts_with("Claude provider is currently disabled."));
        assert!(error(json!({ "repoId": "sandbox-1" })).contains("projects and sandboxes"));
        assert!(error(json!({ "images": [] })).contains("images from a chat app"));
        assert!(error(json!({ "left": "codex" })).contains("change their provider"));
    }
}
