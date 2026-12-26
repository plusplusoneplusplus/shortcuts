//! What the services behind the settings, pull request, terminal and editor
//! pages ask when no Node server runs ([`crate::own_answers`]): the settings
//! that hold now, where a repo is and which account and cache it uses, and what
//! this computer has. Node's words for them are in coc's
//! `server/rpc/extension-context.ts`, `server/repos/front-registration.ts`,
//! `server/git/front-registration.ts`, `server/terminal/front-terminals.ts`,
//! `server/voice/front-voice.ts` and
//! `server/language-servers/front-language-servers.ts`. The agent providers are
//! in [`crate::own_providers`].
//!
//! On purpose unlike Node: whether terminals and timers are on is read for each
//! question, so a changed setting needs no restart.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_git::resolve_canonical_origin;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_workspaces_json;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::credentials::{AccountScope, TokenStoreScope};
use crate::live_config::LiveConfig;
use crate::own_skills::skill_settings;
use crate::services::pull_request_state::{remote_of, Remotes};
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_service::blocking;
use crate::services::Answer;
use crate::stores::Stores;
use crate::turn_end::to_value;

pub struct OwnPages {
    settings: LiveConfig,
    chats: ChatDatabase,
    data_dir: String,
    config_file: String,
    /// The coc package's `dist`.
    dist: PathBuf,
    /// Runs the language servers that are JavaScript.
    node: OnceLock<String>,
    remotes: Arc<Remotes>,
}

impl OwnPages {
    /// `None` when the settings or the repos are left to Node.
    pub fn new(
        stores: &Stores,
        (data_dir, config_file): (String, String),
        dist: &Path,
    ) -> Option<Self> {
        Some(Self {
            settings: stores.settings.clone()?,
            chats: stores.chats.clone()?,
            data_dir,
            config_file,
            dist: dist.to_owned(),
            node: OnceLock::new(),
            remotes: Arc::default(),
        })
    }

    /// The Node program that runs JavaScript language servers.
    pub fn runs_with(&self, node: &OsStr) {
        let _ = self.node.set(node.to_string_lossy().into_owned());
    }

    /// `None` for a question that is not about these pages.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        Some(match name {
            "extension-context" => self.extensions(repo_id(body)?).await,
            "pull-request-scope" => self.pull_requests(repo_id(body)?).await,
            // The watch shows why its repo can't be read.
            "pr-watch-repo" => {
                let origin = body["originId"].as_str()?;
                let repo = self.watched(body["workspaceId"].as_str()?, origin).await;
                Ok(repo.unwrap_or_else(|error| json!({ "error": error })))
            }
            "git-worktrees" => self.config().map(|config| {
                let on = is_on(&config, "features", "gitWorktreeExecution");
                json!({ "enabled": on, "dataDir": self.data_dir })
            }),
            "terminal-context" => self.terminals(repo_id(body)?).await,
            "voice-context" => self.config().map(|config| {
                let voice = Some(config.prop("voice")).filter(Js::truthy);
                let voice = voice.map_or_else(|| json!({}), |voice| to_value(&voice));
                json!({ "dataDir": self.data_dir, "config": voice })
            }),
            "language-server-context" => self.language_servers(repo_id(body)?, body).await,
            _ => return None,
        })
    }

    fn config(&self) -> Result<Js, String> {
        Ok(self.settings.snapshot().ok_or("the settings are not open here")?.config)
    }

    /// The record of the repo `id`, and what `work` makes of it.
    async fn repo<T: Send + 'static>(
        &self,
        id: &str,
        work: impl FnOnce(&Database, Js) -> Result<T, String> + Send + 'static,
    ) -> Result<Option<T>, String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let id = Js::str(id);
        blocking(move || {
            let all = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            let Some(Js::Arr(all)) = Js::parse(&all) else {
                return Err("the stored repos cannot be read".to_owned());
            };
            let found = all.into_iter().find(|repo| repo.prop("id") == id);
            found.map(|repo| work(&database, repo)).transpose()
        })
        .await
    }

    async fn root(&self, id: &str) -> Result<Option<String>, String> {
        self.repo(id, |_, repo| Ok(repo.prop("rootPath").js_string())).await
    }

    async fn extensions(&self, id: &str) -> Result<Value, String> {
        let config = self.config()?;
        let on = |part, name| is_on(&config, part, name);
        let folders = skill_settings(&self.config_file);
        Ok(json!({
            "dataDir": self.data_dir,
            "tokenStore": token_store(&self.data_dir)?,
            "cwd": std::env::current_dir().unwrap_or_default(),
            "home": coc_base::paths::home_dir().unwrap_or_default(),
            "repoFound": self.root(id).await?.is_some(),
            "pluginsEnabled": on("plugins", "enabled"),
            "autoDetect": folders.prop("autoDetectDefaultFolders") != Js::Bool(false),
            "toolFlags": {
                "cronEnabled": on("cron", "enabled"),
                "canvasExtensionsEnabled": on("canvasExtensions", "enabled"),
                "kustoEnabled": on("kusto", "enabled"),
                "browserControlEnabled": on("browserControl", "enabled"),
                "llmToolSystemOneEnabled": on("LLMToolSystemOne", "enabled"),
                "chatPadEnabled": on("features", "chatPad"),
            },
            "conversationRetrievalAvailable": true,
        }))
    }

    /// Null for an unknown repo.
    async fn pull_requests(&self, id: &str) -> Result<Value, String> {
        let (data_dir, repo_id) = (self.data_dir.clone(), id.to_owned());
        let remotes = self.remotes.clone();
        let scope = self.repo(id, move |database, repo| {
            let remote_url = remote_of(database, &remotes, &repo).map_err(message)?;
            pull_request_scope(&data_dir, repo_id, remote_url, &repo.prop("rootPath"))
        });
        Ok(scope.await?.unwrap_or_default())
    }

    /// `pr-watch-repo`: the repo `origin` of a watch's workspace. A sandbox's
    /// workspace is no repo, so its own repo of that origin is meant.
    async fn watched(&self, workspace: &str, origin: &str) -> Result<Value, String> {
        let (scope, name) = match workspace.strip_prefix("sandbox-") {
            None => (self.pull_requests(workspace).await?, workspace.to_owned()),
            Some(sandbox) => {
                let database = self.chats.get().ok_or("the chat database is not open")?;
                let (sandbox, wanted) = (sandbox.to_owned(), Js::str(origin));
                let record = blocking(move || sandbox_record(&database, &sandbox)).await?;
                let args = Js::obj(vec![("record", record), ("originId", wanted)]);
                let repo = rule("pullRequests.repoInfo", args)?;
                if repo.is_nullish() {
                    return Err(format!(
                        "Sandbox workspace {workspace} has no repo for origin {origin}"
                    ));
                }
                let (id, url) = (workspace.to_owned(), repo.prop("remoteUrl").js_string());
                let scope = pull_request_scope(&self.data_dir, id, url, &repo.prop("localPath"))?;
                (scope, repo.prop("name").js_string())
            }
        };
        let Some(found) = scope["storageOriginId"].as_str() else {
            return Err(format!("Repo {workspace} not found"));
        };
        if found != origin {
            return Err(format!("Repo {name} resolves to origin {found}, not {origin}"));
        }
        Ok(json!({ "repoId": workspace, "scope": scope }))
    }

    /// No `rootPath` for an unknown repo.
    async fn terminals(&self, id: &str) -> Result<Value, String> {
        Ok(json!({
            "enabled": is_on(&self.config()?, "terminal", "enabled"),
            "dataDir": self.data_dir,
            "rootPath": self.root(id).await?,
        }))
    }

    async fn language_servers(&self, id: &str, body: &Value) -> Result<Value, String> {
        let limits = self.config()?.prop("languageServers");
        let node = self.node.get().ok_or("the CoC server is still starting")?;
        let shipped = body["bundled"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let bundled: serde_json::Map<String, Value> = shipped
            .filter_map(|name| Some((name.to_owned(), json!(installed(&self.dist, name)?))))
            .collect();
        Ok(json!({
            "dataDir": self.data_dir,
            "facts": {
                "nodePath": node,
                "homeDir": coc_base::paths::home_dir().unwrap_or_default(),
                "symbolsBinary": symbols_server(),
                "bundled": bundled,
            },
            "rootPath": self.root(id).await?,
            "maxSessions": to_value(&limits.prop("maxSessions")),
            "maxSessionsPerWorkspace": to_value(&limits.prop("maxSessionsPerWorkspace")),
        }))
    }
}

/// Of the repo `id`, for `services::pull_request_actions`.
fn pull_request_scope(
    data_dir: &str,
    id: String,
    remote_url: String,
    folder: &Js,
) -> Result<Value, String> {
    let origin = resolve_canonical_origin(Some(&remote_url), Some(&id));
    let origin = origin.map_err(|error| error.to_string())?.origin_id;
    let context = Some(AccountContext { remote_url, repo_id: Some(id), project_id: None });
    let token_store = token_store(data_dir)?;
    let mut scope = json!(AccountScope { data_dir: data_dir.into(), token_store, context });
    scope["localPath"] = json!(folder.js_string());
    scope["storageOriginId"] = json!(origin);
    Ok(scope)
}

fn repo_id(body: &Value) -> Option<&str> {
    body["repoId"].as_str()
}

fn is_on(config: &Js, part: &str, name: &str) -> bool {
    config.prop(part).prop(name) == Js::Bool(true)
}

fn message(answer: Answer) -> String {
    match answer {
        Answer::Error(error) => error.message,
        _ => "the repo's remote is not known".to_owned(),
    }
}

pub(crate) fn token_store(data_dir: &str) -> Result<TokenStoreScope, String> {
    TokenStoreScope::of(Path::new(data_dir))
        .map_err(|error| format!("cannot open where the GitHub tokens are: {error}"))
}

/// `file` in the nearest `node_modules` above `dist` that has it.
pub(crate) fn installed(dist: &Path, file: &str) -> Option<PathBuf> {
    let places = dist.ancestors().map(|dir| dir.join("node_modules").join(file));
    places.into_iter().find(|place| place.is_file())
}

/// The bundled `coc-symbols-lsp`, which is built and shipped beside this
/// program under a name like its own.
fn symbols_server() -> Option<PathBuf> {
    let named = std::env::var_os("COC_SYMBOLS_LSP_PATH").filter(|path| !path.is_empty());
    let file = match named {
        Some(path) => PathBuf::from(path),
        None => {
            let program = coc_base::paths::real_entry(&std::env::current_exe().ok()?);
            let name = program.file_name()?.to_str()?;
            // It is `coc` in a server archive.
            let name = name.strip_prefix("coc-server").or_else(|| name.strip_prefix("coc"))?;
            program.with_file_name(format!("coc-symbols-lsp{name}"))
        }
    };
    file.is_file().then_some(file)
}
