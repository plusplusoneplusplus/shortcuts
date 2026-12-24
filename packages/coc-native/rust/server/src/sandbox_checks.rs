//! What is looked at regularly while this process owns the sandboxes
//! (`COC_STORE_OWNER_SANDBOXES=server`): the free disk space each minute and
//! each sandbox's size, pull requests that merged or closed elsewhere,
//! sandboxes whose work is done, and each hour the idle ones and the spare
//! checkouts. Was the `sandboxes:*` background jobs of coc's
//! `routes/index.ts` and what they call in
//! `server/sandboxes/sandbox-service.ts`; Node runs them only for sandboxes of
//! its own.
//!
//! Node recovers the sandboxes when it starts and says when that is done
//! (`sandbox-recovered`). The settings come with its `sandbox-context` answer,
//! asked before each look. A failed look is logged and tried again next time.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::Host;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run;
use serde_json::{json, Value};

use crate::rpc::query_and_wait;
use crate::services::sandbox_messages::{items, text};
use crate::services::sandbox_reads::{refused, rule, unreadable, Reads};
use crate::services::sandbox_service::{
    blocking, chat_facts, read_records, Checks, Context, Measurement,
};
use crate::services::sandbox_writes::status_is;
use crate::services::{failed, Answer, Code};

const DISK_SPACE_EVERY: Duration = Duration::from_secs(60);
const DISK_SCAN_EVERY: Duration = Duration::from_secs(30 * 60);
const PULL_REQUESTS_EVERY: Duration = Duration::from_secs(60);
const IDLE_EVERY: Duration = Duration::from_secs(60 * 60);
const LOOKING_AT_PULL_REQUESTS: &str = "looking at the sandboxes' pull requests";
/// How much more than the limit must be free before the warning goes.
const CLEARED_BY: f64 = 2.0 * 1024.0 * 1024.0 * 1024.0;
/// How many sandboxes a disk warning names.
const LARGEST: usize = 3;

/// The last disk scan and whether the disk was low; cheap to clone.
#[derive(Clone, Default)]
pub struct DiskState(Arc<Disk>);

#[derive(Default)]
struct Disk {
    sizes: Mutex<HashMap<String, Size>>,
    low: Mutex<bool>,
    /// Held by the scan that runs: a slow one is not joined by the next.
    scanning: tokio::sync::Mutex<()>,
}

#[derive(Clone, Debug)]
struct Size {
    /// `None` when the last scan could not read the folder.
    bytes: Option<f64>,
    measured_at: String,
    /// The last size that was read, and when.
    known: Option<(f64, String)>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl DiskState {
    /// The last scan, by sandbox id.
    pub fn measurements(&self) -> HashMap<String, Measurement> {
        let sizes = lock(&self.0.sizes);
        let measured = sizes.iter().map(|(id, size)| {
            let measured_at = Value::String(size.measured_at.clone());
            (id.clone(), Measurement { measured_at, size_bytes: size.bytes })
        });
        measured.collect()
    }

    /// Note the free space; answers whether the disk just became low.
    fn note(&self, enabled: bool, free: Option<f64>, wanted: f64) -> bool {
        let mut low = lock(&self.0.low);
        let was = *low;
        *low = is_low(was, enabled, free, wanted);
        *low && !was
    }

    fn keep(&self, id: String, measured_at: String, bytes: Option<f64>, next: &mut Sizes) {
        let known = match bytes {
            Some(bytes) => Some((bytes, measured_at.clone())),
            None => lock(&self.0.sizes).get(&id).and_then(|size| size.known.clone()),
        };
        next.insert(id, Size { bytes, measured_at, known });
    }
}

type Sizes = HashMap<String, Size>;

fn is_low(was: bool, enabled: bool, free: Option<f64>, wanted: f64) -> bool {
    match free {
        _ if !enabled => false,
        None => was,
        Some(free) => free < wanted + if was { CLEARED_BY } else { 0.0 },
    }
}

/// The disk space `root` takes, its hard links counted once and its symbolic
/// links not followed. What goes away meanwhile counts nothing.
fn allocated_bytes(root: &Path) -> std::io::Result<f64> {
    let mut total = 0_u64;
    let mut linked = HashSet::new();
    let mut pending = vec![root.to_owned()];
    while let Some(file) = pending.pop() {
        let mut read = || {
            let about = std::fs::symlink_metadata(&file)?;
            if about.is_dir() {
                for entry in std::fs::read_dir(&file)? {
                    pending.push(entry?.path());
                }
            }
            std::io::Result::Ok(about)
        };
        match read() {
            Ok(about) => {
                if about.is_dir() || other_names(&about).is_none_or(|file| linked.insert(file)) {
                    total += space(&about);
                }
            }
            Err(error) if file != root && error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(total as f64)
}

/// What names a file that has more than one hard link.
#[cfg(unix)]
fn other_names(about: &std::fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    (about.nlink() > 1).then(|| (about.dev(), about.ino()))
}

/// Windows only tells about links of an opened file: each name counts.
#[cfg(not(unix))]
fn other_names(_: &std::fs::Metadata) -> Option<(u64, u64)> {
    None
}

#[cfg(unix)]
fn space(about: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    about.blocks() * 512
}

#[cfg(not(unix))]
fn space(about: &std::fs::Metadata) -> u64 {
    about.len()
}

/// Look now and then, until this process ends.
pub async fn start(reads: Reads, stop: tokio_util::sync::CancellationToken) {
    let answer = crate::startup_retry::until_ready(
        &stop,
        "[coc-server] sandbox checks: waiting for recovery",
        || async { query_and_wait(&reads.node, "sandbox-recovered", &json!({})).await },
    )
    .await;
    if !answer.is_some_and(|answer| answer["host"] == true) {
        return;
    }
    let first = reads.clone();
    tokio::spawn(async move {
        tokio::join!(
            logged("measuring the sandboxes", first.scan_disk()),
            logged("making spare checkouts", first.prewarm()),
            logged(LOOKING_AT_PULL_REQUESTS, first.refresh_pull_requests()),
        )
    });
    every(DISK_SPACE_EVERY, "looking at the free disk space", &reads, Reads::check_disk);
    every(DISK_SCAN_EVERY, "measuring the sandboxes", &reads, |reads| async move {
        reads.scan_disk().await
    });
    every(PULL_REQUESTS_EVERY, LOOKING_AT_PULL_REQUESTS, &reads, |reads| async move {
        reads.refresh_pull_requests().await?;
        reads.release_finished().await.map(|_| ())
    });
    every(IDLE_EVERY, "closing idle sandboxes", &reads, |reads| async move {
        reads.sweep_idle().await?;
        reads.prewarm().await
    });
}

fn every<F: Future<Output = Result<(), Answer>> + Send>(
    pause: Duration,
    what: &'static str,
    reads: &Reads,
    look: impl Fn(Reads) -> F + Send + Sync + 'static,
) {
    let reads = reads.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(pause).await;
            logged(what, look(reads.clone())).await;
        }
    });
}

async fn logged(what: &str, look: impl Future<Output = Result<(), Answer>>) {
    if let Err(answer) = look.await {
        eprintln!("[coc-server] {what}: {}", why(&answer));
    }
}

fn why(answer: &Answer) -> &str {
    match answer {
        Answer::Error(error) => &error.message,
        _ => "the chat database is not open",
    }
}

impl Reads {
    async fn context(&self) -> Result<Context, Answer> {
        Context::ask(&self.node, &Default::default()).await
    }

    /// The records of the sandboxes that still exist.
    async fn existing(&self) -> Result<Vec<Js>, Answer> {
        let database = self.store()?.database;
        blocking(move || read_records(&database)).await.map_err(unreadable)
    }

    async fn check_disk(self) -> Result<(), Answer> {
        let context = self.context().await?;
        let (engine, _) = self.engine()?;
        let free = engine.call("diskFreeBytes", Js::obj(vec![])).await.map_err(refused)?;
        self.note_free(context.checks()?, &free);
        Ok(())
    }

    /// Notes the free space and measures the sandboxes when it became low.
    fn note_free(&self, limits: &Checks, free: &Js) {
        let Some(sandboxes) = &self.sandboxes else { return };
        let free = if let Js::Num(free) = free { Some(*free) } else { None };
        if sandboxes.disk().note(limits.disk_warnings, free, limits.min_free_bytes) {
            let reads = self.clone();
            tokio::spawn(async move {
                logged("measuring the sandboxes", reads.scan_disk()).await;
            });
        }
    }

    /// The disk warnings of `GetSandboxCapacity`, as Node's
    /// `SandboxManagerStatus.diskWarnings`, given the free space just read.
    pub async fn disk_warnings(&self, context: &Context, free: &Js) -> Result<Js, Answer> {
        let limits = context.checks()?;
        self.note_free(limits, free);
        let disk = self.sandboxes.as_ref().map(|sandboxes| sandboxes.disk().clone());
        let disk = disk.unwrap_or_default();
        let mut largest = Vec::new();
        if limits.disk_warnings {
            let records = self.existing().await?;
            let sizes = lock(&disk.0.sizes).clone();
            let known = records.into_iter().filter(|record| !status_is(record, "parked"));
            let known = known.filter_map(|record| {
                Some((sizes.get(&text(&record.prop("id")))?.known.clone()?, record))
            });
            let mut known: Vec<_> = known.collect();
            known.sort_by(|((a, _), _), ((b, _), _)| b.total_cmp(a));
            known.truncate(LARGEST);
            let database = self.store()?.database;
            let named = blocking(move || {
                known
                    .into_iter()
                    .map(|((bytes, at), record)| {
                        let chats = chat_facts(&database, &record.prop("workspaceId"))?;
                        let chat = items(&chats).first().map_or(Js::Undef, |chat| chat.prop("id"));
                        Ok(Js::obj(vec![
                            ("id", record.prop("id")),
                            ("title", record.prop("title")),
                            ("sizeBytes", Js::Num(bytes)),
                            ("measuredAt", Js::Str(at)),
                            ("processId", chat),
                        ]))
                    })
                    .collect()
            });
            largest = named.await.map_err(unreadable)?;
        }
        let low = *lock(&disk.0.low);
        Ok(Js::obj(vec![
            ("enabled", Js::Bool(limits.disk_warnings)),
            ("hostName", Js::str(&limits.host_name)),
            ("minFreeBytes", Js::Num(limits.min_free_bytes)),
            ("maxSandboxBytes", Js::Num(limits.max_sandbox_bytes)),
            ("lowFree", Js::Bool(low)),
            ("largest", Js::Arr(largest)),
        ]))
    }

    /// Measure every sandbox's folder, unless that is going on already.
    async fn scan_disk(&self) -> Result<(), Answer> {
        let Some(sandboxes) = &self.sandboxes else { return Ok(()) };
        let disk = sandboxes.disk().clone();
        let Ok(_scanning) = disk.0.scanning.try_lock() else { return Ok(()) };
        let mut next = HashMap::new();
        for record in self.existing().await? {
            if status_is(&record, "parked") {
                continue;
            }
            let (id, root) = (text(&record.prop("id")), text(&record.prop("rootPath")));
            let size = blocking(move || {
                allocated_bytes(Path::new(&root)).map_err(|error| error.to_string())
            });
            let size = size.await.inspect_err(|error| {
                eprintln!("[coc-server] sandbox {id} was not measured: {error}");
            });
            disk.keep(id, iso_from_millis(now_millis()), size.ok(), &mut next);
        }
        *lock(&disk.0.sizes) = next;
        Ok(())
    }

    async fn prewarm(&self) -> Result<(), Answer> {
        let (engine, _) = self.engine()?;
        engine.call("prewarm", Js::obj(vec![])).await.map(|_| ()).map_err(refused)
    }

    /// Close the sandboxes nobody used for a while or whose chats are all
    /// resolved, and delete the ones closed long ago and unused clones. With
    /// hosting off only this server's own.
    async fn sweep_idle(&self) -> Result<(), Answer> {
        let context = self.context().await?;
        let (engine, _) = self.engine()?;
        let days = context.checks()?.idle_days;
        let args = vec![("idleDays", Js::Num(days)), ("localOnly", Js::Bool(!context.enabled))];
        let released = engine.call("sweepIdle", Js::obj(args)).await.map_err(refused)?;
        for id in items(&released).iter().map(text) {
            eprintln!("[coc-server] sandbox {id} was closed in the hourly check ({days} days)");
            let record = self.record(&id).await?;
            if record != Js::Undef {
                self.resolve_chats(&record).await?;
            }
        }
        Ok(())
    }

    /// Read again every pull request that was open or a draft, and save those
    /// that merged or closed meanwhile.
    async fn refresh_pull_requests(&self) -> Result<(), Answer> {
        for record in self.existing().await? {
            let (id, rules) = (text(&record.prop("id")), self.rules()?);
            let args = Js::obj(vec![("record", record)]);
            let changed = run("pullRequests.changed", &args, &Js::obj(vec![]), &rules).await;
            let changed = changed
                .map_err(|error| failed("reading a sandbox's pull requests", error.message))?;
            if items(&changed).is_empty() {
                continue;
            }
            // Read again, so a change made meanwhile is not lost.
            let latest = self.record(&id).await?;
            if latest == Js::Undef || status_is(&latest, "removed") {
                continue;
            }
            let args = Js::obj(vec![("record", latest), ("changed", changed)]);
            let latest = rule("pullRequests.recordChanged", args).map_err(unreadable)?;
            let saved = rules.engine.call("putRecord", vec![latest.clone()]).await;
            saved.map_err(|error| failed("saving the sandbox", error.message))?;
            // A squash merge leaves the commits on no remote branch: they count no more.
            self.count_unpushed(&id, latest).await?;
        }
        Ok(())
    }

    /// Close the sandboxes whose work is done, which resolves their chats, and
    /// those that are idle without a pull request, whose chats stay as they
    /// are. Their branches stay, and a new message brings them back. Answers
    /// the ids closed. With hosting off only this server's own.
    pub async fn release_finished(&self) -> Result<Vec<String>, Answer> {
        let context = self.context().await?;
        let mut released = Vec::new();
        for record in self.existing().await? {
            let ours = context.enabled || record.prop("local") == Js::Bool(true);
            if !status_is(&record, "ready") || !ours {
                continue;
            }
            let id = text(&record.prop("id"));
            match self.release_if_finished(&id, record).await {
                Ok(Some(why)) => {
                    eprintln!("[coc-server] sandbox {id} was closed: {why}");
                    released.push(id);
                }
                Ok(None) => {}
                // A chat started meanwhile or something is still open in it: next time.
                Err(Answer::Error(error)) if error.code == Code::FailedPrecondition => {}
                Err(answer) => {
                    eprintln!("[coc-server] sandbox {id} was not closed: {}", why(&answer));
                }
            }
        }
        Ok(released)
    }

    async fn release_if_finished(
        &self,
        id: &str,
        record: Js,
    ) -> Result<Option<&'static str>, Answer> {
        let rules = self.rules()?;
        let (database, workspace) = (rules.database.clone(), record.prop("workspaceId"));
        let chats = blocking(move || chat_facts(&database, &workspace)).await;
        let chats = chats.map_err(unreadable)?;
        let args = Js::obj(vec![("record", record), ("chats", chats)]);
        let now = Js::obj(vec![("nowMs", Js::Num(now_millis() as f64))]);
        let finished = run("host.finished", &args, &now, &rules).await;
        let finished =
            finished.map_err(|error| failed("looking whether it is done", error.message))?;
        if !finished.truthy() {
            return Ok(None);
        }
        let options = Js::obj(vec![("park", Js::str("always")), ("automatic", Js::Bool(true))]);
        let closed = self.change("release", id, vec![("options", options)]).await?;
        let closed = self.count_unpushed(id, closed).await?;
        if finished != Js::str("done") {
            return Ok(Some("idle"));
        }
        self.resolve_chats(&closed).await?;
        Ok(Some("work done"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_low_disk_is_told_once_and_until_there_is_clearly_more() {
        assert!(is_low(false, true, Some(24.0), 25.0));
        assert!(!is_low(false, true, Some(25.0), 25.0));
        assert!(!is_low(false, true, None, 25.0));
        assert!(is_low(true, true, None, 25.0));
        assert!(is_low(true, true, Some(25.0 + CLEARED_BY - 1.0), 25.0));
        assert!(!is_low(true, true, Some(25.0 + CLEARED_BY), 25.0));
        assert!(!is_low(true, false, Some(1.0), 25.0));
        let disk = DiskState::default();
        assert!(disk.note(true, Some(1.0), 25.0));
        assert!(!disk.note(true, Some(1.0), 25.0));
    }

    #[test]
    fn a_size_that_cannot_be_read_keeps_the_last_one() {
        let disk = DiskState::default();
        let mut next = HashMap::new();
        disk.keep("a".into(), "one".into(), Some(5.0), &mut next);
        *lock(&disk.0.sizes) = next;
        let mut next = HashMap::new();
        disk.keep("a".into(), "two".into(), None, &mut next);
        let size = &next["a"];
        assert_eq!((size.bytes, size.measured_at.as_str()), (None, "two"));
        assert_eq!(size.known, Some((5.0, "one".to_owned())));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_counts_its_blocks_with_hard_links_once_and_links_not_followed() {
        let box_ = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::fs::write(elsewhere.path().join("big"), vec![1; 1 << 20]).unwrap();
        let build = box_.path().join("build");
        std::fs::create_dir(&build).unwrap();
        std::fs::write(build.join("object"), vec![1; 64 << 10]).unwrap();
        let once = allocated_bytes(box_.path()).unwrap();
        assert!(once >= f64::from(64 << 10), "{once}");
        std::fs::hard_link(build.join("object"), build.join("again")).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), box_.path().join("link")).unwrap();
        let twice = allocated_bytes(box_.path()).unwrap();
        assert!(twice < once + f64::from(32 << 10), "{once} {twice}");
        assert!(allocated_bytes(&box_.path().join("nothing")).is_err());
    }
}
