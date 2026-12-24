//! N-API bindings for coc's schedule request bodies and the repo-event
//! poller's store. Bodies, records and answers cross as JSON text so key
//! order survives; a parsed body's keys come back as `[key, value]` pairs,
//! or `[key]` for a key whose value is `undefined`.

use coc_native_core::cron::CronClock;
use coc_native_core::schedules::repo_event_store::{RepoEventStore, RepoEventStoreError};
use coc_native_core::schedules::request;
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;
use std::sync::Mutex;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse_json(text: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

/// `validate`, `create` or `update` over a request body's JSON text. Answers
/// `{ ok, entries }` / `{ ok, error }` (create, update) or `{ valid, error? }`.
#[napi]
pub fn schedule_request_parse(
    kind: String,
    body_json: String,
    time_zone: Option<String>,
) -> Result<String> {
    let clock = CronClock::in_zone(time_zone.as_deref());
    let body = parse_json(&body_json)?;
    let answer = match kind.as_str() {
        "validate" => match request::validate_schedule_input_in(&body, &clock) {
            Ok(()) => Json::Obj(vec![("valid".into(), Json::Bool(true))]),
            Err(error) => Json::Obj(vec![
                ("valid".into(), Json::Bool(false)),
                ("error".into(), Json::Str(error)),
            ]),
        },
        "create" => {
            request::parse_result_json(&request::parse_schedule_create_body_in(&body, &clock))
        }
        "update" => {
            request::parse_result_json(&request::parse_schedule_update_body_in(&body, &clock))
        }
        other => {
            return Err(Error::new(
                Status::InvalidArg,
                format!("unknown schedule request kind: {other}"),
            ))
        }
    };
    Ok(answer.stringify())
}

/// `normalizeScheduleMode` for a string mode (`ask` or `autopilot`).
#[napi]
pub fn normalize_schedule_mode_text(mode: String) -> Option<String> {
    request::normalize_schedule_mode(Some(&Json::Str(mode))).map(str::to_owned)
}

/// `normalizeScheduleProvider` for a string provider.
#[napi]
pub fn normalize_schedule_provider_text(provider: String) -> Option<String> {
    request::normalize_schedule_provider(Some(&Json::Str(provider))).map(str::to_owned)
}

fn store_error(error: RepoEventStoreError) -> Error {
    match error {
        RepoEventStoreError::Sqlite(error) => to_napi_error(error),
        other => Error::new(Status::GenericFailure, other.to_string()),
    }
}

/// The repo-event poller's cursors, receipts, skips and item chats in the
/// shared `documents` table. Every write takes the caller's `now` (ms).
#[napi]
pub struct NativeRepoEventStoreHandle {
    store: Mutex<RepoEventStore>,
}

#[napi]
impl NativeRepoEventStoreHandle {
    /// Creates the `documents` table when it is missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let store = RepoEventStore::new(database.database.clone()).map_err(store_error)?;
        Ok(Self { store: Mutex::new(store) })
    }

    fn with<T>(
        &self,
        operation: impl FnOnce(&mut RepoEventStore) -> std::result::Result<T, RepoEventStoreError>,
    ) -> Result<T> {
        let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        operation(&mut store).map_err(store_error)
    }

    /// The cursor's JSON text, or `null`.
    #[napi]
    pub fn get_cursor(&self, workspace_id: String, key: String) -> Result<Option<String>> {
        self.with(|store| store.get_cursor(&workspace_id, &key))
    }

    #[napi]
    pub fn put_cursor(
        &self,
        workspace_id: String,
        key: String,
        cursor_json: String,
        now_ms: f64,
    ) -> Result<()> {
        let cursor = parse_json(&cursor_json)?;
        self.with(|store| store.put_cursor(&workspace_id, &key, &cursor, now_ms as i64))
    }

    #[napi]
    pub fn retain_cursors(&self, workspace_id: String, keep: Vec<String>) -> Result<()> {
        self.with(|store| store.retain_cursors(&workspace_id, &keep))
    }

    #[napi]
    pub fn has_receipt(
        &self,
        workspace_id: String,
        schedule_id: String,
        dedupe_key: String,
    ) -> Result<bool> {
        self.with(|store| store.has_receipt(&workspace_id, &schedule_id, &dedupe_key))
    }

    #[napi]
    pub fn put_receipt(
        &self,
        workspace_id: String,
        schedule_id: String,
        dedupe_key: String,
        now_ms: f64,
    ) -> Result<()> {
        self.with(|store| {
            store.put_receipt(&workspace_id, &schedule_id, &dedupe_key, now_ms as i64)
        })
    }

    /// The record's `processId` as JSON text, or `null`.
    #[napi]
    pub fn get_item_chat(
        &self,
        workspace_id: String,
        schedule_id: String,
        item_key: String,
    ) -> Result<Option<String>> {
        self.with(|store| store.get_item_chat(&workspace_id, &schedule_id, &item_key))
    }

    #[napi]
    pub fn put_item_chat(
        &self,
        workspace_id: String,
        schedule_id: String,
        item_key: String,
        process_id: String,
        now_ms: f64,
    ) -> Result<()> {
        self.with(|store| {
            store.put_item_chat(&workspace_id, &schedule_id, &item_key, &process_id, now_ms as i64)
        })
    }

    #[napi]
    pub fn add_skip(
        &self,
        workspace_id: String,
        schedule_id: String,
        skip_json: String,
        now_ms: f64,
    ) -> Result<()> {
        let skip = parse_json(&skip_json)?;
        self.with(|store| store.add_skip(&workspace_id, &schedule_id, &skip, now_ms as i64))
    }

    /// The schedule's skips as a JSON array, newest first.
    #[napi]
    pub fn list_skips(&self, workspace_id: String, schedule_id: String) -> Result<String> {
        self.with(|store| store.list_skips(&workspace_id, &schedule_id))
            .map(|skips| Json::Arr(skips).stringify())
    }

    #[napi]
    pub fn remove_schedule(&self, workspace_id: String, schedule_id: String) -> Result<()> {
        self.with(|store| store.remove_schedule(&workspace_id, &schedule_id))
    }

    #[napi]
    pub fn prune(&self, now_ms: f64) -> Result<()> {
        self.with(|store| store.prune(now_ms as i64))
    }
}
