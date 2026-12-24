//! forge's `GitOpsStore`: per-workspace git operation jobs (pull, push, fetch,
//! rebase, ...) in `<dataDir>/repos/<workspaceId>/git-ops.json` — was
//! `git/git-ops-store.ts`.
//!
//! Jobs are JSON objects kept as given (`transcripts::json::Json`, so key
//! order survives) and written as `JSON.stringify(jobs, null, 2)` through a
//! `.tmp` file and a rename, retried on transient errors. Writes of one store
//! are serialized; a file that is missing or does not parse reads as no jobs.
//!
//! One process owns the store (`git_ops` in `coc_base::store_owner`). Node's
//! wrapper runs every operation through [`GitOpsStore::call`], in the addon or
//! in `coc-server` over the internal channel.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::ado::request::pretty_json;
use crate::transcripts::json::Json;

/// Jobs kept per workspace when none is configured.
pub const DEFAULT_MAX_JOBS: usize = 10;
const WRITE_ATTEMPTS: u32 = 3;
const RETRY_DELAY_MS: u64 = 100;
const RETRY_MAX_DELAY_MS: u64 = 2000;

pub struct GitOpsStore {
    data_dir: PathBuf,
    max_jobs: usize,
    writes: Mutex<()>,
}

fn field_str<'a>(job: &'a Json, key: &str) -> Option<&'a str> {
    job.get(key).and_then(Json::as_str)
}

fn is_running(job: &Json) -> bool {
    field_str(job, "status") == Some("running")
}

/// Node's error code for a write failure worth retrying.
fn retryable(error: &std::io::Error) -> Option<&'static str> {
    match error.kind() {
        ErrorKind::PermissionDenied => {
            Some(if error.raw_os_error() == Some(1) { "EPERM" } else { "EACCES" })
        }
        ErrorKind::ResourceBusy => Some("EBUSY"),
        _ => match error.raw_os_error() {
            #[cfg(unix)]
            Some(code) if code == 37 /* ENOLCK (Linux) */ || code == 77 /* ENOLCK (macOS) */ => {
                Some("ENOLCK")
            }
            Some(5) if cfg!(unix) => Some("EIO"),
            _ => None,
        },
    }
}

impl GitOpsStore {
    pub fn new(data_dir: impl Into<PathBuf>, max_jobs: usize) -> Self {
        GitOpsStore { data_dir: data_dir.into(), max_jobs, writes: Mutex::new(()) }
    }

    fn file(&self, workspace_id: &str) -> PathBuf {
        self.data_dir.join("repos").join(workspace_id).join("git-ops.json")
    }

    fn read(&self, workspace_id: &str) -> Vec<Json> {
        std::fs::read_to_string(self.file(workspace_id))
            .ok()
            .and_then(|text| Json::parse(&text))
            .and_then(|json| match json {
                Json::Arr(jobs) => Some(jobs),
                _ => None,
            })
            .unwrap_or_default()
    }

    /// Atomic write; `warnings` gets one line per retry.
    fn write(
        &self,
        workspace_id: &str,
        jobs: Vec<Json>,
        warnings: &mut Vec<String>,
    ) -> Result<(), String> {
        let file = self.file(workspace_id);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = PathBuf::from(format!("{}.tmp", file.display()));
        let text = pretty_json(&Json::Arr(jobs));
        let attempt_write = |tmp: &Path| -> std::io::Result<()> {
            std::fs::write(tmp, &text)?;
            std::fs::rename(tmp, &file)
        };
        let mut last: Option<std::io::Error> = None;
        for attempt in 1..=WRITE_ATTEMPTS {
            if attempt > 1 {
                let code = last.as_ref().and_then(retryable).unwrap_or("unknown");
                warnings.push(format!(
                    "Retrying atomic write (attempt {attempt}/{WRITE_ATTEMPTS}) after {code}"
                ));
            }
            match attempt_write(&tmp) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    if retryable(&error).is_none() {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(error.to_string());
                    }
                    last = Some(error);
                    if attempt < WRITE_ATTEMPTS {
                        let delay = (RETRY_DELAY_MS << (attempt - 1)).min(RETRY_MAX_DELAY_MS);
                        std::thread::sleep(Duration::from_millis(delay));
                    }
                }
            }
        }
        let _ = std::fs::remove_file(&tmp);
        Err(format!("atomic write git-ops.json.tmp failed after {WRITE_ATTEMPTS} attempts"))
    }

    /// Running jobs plus the most recent terminal ones, at most `max_jobs`.
    fn prune(&self, jobs: Vec<Json>) -> Vec<Json> {
        if jobs.len() <= self.max_jobs {
            return jobs;
        }
        let (running, terminal): (Vec<Json>, Vec<Json>) = jobs.into_iter().partition(is_running);
        // `slice(Math.max(0, length - keep))` with a negative `keep` counts
        // from the end, as JavaScript's `slice` does.
        let keep = self.max_jobs as i64 - running.len() as i64;
        let len = terminal.len() as i64;
        let start = if keep < 0 { (len - keep).min(len) } else { (len - keep).max(0) };
        let start = start.clamp(0, len) as usize;
        running.into_iter().chain(terminal.into_iter().skip(start)).collect()
    }

    /// Append `job` (an object with `workspaceId`), pruning old ones.
    pub fn create(&self, job: Json, warnings: &mut Vec<String>) -> Result<Json, String> {
        let workspace_id = field_str(&job, "workspaceId").unwrap_or("undefined").to_owned();
        let _guard = self.writes.lock().unwrap_or_else(|p| p.into_inner());
        let mut jobs = self.read(&workspace_id);
        jobs.push(job.clone());
        let jobs = self.prune(jobs);
        self.write(&workspace_id, jobs, warnings)?;
        Ok(job)
    }

    /// `{ ...job, ...set }` minus the `unset` keys (the TypeScript's
    /// `undefined` values, which `JSON.stringify` dropped).
    pub fn update(
        &self,
        workspace_id: &str,
        job_id: &str,
        set: &[(String, Json)],
        unset: &[String],
        warnings: &mut Vec<String>,
    ) -> Result<Option<Json>, String> {
        let _guard = self.writes.lock().unwrap_or_else(|p| p.into_inner());
        let mut jobs = self.read(workspace_id);
        let Some(index) = jobs.iter().position(|job| field_str(job, "id") == Some(job_id)) else {
            return Ok(None);
        };
        let mut entries = match &jobs[index] {
            Json::Obj(entries) => entries.clone(),
            _ => Vec::new(),
        };
        for (key, value) in set {
            match entries.iter_mut().find(|(k, _)| k == key) {
                Some(entry) => entry.1 = value.clone(),
                None => entries.push((key.clone(), value.clone())),
            }
        }
        entries.retain(|(key, _)| !unset.contains(key));
        jobs[index] = Json::Obj(entries);
        let updated = jobs[index].clone();
        self.write(workspace_id, jobs, warnings)?;
        Ok(Some(updated))
    }

    pub fn get_by_id(&self, workspace_id: &str, job_id: &str) -> Option<Json> {
        self.read(workspace_id).into_iter().find(|job| field_str(job, "id") == Some(job_id))
    }

    pub fn get_latest(&self, workspace_id: &str, op: Option<&str>) -> Option<Json> {
        self.read(workspace_id)
            .into_iter()
            .rfind(|job| op.is_none_or(|op| field_str(job, "op") == Some(op)))
    }

    pub fn get_running(&self, workspace_id: &str, op: Option<&str>) -> Vec<Json> {
        self.read(workspace_id)
            .into_iter()
            .filter(|job| is_running(job) && op.is_none_or(|op| field_str(job, "op") == Some(op)))
            .collect()
    }

    /// Mark every `running` job `interrupted` (a restart left it so);
    /// answers how many. `now` is the ISO time to stamp.
    pub fn mark_stale_running_jobs(
        &self,
        now: &str,
        warnings: &mut Vec<String>,
    ) -> Result<f64, String> {
        let Ok(entries) = std::fs::read_dir(self.data_dir.join("repos")) else { return Ok(0.0) };
        let mut names: Vec<String> = entries
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        let mut count = 0.0;
        for workspace_id in names {
            if !self.file(&workspace_id).exists() {
                continue;
            }
            let _guard = self.writes.lock().unwrap_or_else(|p| p.into_inner());
            let mut jobs = self.read(&workspace_id);
            let mut changed = false;
            for job in jobs.iter_mut().filter(|job| is_running(job)) {
                let Json::Obj(entries) = job else { continue };
                for (key, value) in [
                    ("status", "interrupted"),
                    ("finishedAt", now),
                    ("error", "Server restarted while operation was in progress"),
                ] {
                    match entries.iter_mut().find(|(k, _)| k == key) {
                        Some(entry) => entry.1 = Json::Str(value.into()),
                        None => entries.push((key.into(), Json::Str(value.into()))),
                    }
                }
                changed = true;
                count += 1.0;
            }
            if changed {
                self.write(&workspace_id, jobs, warnings)?;
            }
        }
        Ok(count)
    }

    /// Run operation `op` on `input` (JSON text) and answer
    /// `{"result": ..., "warnings": [...]}` as JSON text. Blocks on file I/O.
    pub fn call(&self, op: &str, input: &str) -> Result<String, String> {
        let input = Json::parse(input).ok_or("input is not JSON")?;
        let text = |key: &str| field_str(&input, key).unwrap_or_default();
        let kind = field_str(&input, "op");
        let mut warnings = Vec::new();
        let result = match op {
            "create" => {
                self.create(input.get("job").cloned().ok_or("job is missing")?, &mut warnings)?
            }
            "update" => {
                let set = match input.get("set") {
                    Some(Json::Obj(entries)) => entries.as_slice(),
                    _ => &[],
                };
                let unset = input.get("unset").and_then(Json::as_array).unwrap_or_default();
                let unset: Vec<String> =
                    unset.iter().filter_map(Json::as_str).map(str::to_owned).collect();
                self.update(text("workspaceId"), text("jobId"), set, &unset, &mut warnings)?
                    .unwrap_or(Json::Null)
            }
            "get_by_id" => self.get_by_id(text("workspaceId"), text("jobId")).unwrap_or(Json::Null),
            "get_latest" => self.get_latest(text("workspaceId"), kind).unwrap_or(Json::Null),
            "get_running" => Json::Arr(self.get_running(text("workspaceId"), kind)),
            "mark_stale_running_jobs" => {
                Json::Num(self.mark_stale_running_jobs(text("now"), &mut warnings)?)
            }
            _ => return Err(format!("unknown git ops store operation `{op}`")),
        };
        let warnings = Json::Arr(warnings.into_iter().map(Json::Str).collect());
        let answer = Json::Obj(vec![("result".into(), result), ("warnings".into(), warnings)]);
        Ok(answer.stringify())
    }
}

/// The operations [`GitOpsStore::call`] runs.
pub const OPERATIONS: [&str; 6] =
    ["create", "update", "get_by_id", "get_latest", "get_running", "mark_stale_running_jobs"];

#[cfg(test)]
mod tests {
    use super::*;

    fn job(id: &str, op: &str, status: &str) -> Json {
        Json::Obj(vec![
            ("id".into(), Json::Str(id.into())),
            ("workspaceId".into(), Json::Str("ws".into())),
            ("op".into(), Json::Str(op.into())),
            ("status".into(), Json::Str(status.into())),
        ])
    }

    fn ids(jobs: &[Json]) -> Vec<&str> {
        jobs.iter().map(|job| field_str(job, "id").unwrap()).collect()
    }

    #[test]
    fn pruning_keeps_every_running_job_and_the_newest_terminal_ones() {
        let dir = tempfile::tempdir().unwrap();
        let store = GitOpsStore::new(dir.path(), 3);
        let mut warnings = Vec::new();
        for (id, status) in [
            ("a", "success"),
            ("r1", "running"),
            ("b", "failed"),
            ("c", "success"),
            ("r2", "running"),
        ] {
            store.create(job(id, "pull", status), &mut warnings).unwrap();
        }
        let file = std::fs::read_to_string(dir.path().join("repos/ws/git-ops.json")).unwrap();
        let jobs = Json::parse(&file).unwrap();
        assert_eq!(ids(jobs.as_array().unwrap()), ["r1", "r2", "c"]);
        assert!(file.starts_with("[\n  {\n    \"id\": \"r1\""), "{file}");
        assert!(warnings.is_empty());
    }

    #[test]
    fn more_running_jobs_than_the_cap_drops_every_terminal_one() {
        let dir = tempfile::tempdir().unwrap();
        let store = GitOpsStore::new(dir.path(), 1);
        let mut warnings = Vec::new();
        for (id, status) in [("a", "success"), ("r1", "running"), ("r2", "running")] {
            store.create(job(id, "push", status), &mut warnings).unwrap();
        }
        assert_eq!(ids(&store.get_running("ws", None)), ["r1", "r2"]);
        assert!(store.get_by_id("ws", "a").is_none());
    }

    #[test]
    fn update_sets_and_unsets_keys_in_place_and_misses_unknown_jobs() {
        let dir = tempfile::tempdir().unwrap();
        let store = GitOpsStore::new(dir.path(), DEFAULT_MAX_JOBS);
        let mut warnings = Vec::new();
        store.create(job("a", "pull", "running"), &mut warnings).unwrap();
        let set = vec![
            ("status".to_owned(), Json::Str("success".into())),
            ("output".to_owned(), Json::Str("ok".into())),
        ];
        let updated =
            store.update("ws", "a", &set, &["op".to_owned()], &mut warnings).unwrap().unwrap();
        assert_eq!(field_str(&updated, "status"), Some("success"));
        assert_eq!(field_str(&updated, "output"), Some("ok"));
        assert_eq!(field_str(&updated, "op"), None);
        assert_eq!(store.update("ws", "missing", &set, &[], &mut warnings).unwrap(), None);
        assert_eq!(store.get_by_id("ws", "a"), Some(updated));
    }

    #[test]
    fn latest_filters_by_op_and_stale_running_jobs_are_interrupted() {
        let dir = tempfile::tempdir().unwrap();
        let store = GitOpsStore::new(dir.path(), DEFAULT_MAX_JOBS);
        let mut warnings = Vec::new();
        store.create(job("a", "pull", "running"), &mut warnings).unwrap();
        store.create(job("b", "push", "success"), &mut warnings).unwrap();
        assert_eq!(
            store.get_latest("ws", Some("pull")).as_ref().and_then(|j| field_str(j, "id")),
            Some("a")
        );
        assert_eq!(
            store.get_latest("ws", None).as_ref().and_then(|j| field_str(j, "id")),
            Some("b")
        );
        assert_eq!(store.get_latest("other", None), None);
        assert_eq!(
            store.mark_stale_running_jobs("2026-01-01T00:00:00.000Z", &mut warnings).unwrap(),
            1.0
        );
        let a = store.get_by_id("ws", "a").unwrap();
        assert_eq!(field_str(&a, "status"), Some("interrupted"));
        assert_eq!(field_str(&a, "finishedAt"), Some("2026-01-01T00:00:00.000Z"));
        assert!(store.get_running("ws", None).is_empty());
        assert_eq!(store.mark_stale_running_jobs("later", &mut warnings).unwrap(), 0.0);
    }

    #[test]
    fn an_unparseable_file_reads_as_no_jobs() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("repos/ws")).unwrap();
        std::fs::write(dir.path().join("repos/ws/git-ops.json"), "{not json").unwrap();
        let store = GitOpsStore::new(dir.path(), DEFAULT_MAX_JOBS);
        assert!(store.get_latest("ws", None).is_none());
        assert_eq!(store.mark_stale_running_jobs("now", &mut Vec::new()).unwrap(), 0.0);
    }
}
