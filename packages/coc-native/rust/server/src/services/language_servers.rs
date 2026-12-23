//! ExtensionService's language server calls: a repo's configuration with the
//! presets layered in, one-click installs, and its live sessions.
//!
//! The configuration file, its rules and the installs are `coc_native_core`'s,
//! which Node runs through the addon. Node writes the file too, under the same
//! file lock. The sessions run here (`crate::language_servers`) when this front
//! owns them, and else in the Node process, behind its WebSocket: its
//! `language-servers` query lists and restarts them, and its
//! `language-servers-changed` event makes it replace those whose definition
//! changed.


use coc_api::json::Struct;
use coc_api::v1::{
    GetLanguageServersRequest, GetLanguageServersResponse, InstallLanguageServerRequest,
    InstallLanguageServerResponse, LanguageServerFieldError, LanguageServerRejection,
    LanguageServerSession, LanguageServerWarning, LanguageServers, RetryLanguageServerRequest,
    RetryLanguageServerResponse, UpdateLanguageServersRequest, UpdateLanguageServersResponse,
};
use coc_native_core::language_servers::config::{ConfigRead, ConfigWrite};
use coc_native_core::language_servers::config_store::{
    config_response, read_config, write_config, ConfigParts,
};
use coc_native_core::language_servers::host::HostFacts;
use coc_native_core::language_servers::install::{install, INSTALL_TIMEOUT};
use coc_native_core::language_servers::OrderedObject;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::value::{to_raw_value, RawValue};
use serde_json::{json, Value};

use super::git_service::{invalid, time};
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_messages::values::text;
use crate::json::{json_struct, struct_json};
use crate::language_servers::LanguageServers as OwnServers;
use crate::rpc::{self, Upstream};

pub fn register(registry: &mut Registry, own: Option<&OwnServers>, node: &Upstream) {
    if let Some(own) = own {
        own.accept(registry);
    }
    let source = Source { node: node.clone(), own: own.cloned() };
    let get_source = source.clone();
    registry.register_unary("coc.v1.ExtensionService/GetLanguageServers", move |req| {
        get(get_source.clone(), req)
    });
    let update_source = source.clone();
    registry.register_unary("coc.v1.ExtensionService/UpdateLanguageServers", move |req| {
        update(update_source.clone(), req)
    });
    let install_source = source.clone();
    registry.register_unary("coc.v1.ExtensionService/InstallLanguageServer", move |req| {
        install_one(install_source.clone(), req)
    });
    registry.register_unary("coc.v1.ExtensionService/RetryLanguageServer", move |req| {
        retry(source.clone(), req)
    });
}

// ── The sessions ───────────────────────────────────────────────────────────

/// A repo's sessions, and what Node knows of this machine: its
/// `language-servers` answer (coc's
/// `server/language-servers/front-registration.ts`) while it runs them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Live {
    data_dir: String,
    facts: HostFacts,
    /// The repo's sessions, or `None` while no language server can run.
    sessions: Option<Vec<Value>>,
    /// Whether the session to restart was the repo's.
    #[serde(default)]
    retried: bool,
}

/// Who runs the language servers.
#[derive(Clone)]
struct Source {
    node: Upstream,
    own: Option<OwnServers>,
}

impl Source {
    async fn ask(&self, repo_id: &str) -> Result<Live, Answer> {
        match &self.own {
            Some(own) => Self::own(own, repo_id, false).await,
            None => self.query(json!({ "repoId": repo_id })).await,
        }
    }

    /// Restarts a session and waits until it runs or fails.
    async fn retry(&self, repo_id: &str, session_id: &str) -> Result<Live, Answer> {
        let Some(own) = &self.own else {
            return self.query(json!({ "repoId": repo_id, "retry": session_id })).await;
        };
        let retried = own.retry(repo_id, session_id).await;
        let retried = retried.map_err(|error| failed("restarting the language server", error))?;
        Self::own(own, repo_id, retried).await
    }

    /// Replaces the sessions whose definition changed. The old processes may
    /// take seconds to stop; nobody waits for them.
    async fn changed(&self, repo_id: &str) {
        match &self.own {
            Some(own) => drop(tokio::spawn(own.config_changed(repo_id))),
            None => {
                let body = json!({ "repoId": repo_id });
                rpc::send_event(&self.node, "language-servers-changed", &body).await;
            }
        }
    }

    async fn own(own: &OwnServers, repo_id: &str, retried: bool) -> Result<Live, Answer> {
        let asked = own.context(repo_id).await;
        let context =
            asked.map_err(|error| node_query_failed("asking Node about the repo", error))?;
        let states = own.states(repo_id).await;
        let sessions = states.map_err(|error| failed("listing the language servers", error))?;
        let (data_dir, facts) = (context.data_dir, context.facts);
        Ok(Live { data_dir, facts, sessions: Some(sessions), retried })
    }

    async fn query(&self, body: Value) -> Result<Live, Answer> {
        let answer = rpc::slow_query(&self.node, "language-servers", &body).await;
        let answer =
            answer.map_err(|error| node_query_failed("asking Node for the sessions", error))?;
        serde_json::from_value(answer)
            .map_err(|error| failed("reading Node's language server sessions", error))
    }
}

impl Live {
    /// What settings show for the repo.
    async fn language_servers(self, repo_id: &str) -> Result<LanguageServers, Answer> {
        let repo_id = repo_id.to_owned();
        blocking(move || {
            let sessions = Value::from(self.sessions.unwrap_or_default()).to_string();
            let sessions = Json::parse(&sessions).unwrap_or(Json::Null);
            let context = self.facts.context(&self.data_dir, Some(&repo_id), None);
            config_response(&self.data_dir, &repo_id, &sessions, &context, &self.facts)
        })
        .await
        .map(|response| message(&Js::parse(&response).unwrap_or(Js::Null)))
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Answer> {
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|error| failed("reading the language servers", error))
}

/// Runs a change to its end, also when the client goes away.
async fn finish<T: Send + 'static>(
    change: impl std::future::Future<Output = Result<T, Answer>> + Send + 'static,
) -> Result<T, Answer> {
    let done = tokio::spawn(change).await;
    done.unwrap_or_else(|error| Err(failed("changing the language servers", error)))
}

// ── Methods ─────────────────────────────────────────────────────────────────

fn required(repo_id: &str) -> Result<(), Answer> {
    if repo_id.is_empty() {
        return Err(invalid("repo_id is required"));
    }
    Ok(())
}

async fn get(
    source: Source,
    req: GetLanguageServersRequest,
) -> Result<GetLanguageServersResponse, Answer> {
    required(&req.repo_id)?;
    let shown = source.ask(&req.repo_id).await?.language_servers(&req.repo_id).await?;
    Ok(GetLanguageServersResponse { language_servers: Some(shown) })
}

async fn update(
    source: Source,
    req: UpdateLanguageServersRequest,
) -> Result<UpdateLanguageServersResponse, Answer> {
    let paths = req.update_mask.unwrap_or_default().paths;
    let unknown: Vec<&str> = paths
        .iter()
        .map(String::as_str)
        .filter(|path| !["definitions", "search_paths", "disabled"].contains(path))
        .collect();
    if !unknown.is_empty() {
        return Err(invalid(&format!("cannot update {}", unknown.join(", "))));
    }
    required(&req.repo_id)?;
    let sent = req.language_servers.unwrap_or_default();
    let named = |path: &str| paths.is_empty() || paths.iter().any(|named| named == path);
    let definitions = Js::Arr(sent.definitions.iter().map(struct_json).collect()).stringify();
    let raw = |text: String| {
        RawValue::from_string(text).map_err(|error| failed("reading the definitions", error))
    };
    let list = |items: &[String]| {
        to_raw_value(items).map_err(|error| failed("reading the language servers", error))
    };
    let definitions = raw(definitions.unwrap_or_default())?;
    let (search_paths, disabled) = (list(&sent.search_paths)?, list(&sent.disabled)?);
    let (has_definitions, has_search_paths, has_disabled) =
        (named("definitions"), named("search_paths"), named("disabled"));
    let (repo_id, keep_omitted) = (req.repo_id, !paths.is_empty());
    let shown = finish(async move {
        let data_dir = source.ask(&repo_id).await?.data_dir;
        let id = repo_id.clone();
        let saved = blocking(move || {
            let parts = ConfigParts {
                definitions: has_definitions.then_some(&*definitions),
                search_paths: has_search_paths.then_some(&*search_paths),
                disabled: has_disabled.then_some(&*disabled),
            };
            match write_config(&data_dir, &id, parts, keep_omitted) {
                Ok(ConfigWrite::Ok { .. }) => Ok(()),
                Ok(ConfigWrite::Invalid { errors, .. }) => {
                    let errors = errors.into_iter().map(|error| LanguageServerFieldError {
                        field: error.field,
                        message: error.message,
                    });
                    Err(rejection(errors.collect(), read_config(&data_dir, &id)))
                }
                Err(error) => Err(failed("saving the language servers", error)),
            }
        });
        saved.await??;
        source.changed(&repo_id).await;
        source.ask(&repo_id).await?.language_servers(&repo_id).await
    });
    Ok(UpdateLanguageServersResponse { language_servers: Some(shown.await?) })
}

/// A refused write, with the configuration still on disk.
fn rejection(errors: Vec<LanguageServerFieldError>, stored: ConfigRead) -> Answer {
    let object = |definition: &OrderedObject| {
        let text = serde_json::to_string(definition).unwrap_or_default();
        Js::parse(&text).map_or_else(Struct::default, |definition| json_struct(&definition))
    };
    let detail = LanguageServerRejection {
        errors,
        definitions: stored.value.definitions.iter().map(object).collect(),
        search_paths: stored.value.search_paths,
        disabled: stored.value.disabled,
    };
    ConnectError::new(Code::InvalidArgument, "Invalid language-server configuration")
        .with_detail(&detail)
        .into()
}

async fn install_one(
    source: Source,
    req: InstallLanguageServerRequest,
) -> Result<InstallLanguageServerResponse, Answer> {
    required(&req.repo_id)?;
    if req.definition_id.is_empty() {
        return Err(invalid("definitionId is required"));
    }
    let (repo_id, definition_id) = (req.repo_id, req.definition_id);
    let shown = finish(async move {
        let live = source.ask(&repo_id).await?;
        let (data_dir, facts) = (live.data_dir.clone(), live.facts.clone());
        let shown = live.language_servers(&repo_id).await?;
        if !shown.installable.contains(&definition_id) {
            return Err(invalid("CoC cannot install this language server on this machine"));
        }
        let context = facts.context(&data_dir, None, None);
        let installed = install(data_dir, definition_id.clone(), context, facts, INSTALL_TIMEOUT);
        let failure = |message| Err(ConnectError::new(Code::Internal, message).into());
        match installed.await {
            Ok(Ok(())) => {}
            Ok(Err(message)) => return failure(message),
            Err(_) => return failure("Install was stopped".to_owned()),
        }
        let mut live = source.ask(&repo_id).await?;
        for session in live.sessions.clone().unwrap_or_default() {
            let waiting = !["ready", "indexing"].iter().any(|status| session["status"] == *status);
            if session["definitionId"] == definition_id.as_str() && waiting {
                let session_id = session["sessionId"].as_str().unwrap_or_default();
                live = source.retry(&repo_id, session_id).await?;
            }
        }
        live.language_servers(&repo_id).await
    });
    Ok(InstallLanguageServerResponse { language_servers: Some(shown.await?) })
}

async fn retry(
    source: Source,
    req: RetryLanguageServerRequest,
) -> Result<RetryLanguageServerResponse, Answer> {
    required(&req.repo_id)?;
    if req.session_id.is_empty() {
        return Err(invalid("sessionId is required"));
    }
    let live = source.retry(&req.repo_id, &req.session_id).await?;
    let refuse = |code, message: &str| Err(ConnectError::new(code, message).into());
    if live.sessions.is_none() {
        return refuse(Code::Unavailable, "Language-server runtime is unavailable");
    }
    if !live.retried {
        return refuse(Code::NotFound, "Language-server session was not found");
    }
    let shown = live.language_servers(&req.repo_id).await?;
    Ok(RetryLanguageServerResponse { language_servers: Some(shown) })
}

// ── Messages ────────────────────────────────────────────────────────────────

fn items<'a>(value: &'a Js, key: &str) -> &'a [Js] {
    match value.get(key) {
        Some(Js::Arr(items)) => items,
        _ => &[],
    }
}

/// `config_response`'s object as its message.
fn message(response: &Js) -> LanguageServers {
    let own = |value: &Js, key: &str| text(value, key).to_owned();
    let objects = |key: &str| items(response, key).iter().map(json_struct).collect();
    let strings = |key: &str| {
        let strings = items(response, key).iter().filter_map(|item| match item {
            Js::Str(text) => Some(text.clone()),
            _ => None,
        });
        strings.collect()
    };
    let warning = |warning: &Js| LanguageServerWarning {
        kind: own(warning, "kind"),
        message: own(warning, "message"),
    };
    let session = |session: &Js| LanguageServerSession {
        id: own(session, "sessionId"),
        definition_id: own(session, "definitionId"),
        display_name: own(session, "displayName"),
        project_root: own(session, "projectRoot"),
        status: own(session, "status"),
        detail: own(session, "detail"),
        runtime: own(session, "runtime"),
        recovery_command: own(session, "recoveryCommand"),
        last_attempt_at: time(text(session, "lastAttemptAt")),
    };
    LanguageServers {
        definitions: objects("definitions"),
        effective: objects("effective"),
        startable: objects("startable"),
        search_paths: strings("searchPaths"),
        disabled: strings("disabled"),
        installable: strings("installable"),
        status: own(response, "status"),
        warnings: items(response, "warnings").iter().map(warning).collect(),
        sessions: items(response, "runtimes").iter().map(session).collect(),
    }
}
