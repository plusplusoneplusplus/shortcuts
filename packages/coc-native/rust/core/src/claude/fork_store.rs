//! Claude rewind and fork without the Agent SDK's transcript code.
//!
//! The Claude Code CLI forks a session itself: a run started with
//! `--resume <source> --fork-session --session-id <new>` (plus
//! `--resume-session-at <entry>` to cut the history) writes the kept history
//! to `<new>.jsonl` once that run's first turn starts. A fork is therefore
//! recorded as pending (a small JSON file under `<coc home>/claude/forks`) and
//! the new id is handed back at once. The next turn or `/compact` on that id
//! runs with the fork flags; the record is dropped once the CLI has written
//! the new transcript, so a turn that fails before then simply forks again.
//!
//! Transcripts are only read, never written: their format belongs to Claude
//! Code. Lines that do not parse are skipped, as the CLI skips them.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A fork the CLI has not written yet (the record's on-disk shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingFork {
    pub source_session_id: String,
    /// Keep the source history up to and including this entry; `None`: all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_session_at: Option<String>,
    #[serde(default)]
    pub created_at: String,
}

/// How a run on a session id resumes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumeOptions {
    pub resume: String,
    pub fork_session: bool,
    pub resume_session_at: Option<String>,
    pub session_id: Option<String>,
}

/// What a rewind will do: the fork to record and how many messages it drops.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindPlan {
    pub fork: PendingFork,
    pub events_removed: u32,
}

/// Pending forks under `<coc home>/claude/forks`, transcripts under
/// `<claude config>/projects/*/<id>.jsonl`.
#[derive(Debug, Clone)]
pub struct ForkStore {
    forks_dir: PathBuf,
    config_dir: PathBuf,
}

/// `8-4-4-4-12` hex: the only ids that may name a file here.
pub fn is_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

struct Source {
    session_id: String,
    transcript: PathBuf,
    resume_session_at: Option<String>,
}

#[derive(Debug, Clone)]
struct Entry {
    kind: Option<String>,
    uuid: Option<String>,
    parent: Option<String>,
    sidechain: bool,
}

impl Entry {
    fn is_message(&self) -> bool {
        matches!(self.kind.as_deref(), Some("user" | "assistant"))
    }
}

impl ForkStore {
    pub fn new(coc_home: impl Into<PathBuf>, claude_config_dir: impl Into<PathBuf>) -> Self {
        Self {
            forks_dir: coc_home.into().join("claude").join("forks"),
            config_dir: claude_config_dir.into(),
        }
    }

    /// The session's transcript in any project folder.
    pub fn transcript_path(&self, session_id: &str) -> Option<PathBuf> {
        if !is_session_id(session_id) {
            return None;
        }
        let projects = fs::read_dir(self.config_dir.join("projects")).ok()?;
        let file = format!("{session_id}.jsonl");
        projects.flatten().map(|dir| dir.path().join(&file)).find(|candidate| candidate.is_file())
    }

    /// The fork still to be written for `session_id`. A record whose
    /// transcript now exists is done and is removed.
    pub fn pending(&self, session_id: &str) -> Option<PendingFork> {
        if !is_session_id(session_id) {
            return None;
        }
        let file = self.record_path(session_id);
        let text = fs::read_to_string(&file).ok()?;
        let fork = serde_json::from_str::<PendingFork>(&text).ok();
        if self.transcript_path(session_id).is_some() {
            let _ = fs::remove_file(&file);
            return None;
        }
        fork.filter(|fork| is_session_id(&fork.source_session_id))
    }

    /// How a run on `session_id` resumes it: plainly, or by writing its
    /// pending fork.
    pub fn resume_options(&self, session_id: &str) -> ResumeOptions {
        match self.pending(session_id) {
            None => ResumeOptions {
                resume: session_id.to_string(),
                fork_session: false,
                resume_session_at: None,
                session_id: None,
            },
            Some(fork) => ResumeOptions {
                resume: fork.source_session_id,
                fork_session: true,
                resume_session_at: fork.resume_session_at.filter(|at| !at.is_empty()),
                session_id: Some(session_id.to_string()),
            },
        }
    }

    /// Record a fork of `session_id` (its whole history, or up to
    /// `resume_session_at`) and return the new id.
    pub fn fork(
        &self,
        session_id: &str,
        resume_session_at: Option<&str>,
    ) -> Result<String, String> {
        let source = self.source(session_id)?;
        // An explicit cut wins, even an empty one (which keeps everything).
        let at = match resume_session_at {
            Some(at) => Some(at.to_string()).filter(|at| !at.is_empty()),
            None => source.resume_session_at,
        };
        self.record(PendingFork {
            source_session_id: source.session_id,
            resume_session_at: at,
            created_at: String::new(),
        })
    }

    /// Plan a rewind that drops `event_id` (a user message) and everything
    /// after it: a fork that keeps the history up to the message before it.
    pub fn plan_rewind(&self, session_id: &str, event_id: &str) -> Result<RewindPlan, String> {
        let source = self.source(session_id)?;
        let entries = read_transcript(&source.transcript)
            .map_err(|error| format!("Cannot read Claude session '{session_id}': {error}"))?;
        let chain = current_chain(&entries, source.resume_session_at.as_deref());
        let Some(anchor) = chain.iter().position(|entry| entry.uuid.as_deref() == Some(event_id))
        else {
            return Err(format!(
                "Claude session '{session_id}' has no transcript entry '{event_id}' to rewind to."
            ));
        };
        let before = chain[..anchor].iter().rev().find(|entry| entry.is_message());
        let Some(before) = before.and_then(|entry| entry.uuid.clone()) else {
            return Err(format!(
                "Cannot rewind Claude session '{session_id}' to its first transcript entry — \
                 the fork would have no history to branch from."
            ));
        };
        let removed = chain[anchor..].iter().filter(|entry| entry.is_message()).count();
        Ok(RewindPlan {
            fork: PendingFork {
                source_session_id: source.session_id,
                resume_session_at: Some(before),
                created_at: now_iso(),
            },
            events_removed: u32::try_from(removed).unwrap_or(u32::MAX),
        })
    }

    /// Store `fork` under a new session id and return that id. An empty
    /// `created_at` is stamped now.
    pub fn record(&self, mut fork: PendingFork) -> Result<String, String> {
        if fork.created_at.is_empty() {
            fork.created_at = now_iso();
        }
        if fork.resume_session_at.as_deref() == Some("") {
            fork.resume_session_at = None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        create_private_dir(&self.forks_dir)
            .map_err(|error| format!("Cannot create the Claude fork folder: {error}"))?;
        let text = serde_json::to_string(&fork).map_err(|error| error.to_string())?;
        write_private_file(&self.record_path(&id), text.as_bytes())
            .map_err(|error| format!("Cannot record the Claude fork: {error}"))?;
        Ok(id)
    }

    fn record_path(&self, session_id: &str) -> PathBuf {
        self.forks_dir.join(format!("{session_id}.json"))
    }

    /// The transcript that holds `session_id`'s history: its own, or for a
    /// pending fork its source's (cut at the fork point).
    fn source(&self, session_id: &str) -> Result<Source, String> {
        if !is_session_id(session_id) {
            return Err(format!("Invalid Claude session id '{session_id}'."));
        }
        let fork = self.pending(session_id);
        let source_id = fork
            .as_ref()
            .map_or_else(|| session_id.to_string(), |fork| fork.source_session_id.clone());
        let Some(transcript) = self.transcript_path(&source_id) else {
            return Err(format!(
                "Claude session '{session_id}' has no transcript on this machine."
            ));
        };
        Ok(Source {
            session_id: source_id,
            transcript,
            resume_session_at: fork
                .and_then(|fork| fork.resume_session_at)
                .filter(|at| !at.is_empty()),
        })
    }
}

fn read_transcript(file: &Path) -> io::Result<Vec<Entry>> {
    let text = fs::read_to_string(file)?;
    let text_field =
        |value: &Value, key: &str| value.get(key).and_then(Value::as_str).map(str::to_string);
    Ok(text
        .split('\n')
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(Value::is_object)
        .map(|value| Entry {
            kind: text_field(&value, "type"),
            uuid: text_field(&value, "uuid"),
            parent: text_field(&value, "parentUuid"),
            sidechain: value.get("isSidechain") == Some(&Value::Bool(true)),
        })
        .collect())
}

/// The main conversation in order: from `end` (or the last main-thread
/// message) back through `parentUuid` links to the start.
fn current_chain(entries: &[Entry], end: Option<&str>) -> Vec<Entry> {
    let mut by_uuid: HashMap<&str, &Entry> = HashMap::new();
    for entry in entries {
        if let Some(uuid) = entry.uuid.as_deref() {
            by_uuid.entry(uuid).or_insert(entry);
        }
    }
    let leaf = match end {
        Some(end) => by_uuid.get(end).copied(),
        None => entries
            .iter()
            .rev()
            .find(|entry| entry.is_message() && !entry.sidechain && entry.uuid.is_some()),
    };
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut next = leaf;
    while let Some(entry) = next {
        let Some(uuid) = entry.uuid.as_deref() else { break };
        if !seen.insert(uuid) {
            break;
        }
        chain.push(entry.clone());
        next = entry.parent.as_deref().and_then(|parent| by_uuid.get(parent).copied());
    }
    chain.reverse();
    chain
}

/// `Date.prototype.toISOString` form: milliseconds, UTC.
fn now_iso() -> String {
    jiff::Timestamp::now().strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

fn write_private_file(file: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file)?.write_all(bytes)
}

#[cfg(test)]
#[path = "fork_store/tests.rs"]
mod tests;
