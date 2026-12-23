//! The skills a workspace's chats can use, merged from every folder they are
//! read from. The first folder with a name wins: member repos of a project,
//! the repo, CoC's global folder, folders set globally, the workspace's extra
//! folders, then OneDrive.
//!
//! Folders can sit on slow storage, so all of them are read at once, lists
//! being built at the same time share a read, and OneDrive folders are waited
//! for only [`SLOW_FOLDER_WAIT`].

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_base::workspace::{ExecutionContext, Host, WorkspaceError};
use serde_json::{Map, Value};

use super::folder::{read_skill_folder, SkillEntry};
use super::json::skill_to_json_with;
use crate::forge_skills::node_path::{is_absolute, join};
use crate::repo_files::locale_compare;
use crate::storage_snapshot::layout::repo_data_path;

/// Where a repo keeps its skills.
const REPO_SKILLS: &str = ".github/skills";

/// How long a list waits for OneDrive folders, which can take seconds to
/// answer. A folder that is late counts with the skills it last had, and its
/// read finishes in the background for the next list.
pub const SLOW_FOLDER_WAIT: Duration = Duration::from_millis(300);

/// A repo whose skills a project's own workspace inherits.
#[derive(Debug, Clone, Default)]
pub struct MemberRepo {
    pub workspace_id: String,
    pub name: Option<String>,
    pub root_path: String,
}

/// Whose skills to list, and the folders coc looked up for it.
#[derive(Debug, Clone, Default)]
pub struct SkillListRequest {
    pub workspace_id: String,
    pub root_path: String,
    pub data_dir: Option<String>,
    pub home_dir: String,
    pub members: Vec<MemberRepo>,
    /// The workspace's extra folders, absolute or relative to its root.
    pub extra_folders: Vec<String>,
    /// Folders set for every workspace, absolute or under `~`; others are skipped.
    pub global_extra_folders: Vec<String>,
    pub one_drive_dirs: Vec<String>,
    /// Every workspace's id and root, to name the repo an extra folder belongs to.
    pub workspaces: Vec<(String, String)>,
}

/// A skill and the folder it was read from.
#[derive(Debug, Clone)]
pub struct ListedSkill {
    pub skill: SkillEntry,
    pub source: &'static str,
    pub source_repo_id: Option<String>,
    pub folder_path: String,
    pub folder_label: Option<String>,
}

impl ListedSkill {
    pub fn to_json(&self) -> String {
        let mut fields = vec![("source", self.source), ("folderPath", &self.folder_path)];
        fields.extend(self.source_repo_id.as_deref().map(|id| ("sourceRepoId", id)));
        fields.extend(self.folder_label.as_deref().map(|label| ("folderLabel", label)));
        skill_to_json_with(&self.skill, &fields)
    }
}

/// A folder to read and what its skills are listed as.
struct Folder {
    read: String,
    shown: String,
    source: &'static str,
    repo_id: Option<String>,
    label: Option<String>,
}

impl Folder {
    fn new(read: String, shown: String, source: &'static str) -> Folder {
        Folder { read, shown, source, repo_id: None, label: None }
    }
}

/// The folders themselves plus the two places skills usually sit inside one.
fn candidates(folder: &str) -> [String; 3] {
    [folder.to_owned(), join(&[folder, REPO_SKILLS]), join(&[folder, "skills"])]
}

fn expand_home(folder: &str, home: &str) -> String {
    match folder.strip_prefix("~/").or_else(|| folder.strip_prefix("~\\")) {
        Some(rest) => join(&[home, rest]),
        None if folder == "~" => home.to_owned(),
        None => folder.to_owned(),
    }
}

fn stands_alone(host: &Host, folder: &str) -> bool {
    is_absolute(folder)
        || matches!(host.resolve_context(Some(folder)), ExecutionContext::Wsl { .. })
}

/// Every folder of `request` but OneDrive's, first to win a name first.
fn folders(host: &Host, request: &SkillListRequest) -> Result<Vec<Folder>, WorkspaceError> {
    let repo_folder = |root: &str, source| -> Result<Folder, WorkspaceError> {
        Ok(Folder::new(
            host.resolve_path_for_host_filesystem(root, &[REPO_SKILLS])?,
            host.resolve_path_in_context(root, &[REPO_SKILLS]),
            source,
        ))
    };
    let mut out = Vec::new();
    for member in &request.members {
        out.push(Folder {
            repo_id: Some(member.workspace_id.clone()),
            label: member.name.clone().filter(|name| !name.is_empty()),
            ..repo_folder(&member.root_path, "repo-group-member")?
        });
    }
    out.push(repo_folder(&request.root_path, "repo")?);
    if let Some(data_dir) = &request.data_dir {
        let global = join(&[data_dir, "skills"]);
        out.push(Folder::new(global.clone(), global, "global"));
    }
    for folder in &request.global_extra_folders {
        let folder = expand_home(folder, &request.home_dir);
        if folder.trim().is_empty() || !stands_alone(host, &folder) {
            continue;
        }
        let Ok(read) = host.resolve_path_for_host_filesystem(&folder, &[]) else {
            continue;
        };
        for (read, shown) in candidates(&read).into_iter().zip(candidates(&folder)) {
            out.push(Folder::new(read, shown, "global-extra-folder"));
        }
    }
    let repo_of = |folder: &str| {
        let folder = host.normalize_execution_path(folder);
        let other = request.workspaces.iter().find(|(id, root)| {
            let skills = host.resolve_path_in_context(root, &[REPO_SKILLS]);
            *id != request.workspace_id && host.normalize_execution_path(&skills) == folder
        });
        other.map(|(id, _)| id.clone())
    };
    for folder in &request.extra_folders {
        let (read, shown) = if stands_alone(host, folder) {
            (host.resolve_path_for_host_filesystem(folder, &[])?, folder.clone())
        } else {
            (
                host.resolve_path_for_host_filesystem(&request.root_path, &[folder])?,
                host.resolve_path_in_context(&request.root_path, &[folder]),
            )
        };
        for (read, shown) in candidates(&read).into_iter().zip(candidates(&shown)) {
            let repo_id = repo_of(&shown);
            let source = if repo_id.is_some() { "linked-repo" } else { "extra-folder" };
            out.push(Folder { repo_id, ..Folder::new(read, shown, source) });
        }
    }
    Ok(out)
}

/// The skills of `request`'s workspace: most recently used first when the
/// workspace has recorded any use, else in folder order.
pub fn workspace_skills(
    host: &Host,
    request: &SkillListRequest,
) -> Result<Vec<ListedSkill>, WorkspaceError> {
    let folders = folders(host, request)?;
    let reads: Vec<_> = folders.iter().map(|folder| Read::start(&folder.read)).collect();
    let slow: Vec<_> = request
        .one_drive_dirs
        .iter()
        .map(|dir| (Folder::new(dir.clone(), dir.clone(), "extra-folder"), Read::start_slow(dir)))
        .collect();

    let mut skills = Vec::new();
    let mut names = HashSet::new();
    let mut add = |folder: &Folder, found: Vec<SkillEntry>| {
        for skill in found {
            if names.insert(skill.name.clone()) {
                skills.push(ListedSkill {
                    skill,
                    source: folder.source,
                    source_repo_id: folder.repo_id.clone(),
                    folder_path: folder.shown.clone(),
                    folder_label: folder.label.clone(),
                });
            }
        }
    };
    for (folder, read) in folders.iter().zip(reads) {
        add(folder, read.wait());
    }
    let deadline = Instant::now() + SLOW_FOLDER_WAIT;
    for (folder, read) in slow {
        add(&folder, read.wait_until(deadline).unwrap_or_else(|| last_known(&folder.read)));
    }

    if let Some(data_dir) = &request.data_dir {
        let prefs = repo_data_path(data_dir, &request.workspace_id, "preferences.json");
        if let Some(usage) = usage_map(&prefs, "skillUsageMap") {
            skills.sort_by(|a, b| by_usage(&usage, &a.skill.name, &b.skill.name));
        }
    }
    Ok(skills)
}

/// The global folder's skills, in the order of `preferences.json`'s
/// `globalSkillUsage` when there is one.
pub fn global_skills(data_dir: &str) -> Vec<SkillEntry> {
    let mut skills = read_skill_folder(Path::new(&join(&[data_dir, "skills"])));
    if let Some(usage) = usage_map(&join(&[data_dir, "preferences.json"]), "globalSkillUsage") {
        skills.sort_by(|a, b| by_usage(&usage, &a.name, &b.name));
    }
    skills
}

/// Skill name to when it was last used; a list counts as an empty map.
fn usage_map(prefs: &str, key: &str) -> Option<Map<String, Value>> {
    match serde_json::from_slice::<Value>(&fs::read(prefs).ok()?).ok()?.get_mut(key)?.take() {
        Value::Object(usage) => Some(usage),
        Value::Array(_) => Some(Map::new()),
        _ => None,
    }
}

/// Most recently used first, then the unused ones by name.
fn by_usage(usage: &Map<String, Value>, a: &str, b: &str) -> std::cmp::Ordering {
    let used = |name: &str| usage.get(name).and_then(Value::as_str).filter(|at| !at.is_empty());
    match (used(a), used(b)) {
        (Some(a), Some(b)) => locale_compare(b, a),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => locale_compare(a, b),
    }
}

/// One folder being read on its own thread.
struct Read {
    skills: Mutex<Option<Vec<SkillEntry>>>,
    done: Condvar,
    /// Remember the result in [`LAST_KNOWN`].
    slow: AtomicBool,
}

static READING: LazyLock<Mutex<HashMap<String, Arc<Read>>>> = LazyLock::new(Mutex::default);

/// The skills each OneDrive folder had when it last answered.
static LAST_KNOWN: LazyLock<Mutex<HashMap<String, Vec<SkillEntry>>>> =
    LazyLock::new(Mutex::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn last_known(folder: &str) -> Vec<SkillEntry> {
    lock(&LAST_KNOWN).get(folder).cloned().unwrap_or_default()
}

impl Read {
    fn start(folder: &str) -> Arc<Read> {
        Read::start_with(folder, false, read_skill_folder)
    }

    fn start_slow(folder: &str) -> Arc<Read> {
        Read::start_with(folder, true, read_skill_folder)
    }

    /// Start reading `folder`, or join the read already running.
    fn start_with(
        folder: &str,
        slow: bool,
        read_folder: impl FnOnce(&Path) -> Vec<SkillEntry> + Send + 'static,
    ) -> Arc<Read> {
        let mut reading = lock(&READING);
        if let Some(read) = reading.get(folder) {
            read.slow.fetch_or(slow, SeqCst);
            return read.clone();
        }
        let read = Arc::new(Read {
            skills: Mutex::new(None),
            done: Condvar::new(),
            slow: AtomicBool::new(slow),
        });
        reading.insert(folder.to_owned(), read.clone());
        let (running, folder) = (read.clone(), folder.to_owned());
        std::thread::spawn(move || {
            let skills = read_folder(Path::new(&folder));
            // Off the list first: whoever joined before this has set `slow`.
            lock(&READING).remove(&folder);
            if running.slow.load(SeqCst) {
                lock(&LAST_KNOWN).insert(folder, skills.clone());
            }
            *lock(&running.skills) = Some(skills);
            running.done.notify_all();
        });
        read
    }

    fn wait(&self) -> Vec<SkillEntry> {
        let skills = self.done.wait_while(lock(&self.skills), |skills| skills.is_none());
        skills.unwrap_or_else(PoisonError::into_inner).clone().unwrap_or_default()
    }

    /// `None` when the read is still running at `deadline`.
    fn wait_until(&self, deadline: Instant) -> Option<Vec<SkillEntry>> {
        let left = deadline.saturating_duration_since(Instant::now());
        let waited = self.done.wait_timeout_while(lock(&self.skills), left, |s| s.is_none());
        waited.unwrap_or_else(PoisonError::into_inner).0.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn entry(name: &str) -> SkillEntry {
        SkillEntry { name: name.to_owned(), ..SkillEntry::default() }
    }

    /// A read of `folder` that finishes when the sender is used or dropped.
    fn held(folder: &str, slow: bool) -> (mpsc::Sender<()>, Arc<Read>) {
        let (release, held) = mpsc::channel();
        let read = Read::start_with(folder, slow, move |_| {
            let _ = held.recv();
            vec![entry("late")]
        });
        (release, read)
    }

    #[test]
    fn a_late_onedrive_folder_counts_with_its_last_known_skills() {
        let folder = "/test/late-onedrive";
        let request =
            SkillListRequest { one_drive_dirs: vec![folder.to_owned()], ..Default::default() };
        let list = || {
            let skills = workspace_skills(&Host::current(), &request).unwrap();
            skills.into_iter().map(|s| s.skill.name).collect::<Vec<_>>()
        };
        let (release, read) = held(folder, false);
        let started = Instant::now();
        assert_eq!(list(), Vec::<String>::new());
        assert!(started.elapsed() >= SLOW_FOLDER_WAIT);

        // The read goes on, and is remembered because a list wanted it.
        drop(release);
        assert_eq!(read.wait(), [entry("late")]);
        let (_release, _read) = held(folder, false);
        assert_eq!(list(), ["late"]);
    }

    #[test]
    fn lists_built_together_share_a_read() {
        let folder = "/test/shared";
        let (release, first) = held(folder, false);
        let second = Read::start(folder);
        assert!(Arc::ptr_eq(&first, &second));
        drop(release);
        assert_eq!(second.wait(), [entry("late")]);
        assert_eq!(Read::start(folder).wait(), []);
    }
}
