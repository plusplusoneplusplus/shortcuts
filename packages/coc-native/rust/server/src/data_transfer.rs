//! Export and import of all of CoC's data as file transfers,
//! `GET /api/admin/export` and `POST /api/admin/import?mode=replace|merge`,
//! with `COC_SERVICE_OWNER_SERVER_SERVICE=server` while this front owns the
//! chat database, the settings files and the schedules
//! (`COC_STORE_OWNER_{SQLITE,SETTINGS,SCHEDULES}=server`). Node's is coc's
//! `server/admin/admin-data-routes.ts`.
//!
//! An import takes only an `application/json` body, which a page of another
//! site cannot send without a preflight. A replace import deletes everything
//! first (`storage_snapshot::wipe_plan`). The queue, the open canvases and the
//! pages are Node's: its `import-begin`, `import-wiped` and `import-end`
//! queries (coc's `server/admin/admin-front.ts`) stop and restart them.
//!
//! `ServerService/WipeData` deletes the same and puts nothing back, like coc's
//! `server/storage/data-wiper.ts`. This process closes the canvases it runs
//! (`COC_STORE_OWNER_CANVAS_EXTENSIONS=server`), else Node closes its own
//! (`wipe-begin`); Node tells the pages (`wipe-end`), or
//! `own_changes` does when no Node server runs. A wipe leaves Node's queue
//! as it is, so tasks that Node still has in memory stay there, as when Node
//! wipes.
//!
//! Imports and wipes run one after the other, and to the end when the client
//! leaves. A failed import or export is answered with status 500 and what
//! failed.

use std::sync::Arc;

use bytes::Bytes;
use coc_api::v1::{DataStats, WipeDataRequest, WipeDataResponse};
use coc_native_core::language_servers::uri_mapping::decode_uri_component;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::import::{self, Imported, Mode};
use coc_native_core::storage_snapshot::json::JsJson;
use coc_native_core::storage_snapshot::validate::validate_export_payload;
use coc_native_core::storage_snapshot::wipe_plan::{WipePlan, WipeSummary};
use coc_native_core::storage_snapshot::{export, fs};
use coc_native_core::store::task_group_domain::now_iso;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::canvas_extensions::CanvasExtensions;
use crate::chat_database::ChatDatabase;
use crate::live_config;
use crate::proxy::ProxyBody;
use crate::rpc::{self, Upstream};
use crate::services::{failed as call_failed, Answer, HttpCall, Registry, ServiceContext};

pub const EXPORT: &str = "/api/admin/export";
pub const IMPORT: &str = "/api/admin/import";
pub const WIPE_DATA: &str = "coc.v1.ServerService/WipeData";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let stores = &context.stores;
    let (Some(chats), Some(_), Some(_)) = (&stores.chats, &stores.settings, &stores.schedules)
    else {
        return;
    };
    let transfer = DataTransfer {
        node: context.node.clone(),
        chats: chats.clone(),
        canvases: stores.canvas_extensions.clone(),
        changing: Arc::default(),
    };
    let exporting = transfer.clone();
    registry.register_http(Method::GET, EXPORT, move |_| {
        let transfer = exporting.clone();
        async move { transfer.export().await.unwrap_or_else(|error| failed("export", &error)) }
    });
    let wiping = transfer.clone();
    registry.register_unary(WIPE_DATA, move |_: WipeDataRequest| {
        // On its own, like an import.
        let running = tokio::spawn(wiping.clone().wipe_data());
        async move {
            let done = running.await.map_err(|error| error.to_string()).and_then(|done| done);
            let deleted = done.map_err(|error| call_failed("wiping the data", error))?;
            Ok::<_, Answer>(WipeDataResponse { deleted: Some(data_stats(deleted)) })
        }
    });
    registry.register_http(Method::POST, IMPORT, move |call| {
        // On its own: a client that leaves must not stop it half way.
        let running = tokio::spawn(transfer.clone().import(call));
        async move {
            let done = running.await.map_err(|error| error.to_string());
            done.and_then(|done| done).unwrap_or_else(|error| failed("import", &error))
        }
    });
}

#[derive(Clone)]
struct DataTransfer {
    node: Upstream,
    chats: ChatDatabase,
    /// `None` while Node runs them.
    canvases: Option<CanvasExtensions>,
    /// Held by an import and a wipe.
    changing: Arc<Mutex<()>>,
}

impl DataTransfer {
    fn store(&self) -> Result<(Database, String), String> {
        let store = self.chats.get().zip(self.chats.data_dir());
        let (database, dir) = store.ok_or("the Node server has not opened the chats yet")?;
        Ok((database, dir.to_string_lossy().into_owned()))
    }

    async fn export(self) -> Result<Response<ProxyBody>, String> {
        let (database, data_dir) = self.store()?;
        let now = now_iso();
        let file = format!("coc-export-{}.json", now[..19].replace(':', "-"));
        let body = blocking(move || {
            let config = server_config(&data_dir)?;
            export::export_json(&database, &data_dir, config.as_deref(), &now)
        })
        .await?;
        let mut res = answer(StatusCode::OK, body);
        let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{file}\""));
        let disposition = disposition.map_err(|error| error.to_string())?;
        res.headers_mut().insert(header::CONTENT_DISPOSITION, disposition);
        Ok(res)
    }

    async fn import(self, call: HttpCall) -> Result<Response<ProxyBody>, String> {
        let content_type = call.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok());
        let content_type = content_type.unwrap_or_default().split(';').next().unwrap_or_default();
        if !content_type.trim().eq_ignore_ascii_case("application/json") {
            return Ok(refused(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Import takes an application/json body",
                "UNSUPPORTED_MEDIA_TYPE",
            ));
        }
        let mode = mode_of(call.query.as_deref().unwrap_or_default());
        let payload = match blocking(move || Ok(read_payload(&call.body))).await? {
            Ok(payload) => payload,
            Err((message, code)) => return Ok(refused(StatusCode::BAD_REQUEST, &message, code)),
        };
        let (database, data_dir) = self.store()?;
        let _one_at_a_time = self.changing.lock().await;
        let wiped = match mode {
            Mode::Replace => {
                self.tell("import-begin", &json!({})).await?;
                self.wipe(database.clone(), data_dir.clone()).await
            }
            Mode::Merge => Ok(Vec::new()),
        };
        let restored = match wiped {
            Ok(errors) => {
                blocking(move || {
                    let mut imported = Imported::default();
                    imported.errors = errors;
                    let now = now_iso();
                    let done =
                        import::restore(&database, &data_dir, &payload, mode, &now, &mut imported);
                    Ok((imported, done))
                })
                .await
            }
            Err(error) => Err(error),
        };
        let (mut imported, done) =
            restored.unwrap_or_else(|error| (Imported::default(), Err(error)));
        let end = json!({
            "mode": if mode == Mode::Replace { "replace" } else { "merge" },
            "chatIds": imported.chat_ids,
            "repoIds": imported.preference_repo_ids,
        });
        let ended = self.tell("import-end", &end).await;
        done?;
        let queue_error = match ended {
            Ok(end) => end["queueError"].as_str().map(str::to_owned),
            Err(error) => Some(error),
        };
        if let Some(error) = queue_error {
            imported.errors.push(format!("Failed to restore queue persistence: {error}"));
        }
        Ok(answer(StatusCode::OK, imported.json()))
    }

    /// Delete everything; answers what could not be deleted.
    async fn wipe(&self, database: Database, data_dir: String) -> Result<Vec<String>, String> {
        let errors = blocking(move || Ok(WipePlan::read(&data_dir)?.execute(&database))).await?;
        // The import goes on without Node: the data is deleted.
        if let Err(error) = self.tell("import-wiped", &json!({})).await {
            eprintln!("[coc-server] {error}");
        }
        Ok(errors)
    }

    async fn wipe_data(self) -> Result<WipeSummary, String> {
        let (database, data_dir) = self.store()?;
        let _one_at_a_time = self.changing.lock().await;
        let counting = database.clone();
        let (plan, mut wiped) = blocking(move || {
            let plan = WipePlan::read(&data_dir)?;
            let summary = plan.summary(&counting);
            Ok((plan, summary))
        })
        .await?;
        let closed = match &self.canvases {
            Some(canvases) => Some(canvases.hold_for_wipe().await?),
            None => {
                self.tell("wipe-begin", &json!({})).await?;
                None
            }
        };
        let errors = blocking(move || Ok(plan.execute(&database))).await;
        // Also after a failure: the canvases may open again.
        drop(closed);
        if let Err(error) = self.tell("wipe-end", &json!({ "wiped": errors.is_ok() })).await {
            eprintln!("[coc-server] {error}");
        }
        wiped.errors.extend(errors?);
        Ok(wiped)
    }

    async fn tell(&self, query: &str, body: &Value) -> Result<Value, String> {
        let told = rpc::query_and_wait(&self.node, query, body).await;
        told.map_err(|error| format!("the Node server did not take {query}: {error}"))
    }
}

fn data_stats(wiped: WipeSummary) -> DataStats {
    DataStats {
        processes: wiped.processes,
        workspaces: wiped.workspaces,
        queues: wiped.queues,
        schedules: wiped.schedules,
        git_ops: wiped.git_ops,
        repo_preferences: wiped.repo_preferences,
        preferences: wiped.preferences,
        preserved_files: wiped.preserved_files,
        errors: wiped.errors,
    }
}

/// The settings of the data directory's `config.yaml` as JSON text.
fn server_config(data_dir: &str) -> Result<Option<String>, String> {
    let path = coc_native_core::forge_skills::node_path::join(&[data_dir, "config.yaml"]);
    let text = fs::exists(&path).then(|| fs::read_text(&path)).transpose()?;
    Ok(live_config::parse(text.as_deref(), &path)?.and_then(|config| config.stringify()))
}

/// The export in an import's body, or why it is refused and the error's code.
fn read_payload(body: &[u8]) -> Result<JsJson, (String, &'static str)> {
    let text = String::from_utf8_lossy(body);
    let text = coc_native_core::preferences::js_trim(&text);
    let payload = match text {
        "" => JsJson::Obj(Vec::new()),
        text => {
            JsJson::parse(text).map_err(|_| ("Invalid JSON body".to_owned(), "INVALID_JSON"))?
        }
    };
    match validate_export_payload(&payload) {
        Some(problem) => Err((format!("Invalid payload: {problem}"), "BAD_REQUEST")),
        None => Ok(payload),
    }
}

/// `mode=merge` once; anything else replaces.
fn mode_of(query: &str) -> Mode {
    let decoded = |text| decode_uri_component(text).unwrap_or_default();
    let pairs = query.split('&').filter_map(|pair| pair.split_once('='));
    let mut modes = pairs.filter(|(key, _)| decoded(key) == "mode");
    match (modes.next().map(|(_, mode)| decoded(mode)).as_deref(), modes.next()) {
        (Some("merge"), None) => Mode::Merge,
        _ => Mode::Replace,
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

fn answer(status: StatusCode, body: String) -> Response<ProxyBody> {
    let body = Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed();
    let mut res = Response::new(body);
    *res.status_mut() = status;
    let json = HeaderValue::from_static("application/json; charset=utf-8");
    res.headers_mut().insert(header::CONTENT_TYPE, json);
    res
}

fn refused(status: StatusCode, message: &str, code: &str) -> Response<ProxyBody> {
    let body = json!({ "error": message, "code": code });
    // serde_json sorts the keys; Node's error comes first.
    let body = format!("{{\"error\":{},\"code\":{}}}", body["error"], body["code"]);
    answer(status, body)
}

fn failed(what: &str, error: &str) -> Response<ProxyBody> {
    eprintln!("[coc-server] {what} failed: {error}");
    answer(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({ "error": format!("The {what} failed: {error}") }).to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_merge_merges() {
        for (query, mode) in [
            ("mode=merge", Mode::Merge),
            ("a=1&mode=merge", Mode::Merge),
            ("mode=%6Derge", Mode::Merge),
            ("mode=replace", Mode::Replace),
            ("mode=merge&mode=merge", Mode::Replace),
            ("", Mode::Replace),
        ] {
            assert_eq!(mode_of(query), mode, "{query}");
        }
    }

    #[test]
    fn a_body_that_is_no_export_is_refused() {
        assert_eq!(read_payload(b"{").unwrap_err().1, "INVALID_JSON");
        let (message, code) = read_payload(b" ").unwrap_err();
        assert_eq!(
            (&*message, code),
            ("Invalid payload: Missing required field: version", "BAD_REQUEST")
        );
    }
}
