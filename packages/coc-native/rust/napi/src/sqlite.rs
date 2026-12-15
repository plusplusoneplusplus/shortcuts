//! N-API bindings for the SQLite handle and typed process operations.
//!
//! `src/sqlite.ts` owns the public SQL API, including variadic arguments and
//! iterators. Typed process operations run as async tasks; this module converts
//! their values and delegates SQLite work to the core.

use std::collections::HashMap;

use coc_native_core::sqlite::process_reads::{
    self, ProcessFilter, ProcessWithTurns, RecentFilter, SummaryPage,
};
use coc_native_core::sqlite::process_search::{self, SearchFilter, SearchPage};
use coc_native_core::sqlite::process_writes::{self, StreamingTurnInput};
use coc_native_core::sqlite::{
    Database, Error as SqliteError, Parameters, Row, RunResult, Statement, Value,
};
use napi::bindgen_prelude::{AsyncTask, Buffer, Either4, Function, Null, Task, Unknown};
use napi::{Env, Error, Result, Status};
use napi_derive::napi;

pub(crate) type JsSqliteValue = Either4<f64, String, Buffer, Null>;
pub(crate) type JsSqliteRow = HashMap<String, JsSqliteValue>;

pub struct UpsertStreamingTurnTask {
    database: Database,
    input: StreamingTurnInput,
}

impl Task for UpsertStreamingTurnTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<Self::Output> {
        process_writes::upsert_streaming_turn(&self.database, &self.input).map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> Result<Self::JsValue> {
        Ok(())
    }
}

#[napi(object)]
pub struct NativeDatabaseOptions {
    pub readonly: Option<bool>,
}

#[napi(object)]
pub struct NativeRunResult {
    pub changes: f64,
    pub last_insert_rowid: f64,
}

#[napi(object)]
pub struct NativeSqliteReadStats {
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub rows: Vec<JsSqliteRow>,
    pub vm_steps: i32,
    pub full_scan_steps: i32,
}

#[napi(object)]
pub struct NativeConversationSearchFilter {
    pub workspace_id: Option<String>,
    pub statuses: Option<Vec<String>>,
    pub process_type: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: Option<i32>,
    pub offset: Option<i32>,
    pub include_archived: Option<bool>,
}

#[napi(object)]
pub struct NativeConversationSearchHit {
    pub process_id: String,
    pub turn_index: f64,
    pub role: String,
    pub snippet: String,
    pub rank: f64,
    pub process_title: Option<String>,
    pub prompt_preview: Option<String>,
    pub process_status: String,
    pub process_type: String,
    pub workspace_id: String,
    pub start_time: String,
}

#[napi(object)]
pub struct NativeConversationSearchPage {
    pub results: Vec<NativeConversationSearchHit>,
    pub total: f64,
}

#[napi(object)]
pub struct NativeProcessReadFilter {
    pub workspace_id: Option<String>,
    pub parent_process_id: Option<String>,
    pub statuses: Option<Vec<String>>,
    pub process_type: Option<String>,
    pub ids: Option<Vec<String>>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: Option<i32>,
    pub offset: Option<i32>,
    pub exclude_conversation: Option<bool>,
    pub archived: Option<bool>,
}

pub(crate) fn process_read_filter(filter: Option<NativeProcessReadFilter>) -> ProcessFilter {
    filter
        .map(|filter| ProcessFilter {
            workspace_id: filter.workspace_id,
            parent_process_id: filter.parent_process_id,
            statuses: filter.statuses,
            process_type: filter.process_type,
            ids: filter.ids,
            since: filter.since,
            until: filter.until,
            limit: filter.limit.map(i64::from),
            offset: filter.offset.map(i64::from),
            exclude_conversation: filter.exclude_conversation.unwrap_or(false),
            archived: filter.archived,
        })
        .unwrap_or_default()
}

#[napi(object)]
pub struct NativeProcessWithTurns {
    #[napi(ts_type = "Record<string, number | string | Buffer | null>")]
    pub process: JsSqliteRow,
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub turns: Option<Vec<JsSqliteRow>>,
}

#[napi(object)]
pub struct NativeProcessSummaryPage {
    #[napi(ts_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub rows: Vec<JsSqliteRow>,
    pub total: f64,
}

#[napi(object)]
pub struct NativeRecentProcessFilter {
    pub workspace_id: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub exclude_process_id: Option<String>,
    pub limit: Option<i32>,
    pub offset: Option<i32>,
    pub include_archived: Option<bool>,
}

fn recent_filter(filter: Option<NativeRecentProcessFilter>) -> RecentFilter {
    filter
        .map(|filter| RecentFilter {
            workspace_id: filter.workspace_id,
            since: filter.since,
            until: filter.until,
            exclude_process_id: filter.exclude_process_id,
            limit: filter.limit.unwrap_or(10).clamp(1, 100) as i64,
            offset: filter.offset.unwrap_or(0).max(0) as i64,
            include_archived: filter.include_archived.unwrap_or(false),
        })
        .unwrap_or_else(|| RecentFilter { limit: 10, ..RecentFilter::default() })
}

pub struct ProcessSummariesTask {
    database: Database,
    filter: ProcessFilter,
}

impl Task for ProcessSummariesTask {
    type Output = SummaryPage;
    type JsValue = NativeProcessSummaryPage;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_process_summaries(&self.database, &self.filter).map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, page: Self::Output) -> Result<Self::JsValue> {
        Ok(NativeProcessSummaryPage { rows: to_js_rows(page.rows), total: page.total as f64 })
    }
}

pub struct ProcessSummariesJsonTask {
    database: Database,
    filter: ProcessFilter,
}

impl Task for ProcessSummariesJsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_process_summaries_json(&self.database, &self.filter)
            .map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, json: Self::Output) -> Result<Self::JsValue> {
        Ok(json)
    }
}

pub struct RecentProcessesTask {
    database: Database,
    filter: RecentFilter,
}

pub struct RecentProcessesJsonTask {
    database: Database,
    filter: RecentFilter,
}

impl Task for RecentProcessesJsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::list_recent_processes_json(&self.database, &self.filter)
            .map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, json: Self::Output) -> Result<Self::JsValue> {
        Ok(json)
    }
}

impl Task for RecentProcessesTask {
    type Output = Vec<Row>;
    type JsValue = Vec<JsSqliteRow>;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::list_recent_processes(&self.database, &self.filter).map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, rows: Self::Output) -> Result<Self::JsValue> {
        Ok(to_js_rows(rows))
    }
}

pub struct ProcessTurnsTask {
    database: Database,
    process_id: String,
}

pub struct ProcessTurnsJsonTask {
    database: Database,
    process_id: String,
}

impl Task for ProcessTurnsJsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_conversation_turns_json(&self.database, &self.process_id)
            .map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, json: Self::Output) -> Result<Self::JsValue> {
        Ok(json)
    }
}

impl Task for ProcessTurnsTask {
    type Output = Vec<Row>;
    type JsValue = Vec<JsSqliteRow>;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_conversation_turns(&self.database, &self.process_id)
            .map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, rows: Self::Output) -> Result<Self::JsValue> {
        Ok(to_js_rows(rows))
    }
}

pub struct AllProcessesTask {
    database: Database,
    filter: ProcessFilter,
}

impl Task for AllProcessesTask {
    type Output = Vec<ProcessWithTurns>;
    type JsValue = Vec<NativeProcessWithTurns>;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_all_processes(&self.database, &self.filter).map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, rows: Self::Output) -> Result<Self::JsValue> {
        Ok(rows
            .into_iter()
            .map(|entry| NativeProcessWithTurns {
                process: to_js_row(entry.process),
                turns: entry.turns.map(to_js_rows),
            })
            .collect())
    }
}

pub struct AllProcessesJsonTask {
    database: Database,
    filter: ProcessFilter,
}

impl Task for AllProcessesJsonTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        process_reads::get_all_processes_json(&self.database, &self.filter).map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, json: Self::Output) -> Result<Self::JsValue> {
        Ok(json)
    }
}

pub struct ConversationSearchTask {
    database: Database,
    query: String,
    filter: SearchFilter,
}

impl Task for ConversationSearchTask {
    type Output = SearchPage;
    type JsValue = NativeConversationSearchPage;

    fn compute(&mut self) -> Result<Self::Output> {
        process_search::search_conversations(&self.database, &self.query, &self.filter)
            .map_err(to_napi_error)
    }

    fn resolve(&mut self, _env: Env, page: Self::Output) -> Result<Self::JsValue> {
        Ok(NativeConversationSearchPage {
            total: page.total as f64,
            results: page
                .results
                .into_iter()
                .map(|hit| NativeConversationSearchHit {
                    process_id: hit.process_id,
                    turn_index: hit.turn_index as f64,
                    role: hit.role,
                    snippet: hit.snippet,
                    rank: hit.rank,
                    process_title: hit.process_title,
                    prompt_preview: hit.prompt_preview,
                    process_status: hit.process_status,
                    process_type: hit.process_type,
                    workspace_id: hit.workspace_id,
                    start_time: hit.start_time,
                })
                .collect(),
        })
    }
}

pub(crate) fn to_napi_error(error: SqliteError) -> Error {
    let message = match (&error, error.extended_code()) {
        (_, Some(code)) => format!("[sqlite:{code}] {error}"),
        (SqliteError::SchemaTooOld(version), None) => {
            format!("[sqlite-schema:too-old:{version}] {error}")
        }
        (_, None) => error.to_string(),
    };
    Error::new(Status::GenericFailure, message)
}

pub(crate) fn to_core_value(value: JsSqliteValue) -> Value {
    match value {
        Either4::A(value) if value.fract() == 0.0 => Value::Integer(value as i64),
        Either4::A(value) => Value::Real(value),
        Either4::B(value) => Value::Text(value),
        Either4::C(value) => Value::Blob(value.to_vec()),
        Either4::D(_) => Value::Null,
    }
}

fn to_js_value(value: Value) -> JsSqliteValue {
    match value {
        Value::Null => Either4::D(Null),
        Value::Integer(value) => Either4::A(value as f64),
        Value::Real(value) => Either4::A(value),
        Value::Text(value) => Either4::B(value),
        Value::Blob(value) => Either4::C(Buffer::from(value)),
    }
}

fn parameters(
    values: Option<Vec<JsSqliteValue>>,
    names: Option<Vec<String>>,
) -> Result<Parameters> {
    let values = values.unwrap_or_default().into_iter().map(to_core_value).collect::<Vec<_>>();
    match names {
        Some(names) if names.len() != values.len() => Err(Error::new(
            Status::InvalidArg,
            "SQLite named parameter names and values must have the same length",
        )),
        Some(names) => Ok(Parameters::Named(names.into_iter().zip(values).collect())),
        None if values.is_empty() => Ok(Parameters::None),
        None => Ok(Parameters::Positional(values)),
    }
}

pub(crate) fn to_js_row(row: Row) -> JsSqliteRow {
    row.into_iter().map(|(name, value)| (name, to_js_value(value))).collect()
}

pub(crate) fn to_js_rows(rows: Vec<Row>) -> Vec<JsSqliteRow> {
    rows.into_iter().map(to_js_row).collect()
}

#[napi]
pub struct NativeStatementHandle {
    statement: Statement,
}

#[napi]
impl NativeStatementHandle {
    #[napi(ts_args_type = "values?: Array<number | string | Buffer | null>, names?: string[]")]
    pub fn all_with_stats(
        &self,
        values: Option<Vec<JsSqliteValue>>,
        names: Option<Vec<String>>,
    ) -> Result<NativeSqliteReadStats> {
        let (rows, vm_steps, full_scan_steps) =
            self.statement.all_with_stats(&parameters(values, names)?).map_err(to_napi_error)?;
        Ok(NativeSqliteReadStats { rows: to_js_rows(rows), vm_steps, full_scan_steps })
    }

    #[napi(
        ts_args_type = "values?: Array<number | string | Buffer | null>, names?: string[]",
        ts_return_type = "NativeRunResult"
    )]
    pub fn run(
        &self,
        values: Option<Vec<JsSqliteValue>>,
        names: Option<Vec<String>>,
    ) -> Result<NativeRunResult> {
        let RunResult { changes, last_insert_rowid } =
            self.statement.run(&parameters(values, names)?).map_err(to_napi_error)?;
        Ok(NativeRunResult { changes: changes as f64, last_insert_rowid: last_insert_rowid as f64 })
    }

    #[napi(
        ts_args_type = "values?: Array<number | string | Buffer | null>, names?: string[]",
        ts_return_type = "Record<string, number | string | Buffer | null> | null"
    )]
    pub fn get(
        &self,
        values: Option<Vec<JsSqliteValue>>,
        names: Option<Vec<String>>,
    ) -> Result<Option<JsSqliteRow>> {
        self.statement
            .get(&parameters(values, names)?)
            .map(|row| row.map(to_js_row))
            .map_err(to_napi_error)
    }

    #[napi(
        ts_args_type = "values?: Array<number | string | Buffer | null>, names?: string[]",
        ts_return_type = "Array<Record<string, number | string | Buffer | null>>"
    )]
    pub fn all(
        &self,
        values: Option<Vec<JsSqliteValue>>,
        names: Option<Vec<String>>,
    ) -> Result<Vec<JsSqliteRow>> {
        self.statement.all(&parameters(values, names)?).map(to_js_rows).map_err(to_napi_error)
    }

    #[napi(
        ts_args_type = "values?: Array<number | string | Buffer | null>, names?: string[]",
        ts_return_type = "Array<Record<string, number | string | Buffer | null>>"
    )]
    pub fn iterate(
        &self,
        values: Option<Vec<JsSqliteValue>>,
        names: Option<Vec<String>>,
    ) -> Result<Vec<JsSqliteRow>> {
        self.statement.iterate(&parameters(values, names)?).map(to_js_rows).map_err(to_napi_error)
    }
}

#[napi]
pub struct NativeDatabaseHandle {
    pub(crate) database: Database,
}

#[napi]
impl NativeDatabaseHandle {
    #[napi(constructor)]
    pub fn new(path: String, options: Option<NativeDatabaseOptions>) -> Result<Self> {
        let readonly = options.and_then(|options| options.readonly).unwrap_or(false);
        Database::open(path, readonly).map(|database| Self { database }).map_err(to_napi_error)
    }

    #[napi]
    pub fn exec(&self, sql: String) -> Result<()> {
        self.database.exec(&sql).map_err(to_napi_error)
    }

    #[napi(ts_return_type = "Array<Record<string, number | string | Buffer | null>>")]
    pub fn pragma(&self, sql: String) -> Result<Vec<JsSqliteRow>> {
        self.database.pragma(&sql).map(to_js_rows).map_err(to_napi_error)
    }

    #[napi]
    pub fn prepare(&self, sql: String) -> NativeStatementHandle {
        NativeStatementHandle { statement: self.database.prepare(sql) }
    }

    #[napi]
    pub fn close(&self) -> Result<()> {
        self.database.close().map_err(to_napi_error)
    }

    #[napi]
    pub fn transaction<'env>(
        &self,
        callback: Function<'env, (), Unknown<'env>>,
    ) -> Result<Unknown<'env>> {
        self.database.transaction_with(|| callback.call(())).map_err(to_napi_error)?
    }

    #[napi(ts_return_type = "Promise<NativeConversationSearchPage>")]
    pub fn search_conversations(
        &self,
        query: String,
        filter: Option<NativeConversationSearchFilter>,
    ) -> AsyncTask<ConversationSearchTask> {
        let filter = filter
            .map(|filter| SearchFilter {
                workspace_id: filter.workspace_id,
                statuses: filter.statuses.unwrap_or_default(),
                process_type: filter.process_type,
                since: filter.since,
                until: filter.until,
                limit: filter.limit.unwrap_or(50) as i64,
                offset: filter.offset.unwrap_or(0) as i64,
                include_archived: filter.include_archived.unwrap_or(false),
            })
            .unwrap_or_else(|| SearchFilter { limit: 50, ..SearchFilter::default() });
        AsyncTask::new(ConversationSearchTask { database: self.database.clone(), query, filter })
    }

    #[napi(ts_return_type = "Promise<Array<Record<string, number | string | Buffer | null>>>")]
    pub fn get_conversation_turns(&self, process_id: String) -> AsyncTask<ProcessTurnsTask> {
        AsyncTask::new(ProcessTurnsTask { database: self.database.clone(), process_id })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_conversation_turns_json(
        &self,
        process_id: String,
    ) -> AsyncTask<ProcessTurnsJsonTask> {
        AsyncTask::new(ProcessTurnsJsonTask { database: self.database.clone(), process_id })
    }

    #[napi(ts_return_type = "Promise<Array<NativeProcessWithTurns>>")]
    pub fn get_all_processes(
        &self,
        filter: Option<NativeProcessReadFilter>,
    ) -> AsyncTask<AllProcessesTask> {
        AsyncTask::new(AllProcessesTask {
            database: self.database.clone(),
            filter: process_read_filter(filter),
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_all_processes_json(
        &self,
        filter: Option<NativeProcessReadFilter>,
    ) -> AsyncTask<AllProcessesJsonTask> {
        AsyncTask::new(AllProcessesJsonTask {
            database: self.database.clone(),
            filter: process_read_filter(filter),
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn get_process_summaries_json(
        &self,
        filter: Option<NativeProcessReadFilter>,
    ) -> AsyncTask<ProcessSummariesJsonTask> {
        AsyncTask::new(ProcessSummariesJsonTask {
            database: self.database.clone(),
            filter: process_read_filter(filter),
        })
    }

    #[napi(ts_return_type = "Promise<NativeProcessSummaryPage>")]
    pub fn get_process_summaries(
        &self,
        filter: Option<NativeProcessReadFilter>,
    ) -> AsyncTask<ProcessSummariesTask> {
        let filter = filter
            .map(|filter| ProcessFilter {
                workspace_id: filter.workspace_id,
                parent_process_id: filter.parent_process_id,
                statuses: filter.statuses,
                process_type: filter.process_type,
                ids: filter.ids,
                since: filter.since,
                until: filter.until,
                limit: filter.limit.map(i64::from),
                offset: filter.offset.map(i64::from),
                exclude_conversation: false,
                archived: filter.archived,
            })
            .unwrap_or_default();
        AsyncTask::new(ProcessSummariesTask { database: self.database.clone(), filter })
    }

    #[napi(ts_return_type = "Promise<Array<Record<string, number | string | Buffer | null>>>")]
    pub fn list_recent_processes(
        &self,
        filter: Option<NativeRecentProcessFilter>,
    ) -> AsyncTask<RecentProcessesTask> {
        AsyncTask::new(RecentProcessesTask {
            database: self.database.clone(),
            filter: recent_filter(filter),
        })
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn list_recent_processes_json(
        &self,
        filter: Option<NativeRecentProcessFilter>,
    ) -> AsyncTask<RecentProcessesJsonTask> {
        AsyncTask::new(RecentProcessesJsonTask {
            database: self.database.clone(),
            filter: recent_filter(filter),
        })
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn upsert_streaming_turn(
        &self,
        process_id: String,
        content: String,
        streaming: bool,
        timeline: String,
        timestamp: String,
    ) -> AsyncTask<UpsertStreamingTurnTask> {
        AsyncTask::new(UpsertStreamingTurnTask {
            database: self.database.clone(),
            input: StreamingTurnInput { process_id, content, streaming, timeline, timestamp },
        })
    }
}
