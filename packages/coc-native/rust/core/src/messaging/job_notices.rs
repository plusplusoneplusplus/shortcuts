//! The notices coc-server owes the jobs a chat app started: the saved half of
//! coc's `server/messaging/job-notices.ts`. A job's row names each task whose
//! end is still to be told (`pending`), the one being told (`sending`) and
//! those that were (`done`), so that a task is told at most once.

use super::job_ledger::{jobs_to_keep, read_ledger};
use super::saved_rows::{Row, RowKey, SavedRows};
use crate::devtunnel::js::utf16_prefix;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::storage_snapshot::layout::repo_data_path;
use crate::store::task_group_domain::now_iso;

const FILE: &str = "messaging-job-notices-native.json";
/// Written before the WhatsApp transport was replaced.
const ARCHIVED_FILE: &str = "messaging-job-notices.json";
/// Ended tasks, and notices, remembered per job.
const MAX_DONE: usize = 50;
/// The longest result kept for a notice, in UTF-16 units.
const MAX_RESULT: usize = 16_000;

/// Names a job for as long as its [`JobLedger`] is open.
pub type JobKey = RowKey;

/// The notice that an automatic compaction started, in place of a task.
pub fn start_of(task_id: &str) -> String {
    format!("{task_id}:start")
}

/// A job's row, as saved.
#[derive(Clone, Debug, PartialEq)]
pub struct Job(pub Js);

impl Row for Job {
    fn from_saved(row: Js) -> Self {
        Self(row)
    }

    fn saved(&self) -> &Js {
        &self.0
    }
}

/// A notice that is still to be posted.
#[derive(Clone, Debug, PartialEq)]
pub struct Pending {
    pub task_id: String,
    /// `completed`, `failed`, `cancelled`, or `running` for a start.
    pub status: String,
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

fn list(value: &Js, key: &str) -> Vec<Js> {
    match value.get(key) {
        Some(Js::Arr(items)) => items.clone(),
        _ => Vec::new(),
    }
}

impl Job {
    fn new(workspace_id: &str, chat_id: &str, origin: Js, rest: Vec<(&str, Js)>) -> Self {
        let mut row = vec![
            ("processId", Js::str(chat_id)),
            ("workspaceId", Js::str(workspace_id)),
            ("origin", origin),
        ];
        row.extend(rest);
        Self(Js::obj(row))
    }

    pub fn text(&self, key: &str) -> String {
        text(&self.0, key).unwrap_or_default()
    }

    pub fn origin(&self) -> Js {
        self.0.prop("origin")
    }

    /// The bridge that started it.
    pub fn platform(&self) -> String {
        text(&self.origin(), "connector").unwrap_or_default()
    }

    /// The one task it is about; a job without one tells of each of its turns.
    pub fn task(&self) -> Option<String> {
        text(&self.0, "taskId").filter(|id| !id.is_empty())
    }

    /// The answer after which it compacts, for an automatic compaction.
    pub fn compacts_after(&self) -> Option<f64> {
        match self.0.prop("autoCompact").prop("turnIndex") {
            Js::Num(index) => Some(index),
            _ => None,
        }
    }

    pub fn compaction_started(&self) -> bool {
        self.0.prop("autoCompact").prop("started").truthy()
    }

    /// The result it hands on, in place of its own end.
    pub fn result(&self) -> Option<Js> {
        Some(self.0.prop("result")).filter(Js::truthy)
    }

    pub fn pending(&self) -> Vec<Pending> {
        let entries = list(&self.0, "pending");
        let entry = |entry: &Js| Pending {
            task_id: text(entry, "taskId").unwrap_or_default(),
            status: text(entry, "status").unwrap_or_default(),
        };
        entries.iter().map(entry).collect()
    }

    pub fn is_done(&self, task_id: &str) -> bool {
        list(&self.0, "done").contains(&Js::str(task_id))
    }

    pub fn has_history(&self) -> bool {
        !list(&self.0, "done").is_empty() || !list(&self.0, "pending").is_empty()
    }

    /// Whether the end of this task was told, or will be.
    pub fn knows(&self, task_id: &str) -> bool {
        self.is_done(task_id)
            || text(&self.0, "sending").as_deref() == Some(task_id)
            || self.pending().iter().any(|entry| entry.task_id == task_id)
    }

    fn set_pending(&mut self, change: impl FnOnce(&mut Vec<Js>)) {
        let mut entries = list(&self.0, "pending");
        change(&mut entries);
        self.0.set("pending", Js::Arr(entries));
    }

    fn push(&mut self, key: &str, id: &str) {
        let mut ids = list(&self.0, key);
        ids.push(Js::str(id));
        ids.drain(..ids.len().saturating_sub(MAX_DONE));
        self.0.set(key, Js::Arr(ids));
    }

    pub fn owe(&mut self, task_id: &str, status: &str) {
        let entry = Js::obj(vec![("taskId", Js::str(task_id)), ("status", Js::str(status))]);
        self.set_pending(|entries| entries.push(entry));
    }

    pub fn owe_start(&mut self, task_id: &str) {
        let mut compaction = self.0.prop("autoCompact");
        compaction.set("started", Js::Bool(true));
        self.0.set("autoCompact", compaction);
        self.owe(&start_of(task_id), "running");
    }

    /// The first pending notice won't be posted.
    pub fn drop_first(&mut self) {
        if let Some(entry) = self.pending().first() {
            self.set_pending(|entries| drop(entries.remove(0)));
            self.push("done", &entry.task_id);
        }
    }

    /// The first pending notice is about to be posted.
    pub fn send_first(&mut self) {
        if let Some(entry) = self.pending().first() {
            self.set_pending(|entries| drop(entries.remove(0)));
            self.0.set("sending", Js::str(&entry.task_id));
        }
    }

    /// The notice was posted as `message_id`, or nobody knows.
    pub fn sent(&mut self, task_id: &str, message_id: Option<&str>) {
        self.0.set("sending", Js::Undef);
        self.push("done", task_id);
        if let Some(message_id) = message_id {
            self.push("noticeIds", message_id);
        }
    }

    /// The notice was not posted, so it is owed again.
    pub fn not_sent(&mut self, entry: &Pending) {
        self.0.set("sending", Js::Undef);
        let entry =
            Js::obj(vec![("taskId", Js::str(&entry.task_id)), ("status", Js::str(&entry.status))]);
        self.set_pending(|entries| entries.insert(0, entry));
    }

    /// Ends a notice that a restart cut off: it may have arrived.
    pub fn settle(&mut self) -> bool {
        let sending = text(&self.0, "sending").filter(|id| !id.is_empty());
        if let Some(task) = &sending {
            self.sent(task, None);
        }
        sending.is_some()
    }
}

/// A job to tell the end of.
#[derive(Clone, Debug, Default)]
pub struct NewJob {
    pub workspace_id: String,
    pub chat_id: String,
    pub origin: Js,
    /// Only this task's end; otherwise that of every turn.
    pub task_id: Option<String>,
    /// For an automatic compaction, the answer it follows.
    pub compacts_after: Option<f64>,
}

/// A job's result, to post as its parent worded it.
#[derive(Clone, Debug, Default)]
pub struct JobResult {
    pub workspace_id: String,
    pub chat_id: String,
    pub origin: Js,
    pub receipt_id: String,
    pub repo: String,
    pub title: String,
    pub body: String,
    pub status: String,
}

pub struct JobLedger(SavedRows<Job>);

impl JobLedger {
    pub fn new(data_dir: &str) -> Self {
        Self(SavedRows::new(data_dir, FILE, |data_dir, workspace_id| {
            let file = |name: &str| repo_data_path(data_dir, workspace_id, name);
            read_ledger(&file(FILE), &file(ARCHIVED_FILE), workspace_id)
        }))
    }

    /// The jobs of one workspace, or of all that were read.
    pub fn jobs(&mut self, workspace_id: Option<&str>) -> Result<Vec<(JobKey, Job)>, String> {
        match workspace_id {
            Some(workspace_id) => self.0.of(workspace_id).cloned(),
            None => Ok(self.0.entries().map(|(key, job)| (key, job.clone())).collect()),
        }
    }

    pub fn get(&self, key: JobKey) -> Option<&Job> {
        self.0.get(key)
    }

    /// Changes a job and saves it. A change that can't be saved stays in
    /// memory: what it records did happen.
    pub fn record(&mut self, key: JobKey, change: impl FnOnce(&mut Job)) -> Result<(), String> {
        self.0.change(key, change)
    }

    /// Changes a job and saves it, or does neither.
    pub fn plan(&mut self, key: JobKey, change: impl FnOnce(&mut Job)) -> Result<(), String> {
        let before = self.get(key).cloned();
        let saved = self.0.change(key, change);
        if let (Err(_), Some(before), Some(job)) = (&saved, before, self.0.get_mut(key)) {
            *job = before;
        }
        saved
    }

    /// Follows a job, unless it does already. Old jobs make room.
    pub fn track(&mut self, new: &NewJob) -> Result<(), String> {
        let rows = self.0.of(&new.workspace_id)?;
        if rows
            .iter()
            .any(|(_, job)| job.text("processId") == new.chat_id && job.task() == new.task_id)
        {
            return Ok(());
        }
        let created: Vec<f64> =
            rows.iter().map(|(_, job)| date_parse(&job.text("createdAt"))).collect();
        let now = now_iso();
        let keep = jobs_to_keep(&created, date_parse(&now));
        let mut at = 0..;
        rows.retain(|_| at.next().is_some_and(|at| keep.contains(&at)));
        let mut rest = Vec::new();
        if let Some(task) = &new.task_id {
            rest.push(("taskId", Js::str(task)));
            if let Some(turn) = new.compacts_after {
                rest.push(("autoCompact", Js::obj(vec![("turnIndex", Js::Num(turn))])));
            }
        }
        rest.extend([
            ("createdAt", Js::Str(now)),
            ("done", Js::Arr(Vec::new())),
            ("pending", Js::Arr(Vec::new())),
            ("noticeIds", Js::Arr(Vec::new())),
        ]);
        let job = Job::new(&new.workspace_id, &new.chat_id, new.origin.clone(), rest);
        self.0.add(&new.workspace_id, job).map(drop)
    }

    /// Owes a result, once; `false` if it was known already.
    pub fn queue_result(&mut self, new: &JobResult) -> Result<bool, String> {
        let rows = self.0.of(&new.workspace_id)?;
        if rows
            .iter()
            .any(|(_, job)| job.result().is_some() && job.text("taskId") == new.receipt_id)
        {
            return Ok(false);
        }
        let result = Js::obj(vec![
            ("repo", Js::str(&new.repo)),
            ("title", Js::str(&new.title)),
            ("body", Js::Str(utf16_prefix(&new.body, MAX_RESULT))),
            ("status", Js::str(&new.status)),
        ]);
        let mut job = Job::new(
            &new.workspace_id,
            &new.chat_id,
            new.origin.clone(),
            vec![
                ("taskId", Js::str(&new.receipt_id)),
                ("createdAt", Js::Str(now_iso())),
                ("done", Js::Arr(Vec::new())),
                ("noticeIds", Js::Arr(Vec::new())),
                ("pending", Js::Arr(Vec::new())),
                ("result", result),
            ],
        );
        job.owe(&new.receipt_id, &new.status);
        self.0.add(&new.workspace_id, job).map(|_| true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> (tempfile::TempDir, JobLedger) {
        let directory = tempfile::tempdir().unwrap();
        let ledger = JobLedger::new(directory.path().to_str().unwrap());
        (directory, ledger)
    }

    fn job(chat: &str) -> NewJob {
        let origin = Js::obj(vec![("connector", Js::str("teams")), ("chatKey", Js::str("T"))]);
        NewJob { workspace_id: "w".into(), chat_id: chat.into(), origin, ..NewJob::default() }
    }

    #[test]
    fn what_cannot_be_saved_is_undone_unless_it_happened() {
        let (directory, mut ledger) = open();
        ledger.track(&job("a")).unwrap();
        let (key, _) = ledger.jobs(None).unwrap()[0].clone();
        ledger.record(key, |job| job.owe("t", "completed")).unwrap();
        // A folder in the file's place.
        let file = repo_data_path(directory.path().to_str().unwrap(), "w", FILE);
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir_all(std::path::Path::new(&file).join("full")).unwrap();

        assert!(ledger.plan(key, Job::send_first).is_err());
        assert_eq!(ledger.get(key).unwrap().pending().len(), 1);
        assert!(ledger.track(&job("b")).is_err());
        assert_eq!(ledger.jobs(Some("w")).unwrap().len(), 1);
        assert!(ledger.record(key, Job::drop_first).is_err());
        assert!(ledger.get(key).unwrap().is_done("t"));
    }

    #[test]
    fn a_result_never_ends_in_half_a_character() {
        let (directory, mut ledger) = open();
        let result = JobResult {
            workspace_id: "w".into(),
            chat_id: "a".into(),
            origin: job("a").origin,
            receipt_id: "r".into(),
            body: format!("{}\u{1f600}", "x".repeat(MAX_RESULT - 1)),
            status: "completed".into(),
            ..JobResult::default()
        };
        assert!(ledger.queue_result(&result).unwrap());
        let mut again = JobLedger::new(directory.path().to_str().unwrap());
        let (_, saved) = again.jobs(Some("w")).unwrap()[0].clone();
        assert!(text(&saved.result().unwrap(), "body").unwrap().ends_with("x\u{fffd}"));
        assert!(!again.queue_result(&result).unwrap());
    }
}
