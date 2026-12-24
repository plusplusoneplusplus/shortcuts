//! What a workspace's notes keep beside their text, ported from
//! `packages/coc/src/server/notes`:
//!
//! - [`paths`]: the note path a chat binds to, and its section folder;
//! - [`comments`]: a note's `.comments.json` sidecar: where it lives, which
//!   notes a workspace may annotate, and both file versions;
//! - [`attachments`]: images and PDFs a note embeds;
//! - [`search_scopes`]: which search index covers which notes root, and
//!   whether a watch batch refreshes some files or the whole index.
//!
//! The note chat bindings are in [`crate::store::note_chat`], the tree order
//! in [`crate::notes_fs::sorted`]. coc keeps the workspace and preference
//! lookups, the timers and the watch subscriptions.
//!
//! `rust/core/tests/fixtures/notes_files/golden.json` pins the TypeScript
//! this replaced.

pub mod attachments;
pub mod comments;
pub mod paths;
pub mod search_scopes;

use coc_base::workspace::Host;

use crate::language_servers::runtimes::npath::NodePath;
use crate::notes_roots::{resolve_notes_root, HostFs, ResolvedNotesRoot};

/// A request refused, with the HTTP status coc answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub error: String,
    pub status_code: u16,
}

impl Refusal {
    fn new(status_code: u16, error: impl Into<String>) -> Self {
        Refusal { error: error.into(), status_code }
    }
}

/// Why a step failed: a refusal, or the message Node's `fs` would have thrown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Refused(Refusal),
    Io(String),
}

impl From<Refusal> for Failure {
    fn from(refusal: Refusal) -> Self {
        Failure::Refused(refusal)
    }
}

impl From<crate::notes_fs::PathSafetyError> for Refusal {
    fn from(e: crate::notes_fs::PathSafetyError) -> Self {
        Refusal { error: e.error, status_code: e.status_code }
    }
}

/// The notes root a request names, before it is resolved.
#[derive(Clone, Debug)]
pub struct RootRequest {
    pub data_dir: String,
    pub workspace_id: String,
    pub workspace_root: Option<String>,
    /// The `root` parameter; absent, empty or `default` is the managed root.
    pub root: Option<String>,
    /// The workspace's `additionalNotesRoots` preference.
    pub additional_roots: Option<Vec<String>>,
}

impl RootRequest {
    pub fn resolve(&self) -> Result<ResolvedNotesRoot, Refusal> {
        with_host_path(|np| {
            resolve_notes_root(
                np,
                &HostFs,
                &self.data_dir,
                &self.workspace_id,
                self.workspace_root.as_deref(),
                self.root.as_deref(),
                self.additional_roots.as_deref(),
            )
        })
        .map_err(|e| Refusal { error: e.error, status_code: e.status_code })
    }
}

/// Run `f` with this host's `path` rules and working directory.
fn with_host_path<T>(f: impl FnOnce(NodePath) -> T) -> T {
    let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
    f(NodePath::new(cfg!(windows), &cwd))
}

fn is_within(target: &str, base: &str) -> bool {
    Host::current().is_within_directory(target, base)
}
