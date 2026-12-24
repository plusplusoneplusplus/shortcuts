//! GitHub Copilot CLI sessions on this machine, from
//! `~/.copilot/session-state/<id>/` (`workspace.yaml` and `events.jsonl`):
//! their list, narrowed to a repo, and the import of one as a chat. Nothing
//! in `~/.copilot` is written.

pub mod import;
mod yaml;

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;

use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_skills::node_path;
use crate::forge_utils::{is_js_whitespace, js_trim};
use crate::language_servers::runtimes::native_realpath;
use crate::repo_groups::values::date_parse;
use crate::transcripts::json::{field_str, Json};
use yaml::Field;

/// Client names the Copilot CLI writes for sessions it starts itself. The
/// folder also holds CoC's own SDK sessions (`sdk`) and, on a long-used
/// machine, thousands of older VS Code sessions with no client name.
const CLI_CLIENT_NAMES: [&str; 2] = ["github/cli", "github/autopilot"];
/// Longest title kept, in UTF-16 units.
const TITLE_MAX: usize = 120;
/// Bytes of `events.jsonl` read while looking for the first user message.
const FIRST_MESSAGE_SCAN_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;

/// One listed session.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    /// The CLI's summary or name, else the first user message, on one line.
    pub title: String,
    /// Folder the session started in (its git root when known).
    pub folder: String,
    /// `folder` with symlinks resolved (macOS `/tmp` is `/private/tmp`).
    pub real_folder: String,
    pub branch: Option<String>,
    /// Milliseconds since the epoch.
    pub created_at: Option<f64>,
    pub updated_at: f64,
}

/// Which of a repo's sessions to list.
#[derive(Clone, Debug, Default)]
pub struct ListQuery {
    /// The repo's root folder.
    pub root: String,
    /// Sessions that already are chats of the repo.
    pub hidden: HashSet<String>,
    /// Only sessions started in the root or below it.
    pub repo_folder_only: bool,
    /// Text the title or folder contains.
    pub query: String,
    pub offset: i64,
    pub limit: i64,
}

/// What is known of a session folder, so a listing re-reads only what changed.
#[derive(Clone)]
enum Known {
    /// Not a CLI session: the creating client never changes, so it is never
    /// looked at again.
    Never,
    /// Read when its files had this stamp; no info while it isn't listable.
    Read(Stamp, Option<SessionInfo>),
}

/// Modification time and size of `events.jsonl`, and the time of `workspace.yaml`.
type Stamp = (Option<(f64, u64)>, Option<f64>);

/// The sessions of one `session-state` folder.
pub struct SessionIndex {
    dir: PathBuf,
    known: Mutex<HashMap<String, Known>>,
}

/// `<copilot home>/session-state`, honouring `COPILOT_HOME` like the CLI does.
pub fn default_session_state_dir(copilot_home: Option<&str>, home: &str) -> String {
    let base = match copilot_home.filter(|dir| !dir.is_empty()) {
        Some(dir) => node_path::resolve(&cwd(), &[home, dir]),
        None => node_path::join(&[home, ".copilot"]),
    };
    node_path::join(&[&base, "session-state"])
}

fn cwd() -> String {
    std::env::current_dir().map_or_else(|_| "/".into(), |dir| dir.to_string_lossy().into_owned())
}

fn normalize_folder(folder: &str) -> String {
    let resolved = node_path::resolve(&cwd(), &[folder]).replace('\\', "/");
    let trimmed = resolved.trim_end_matches('/');
    if cfg!(any(windows, target_os = "macos")) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_owned()
    }
}

/// Whether `folder` is `root` or inside it.
pub fn is_folder_within(folder: &str, root: &str) -> bool {
    if folder.is_empty() || root.is_empty() {
        return false;
    }
    let root = normalize_folder(root);
    normalize_folder(folder)
        .strip_prefix(&root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// White space collapsed to single spaces, without any around the text.
fn one_line(text: &str) -> String {
    text.split(is_js_whitespace).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
}

fn title_line(text: &str) -> String {
    let line = one_line(text);
    if utf16_len(&line) > TITLE_MAX {
        format!("{}…", utf16_prefix(&line, TITLE_MAX - 1))
    } else {
        line
    }
}

fn modified_ms(stat: &Metadata) -> f64 {
    stat.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |since| since.as_secs_f64() * 1000.0)
}

/// The content of the first `user.message` event.
fn first_user_message(events: &Path) -> Option<String> {
    let mut reader = BufReader::new(File::open(events).ok()?.take(FIRST_MESSAGE_SCAN_BYTES));
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line).ok()? == 0 {
            return None;
        }
        let text = String::from_utf8_lossy(&line);
        if !text.contains("\"user.message\"") {
            continue;
        }
        // A line may be half written.
        let Some(event) = Json::parse(js_trim(&text)) else { continue };
        if field_str(Some(&event), "type") == Some("user.message") {
            if let Some(content) = field_str(event.get("data"), "content") {
                return Some(content.to_owned());
            }
        }
    }
}

/// `None` when the folder has no readable `workspace.yaml` yet: look again next time.
fn read(dir: &Path, id: &str, known: Option<&Known>) -> Option<Known> {
    if let Some(Known::Never) = known {
        return Some(Known::Never);
    }
    let dir = dir.join(id);
    let (events_path, yaml_path) = (dir.join("events.jsonl"), dir.join("workspace.yaml"));
    let events = fs::metadata(&events_path).ok();
    let workspace = fs::metadata(&yaml_path).ok();
    let stamp =
        (events.as_ref().map(|s| (modified_ms(s), s.len())), workspace.as_ref().map(modified_ms));
    if let Some(Known::Read(at, _)) = known {
        if *at == stamp {
            return known.cloned();
        }
    }
    workspace.filter(Metadata::is_file)?;
    let fields = yaml::fields(&String::from_utf8_lossy(&fs::read(&yaml_path).ok()?))?;
    let text = |key: &str| match fields.get(key) {
        Some(Field::Text(text)) => Some(js_trim(text)).filter(|t| !t.is_empty()).map(str::to_owned),
        _ => None,
    };
    if !text("client_name").is_some_and(|name| CLI_CLIENT_NAMES.contains(&name.as_str())) {
        return Some(Known::Never);
    }
    let info = events.filter(Metadata::is_file).and_then(|events| {
        let message = first_user_message(&events_path).filter(|m| !js_trim(m).is_empty())?;
        let folder = text("git_root").or_else(|| text("cwd")).unwrap_or_default();
        Some(SessionInfo {
            id: id.to_owned(),
            title: title_line(&text("summary").or_else(|| text("name")).unwrap_or(message)),
            real_folder: native_realpath(&folder).unwrap_or_else(|| folder.clone()),
            folder,
            branch: text("branch"),
            created_at: match fields.get("created_at") {
                Some(Field::Time(ms)) => Some(*ms),
                Some(Field::Text(text)) => Some(date_parse(text)).filter(|ms| ms.is_finite()),
                _ => None,
            },
            updated_at: modified_ms(&events).round(),
        })
    });
    Some(Known::Read(stamp, info))
}

impl SessionIndex {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into(), known: Mutex::default() }
    }

    /// Every session the CLI started that has a user message, newest activity
    /// first. A missing folder has none.
    pub fn list(&self) -> Vec<SessionInfo> {
        let Ok(entries) = fs::read_dir(&self.dir) else { return Vec::new() };
        let mut ids: Vec<String> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        ids.sort_unstable();
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        let found: Vec<(String, Known)> = ids
            .into_par_iter()
            .filter_map(|id| read(&self.dir, &id, known.get(&id)).map(|now| (id, now)))
            .collect();
        let mut sessions: Vec<SessionInfo> = found
            .iter()
            .filter_map(|(_, now)| match now {
                Known::Read(_, info) => info.clone(),
                Known::Never => None,
            })
            .collect();
        *known = found.into_iter().collect();
        sessions.sort_by(|a, b| b.updated_at.total_cmp(&a.updated_at));
        sessions
    }

    /// One page of a repo's sessions, and how many there are in all.
    pub fn page(&self, query: &ListQuery) -> (Vec<SessionInfo>, usize) {
        let real_root = native_realpath(&query.root).unwrap_or_else(|| query.root.clone());
        let words = js_trim(&query.query).to_lowercase();
        let mut sessions = self.list();
        sessions.retain(|session| {
            !query.hidden.contains(&session.id)
                && (!query.repo_folder_only
                    || is_folder_within(&session.real_folder, &real_root)
                    || is_folder_within(&session.folder, &query.root))
                && (words.is_empty()
                    || session.title.to_lowercase().contains(&words)
                    || session.folder.to_lowercase().contains(&words))
        });
        let total = sessions.len();
        let limit = match usize::try_from(query.limit) {
            Ok(limit) if limit > 0 => limit.min(MAX_LIMIT),
            _ => DEFAULT_LIMIT,
        };
        let offset = usize::try_from(query.offset).unwrap_or(0);
        (sessions.into_iter().skip(offset).take(limit).collect(), total)
    }

    /// Session `id` as a new idle chat, or `None` without a readable history.
    pub fn import(&self, id: &str, chat: &import::NewChat) -> Option<crate::ralph::json::Js> {
        let history = crate::transcripts::read_copilot_session_state(&self.dir, id)?;
        let turns = crate::ralph::json::Js::parse(&history)?;
        if crate::llm_tools::items(&turns).is_empty() {
            return None;
        }
        let title = self.list().into_iter().find(|session| session.id == id).map(|s| s.title);
        Some(import::build_chat(id, title.as_deref(), &turns, chat))
    }
}
