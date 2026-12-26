//! What [`crate::dreams`] asks Node, when no Node server runs (`without_node`):
//! whether dreams are on (`dreams-enabled`), which repos may dream and how
//! often to look (`dreams-idle`), queueing the dream of a repo that is idle or
//! that a person runs (`dreams-enqueue`), picking the provider of one that
//! names none (`queue-new-dream`), and each change of a run (`dream-run-changed`), which
//! its hidden task group follows. Node's answers are coc's
//! `server/dreams/front-registration.ts`, `server/routes/dream-wiring.ts` and
//! `server/task-groups/feature-sync.ts`.

use std::sync::Arc;

use coc_native_core::agent_rules::models;
use coc_native_core::dreams::run::DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::preferences::{read_repo_preferences, ToolPolicy, Val};
use coc_native_core::queue_ops::create::provider as known_provider;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::store::task_group::{link_child, ChildLink};
use coc_native_core::store::task_group_domain::{now_iso, upsert_group_json};
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::text;
use crate::live_config::LiveConfig;
use crate::own_changes::OwnChanges;
use crate::own_providers::OwnProviders;
use crate::own_queues::OwnQueues;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::stores::Stores;

/// The kind of a dream's task, and of its group.
pub(crate) const DREAM_RUN: &str = "dream-run";
const GROUP_TYPE: &str = "dream";

pub struct OwnDreams {
    chats: ChatDatabase,
    settings: LiveConfig,
    queues: OwnQueues,
    providers: Arc<OwnProviders>,
    changes: Arc<OwnChanges>,
    data_dir: String,
}

impl OwnDreams {
    /// `None` unless this process owns the queues.
    pub fn new(
        stores: &Stores,
        queues: Option<OwnQueues>,
        providers: Arc<OwnProviders>,
        changes: Arc<OwnChanges>,
        data_dir: &str,
    ) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            settings: stores.settings.clone()?,
            queues: queues?,
            providers,
            changes,
            data_dir: data_dir.to_owned(),
        })
    }

    /// The answer to the query `name`; `None` for one that isn't about dreams.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "dreams-enabled" => self.dreams().map(|dreams| json!(on(&dreams))),
            "dreams-idle" => self.idle().await,
            "dreams-enqueue" => match body["repo"].as_str() {
                Some(repo) => {
                    let manual = body["manual"] == true;
                    match self.enqueue(repo, manual).await {
                        // The person who asked reads why.
                        Err(why) if manual => Ok(json!({ "error": why })),
                        queued => queued.map(|id| json!({ "id": id })),
                    }
                }
                None => return None,
            },
            // A refusal is for whoever asked for the dream.
            "queue-new-dream" => {
                let mut task = Js::parse(body["task"].as_str()?)?;
                Ok(match self.choose(&mut task).await {
                    Ok(()) => json!({ "task": task.stringify()? }),
                    Err(why) => json!({ "refused": why }),
                })
            }
            "dream-run-changed" => self.run_changed(&body["run"]).await.map(|()| json!({})),
            _ => return None,
        })
    }

    /// The `dreams` settings as they are now.
    fn dreams(&self) -> Result<Js, String> {
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        Ok(config.prop("dreams"))
    }

    /// Which repos to look at, and when to ask again.
    async fn idle(&self) -> Result<Value, String> {
        let dreams = self.dreams()?;
        let repos = match on(&dreams) {
            true => self.repos().await?,
            false => Vec::new(),
        };
        let number = |key| match dreams.prop(key) {
            Js::Num(number) => json!(number),
            _ => Value::Null,
        };
        Ok(json!({
            "intervalMs": number("idleCheckIntervalMs"),
            "minIdleMs": number("minIdleMs"),
            "repos": repos,
        }))
    }

    /// The repos with dreams on.
    async fn repos(&self) -> Result<Vec<String>, String> {
        let read = |database: &Database| get_workspaces_json(database);
        let stored = self.chats.transaction(read).await?;
        let Some(Js::Arr(all)) = Js::parse(&stored) else {
            return Err("the stored repos are not a list".into());
        };
        let ids = all.iter().map(|workspace| text(workspace, "id").to_owned());
        Ok(ids.filter(|id| self.repo_on(id)).collect())
    }

    /// Whether `repo`'s own preferences let it dream.
    fn repo_on(&self, repo: &str) -> bool {
        let file = repo_data_path(&self.data_dir, repo, "preferences.json");
        let preferences = read_repo_preferences(&file, &ToolPolicy::current());
        let enabled = preferences.get("dreams").and_then(|dreams| dreams.get("enabled"));
        matches!(enabled, Some(Val::Bool(true)))
    }

    /// Queue a dream because `repo` is idle, or a person asked for it
    /// (`manual`); the task's id.
    async fn enqueue(&self, repo: &str, manual: bool) -> Result<String, String> {
        if !self.repo_on(repo) {
            return Err(format!("Dreaming is not enabled for workspace '{repo}'"));
        }
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let auto = self.settings.feature("autoAgentProviderRouting");
        let mut task = dream_task(repo, manual, &config);
        if auto && known_provider(&task.prop("payload").prop("provider")).is_none() {
            self.choose(&mut task).await?;
        }
        let default = config.prop("defaultProvider");
        prepare_dream(&mut task, known_provider(&default).unwrap_or("copilot"))?;
        let id = self.queues.add(task).await??;
        self.changes.tell("chat-changed", &json!({ "chatId": format!("{QUEUE_PREFIX}{id}") }));
        Ok(id)
    }

    /// Give the task of a dream the provider that CoC picks for it.
    async fn choose(&self, task: &mut Js) -> Result<(), String> {
        let mut payload = task.prop("payload");
        self.providers.choose(&mut payload).await?;
        task.set("payload", payload);
        Ok(())
    }

    /// Bring the run's hidden task group up to `run` (coc's `syncDreamRunToTaskGroup`).
    async fn run_changed(&self, run: &Value) -> Result<(), String> {
        let given = |key: &str| run[key].as_str().unwrap_or_default().to_owned();
        let (workspace, group) = (given("workspaceId"), given("id"));
        if workspace.is_empty() || group.is_empty() {
            return Err("a dream run needs its id and its workspace".into());
        }
        let status = match run["status"].as_str() {
            Some("running") => "running",
            Some("completed") => "completed",
            _ => "failed",
        };
        // In the order of coc's keys, which the stored text keeps.
        let of = |key: &str| Js::from_value(&run[key]);
        let mut extra = vec![
            ("detailStatus", of("status")),
            ("trigger", of("trigger")),
            (
                "candidateCount",
                Js::Num(run["candidateCardIds"].as_array().map_or(0, Vec::len) as f64),
            ),
        ];
        if run["error"].as_str().is_some_and(|error| !error.is_empty()) {
            extra.push(("error", of("error")));
        }
        let now = now_iso();
        let ended = ["completedAt", "failedAt"].into_iter().map(of).find(|at| !at.is_nullish());
        let started = Some(of("startedAt")).filter(|at| !at.is_nullish());
        let record = Js::obj(vec![
            ("groupId", Js::str(&*group)),
            ("workspaceId", Js::str(&*workspace)),
            ("type", Js::str(GROUP_TYPE)),
            ("title", Js::Str(format!("Dream run ({})", given("trigger")))),
            ("status", Js::str(status)),
            ("hidden", Js::Bool(true)),
            ("createdAt", started.unwrap_or_else(|| Js::str(&*now))),
            ("updatedAt", Js::str(&*now)),
            ("completedAt", ended.unwrap_or(Js::Undef)),
            ("extra", Js::obj(extra)),
        ])
        .stringify()
        .unwrap_or_default();
        let links: Vec<ChildLink> =
            [("analyzer", "analyzerProcessId", 1), ("critic", "criticProcessId", 2)]
                .into_iter()
                .filter_map(|(role, key, index)| {
                    let chat = run[key].as_str().filter(|chat| !chat.is_empty())?;
                    Some(ChildLink {
                        role: role.to_owned(),
                        process_id: Some(chat.to_owned()),
                        member_index: Some(index),
                        linked_at: now.clone(),
                        ..ChildLink::default()
                    })
                })
                .collect();
        let write = move |database: &Database| {
            upsert_group_json(database, &record)?;
            for link in &links {
                link_child(database, &workspace, &group, link)?;
            }
            Ok(())
        };
        self.chats.transaction(write).await
    }
}

fn on(dreams: &Js) -> bool {
    dreams.prop("enabled") == Js::Bool(true)
}

/// The task of a dream, `manual` or an idle one, with the dream settings for its options (coc's
/// `buildDreamRunTask`), for [`prepare_dream`].
fn dream_task(repo: &str, manual: bool, config: &Js) -> Js {
    let (trigger, priority, name) = match manual {
        true => ("manual", "normal", "Dream Run: Manual"),
        false => ("idle", "low", "Dream Run: Idle"),
    };
    let dreams = config.prop("dreams");
    let set = |key: &str| match dreams.prop(key) {
        Js::Undef | Js::Null => None,
        value => Some(value),
    };
    let named = |key| set(key).filter(Js::truthy);
    let timeout = set("timeoutMs").unwrap_or(Js::Num(DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS));
    let mut payload = vec![
        ("kind", Js::str(DREAM_RUN)),
        ("workspaceId", Js::str(repo)),
        ("trigger", Js::str(trigger)),
    ];
    for key in ["provider", "model"] {
        if let Some(value) = named(key) {
            payload.push((key, value));
        }
    }
    for key in ["confidenceThreshold", "maxCandidates", "conversationLimit", "minIdleMs"] {
        if let Some(value) = set(key) {
            payload.push((key, value));
        }
    }
    payload.push(("timeoutMs", timeout.clone()));
    let mut asked = Vec::new();
    if let Some(model) = named("model") {
        asked.push(("model", model));
    }
    asked.push(("timeoutMs", timeout));
    // A model of the dream settings with no agent of its own is a default.
    if named("model").is_some() && named("provider").is_none() {
        asked.push(("modelIsDefault", Js::Bool(true)));
    }
    Js::obj(vec![
        ("type", Js::str(DREAM_RUN)),
        ("priority", Js::str(priority)),
        ("repoId", Js::str(js_trim(repo))),
        ("payload", Js::obj(payload)),
        ("config", Js::obj(asked)),
        ("displayName", Js::str(name)),
    ])
}

/// Give a new dream's task its provider, `default` if it names none, and the
/// model that provider has, as coc's `resolveDreamRunProviderForTask` does.
pub(crate) fn prepare_dream(task: &mut Js, default: &str) -> Result<(), String> {
    let mut payload = task.prop("payload");
    let provider = match known_provider(&payload.prop("provider")) {
        Some(provider) => provider.to_owned(),
        None => {
            payload.set("provider", Js::str(default));
            default.to_owned()
        }
    };
    let mut asked = task.prop("config");
    let given =
        |value: Js| matches!(&value, Js::Str(text) if !text.trim().is_empty()).then_some(value);
    let raw = given(asked.prop("model")).or_else(|| given(payload.prop("model")));
    if let Some(raw) = raw {
        let resolve = match asked.prop("modelIsDefault") == Js::Bool(true) {
            true => models::resolve_for_provider,
            false => models::resolve_chosen,
        };
        let resolved = resolve(&Js::str(&*provider), &raw)?;
        match resolved.prop("model") {
            model @ Js::Str(_) => {
                asked.set("model", model.clone());
                payload.set("model", model);
            }
            _ => {
                asked.remove("model");
                payload.remove("model");
            }
        }
    }
    task.set("config", asked);
    task.set("payload", payload);
    Ok(())
}

#[cfg(test)]
mod model_tests {
    use super::*;

    fn dream(provider: &str, config: &str) -> Js {
        let task = format!(
            r#"{{"payload":{{"kind":"dream-run","provider":"{provider}"}},"config":{config}}}"#
        );
        Js::parse(&task).unwrap()
    }

    #[test]
    fn a_chosen_dream_model_the_agent_cannot_run_is_refused_for_each_agent() {
        for (provider, agent, model) in [
            ("claude", "Claude", "no-such-model-xyz"),
            ("codex", "Codex", "claude-sonnet-4.6"),
            ("copilot", "Copilot", "claude-provider-default"),
        ] {
            let mut task = dream(provider, &format!(r#"{{"model":"{model}"}}"#));
            let refused = prepare_dream(&mut task, "copilot").unwrap_err();
            assert_eq!(
                refused,
                format!("The model {model} can't be used with {agent}. Pick one of {agent}'s models, or leave the model out.")
            );
        }
    }

    #[test]
    fn a_default_dream_model_the_agent_cannot_run_is_dropped() {
        let mut task = dream("codex", r#"{"model":"claude-sonnet-4.6","modelIsDefault":true}"#);
        prepare_dream(&mut task, "copilot").unwrap();
        assert!(task.prop("config").prop("model").is_nullish());
        assert!(task.prop("payload").prop("model").is_nullish());
    }

    #[test]
    fn a_dream_model_of_the_right_family_stays() {
        let mut task = dream("claude", r#"{"model":"claude-something-new"}"#);
        prepare_dream(&mut task, "copilot").unwrap();
        assert_eq!(task.prop("payload").prop("model"), Js::str("claude-something-new"));
    }
}
