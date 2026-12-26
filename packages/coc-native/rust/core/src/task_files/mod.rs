//! Task plan files and workspace file previews, ported from
//! `packages/coc/src/server/tasks` (`tasks-file-ops.ts`,
//! `file-preview-ops.ts`, `tasks-handler-utils.ts`):
//!
//! - [`TaskRepo`]: one repo's task folders (its own task root plus the ones
//!   its task settings add): the merged tree, read, write, create, rename,
//!   status, delete, move, archive, and the settings file;
//! - [`preview`]: which files of a workspace may be read, and what a preview
//!   of one shows.
//!
//! coc keeps the workspace, project member and sandbox lookups, the tree
//! cache, change notices, the raw HTTP route, and every YAML parse.
//!
//! `rust/core/tests/fixtures/task_files/golden.json` pins the TypeScript this
//! replaced.

mod ops;
pub mod preview;
mod tree;

pub use ops::{ItemPath, TaskFolderSettings, TaskText, WriteOutcome};

use std::fs::Metadata;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use coc_base::workspace::Host;

use crate::forge_skills::node_fs::node_error;
use crate::language_servers::runtimes::native::strip_verbatim;
use crate::language_servers::runtimes::npath::NodePath;
use crate::notes_files::{Failure, Refusal};
use crate::notes_roots::{
    read_task_folder_settings, resolve_all_task_roots, resolve_task_root, HostFs, LabeledTaskRoot,
    TaskRootOptions,
};

const OUTSIDE_TASKS: &str = "Access denied: path is outside tasks folder";

/// The file holding a workspace's extra task folders, in its data folder.
const SETTINGS_FILE: &str = "tasks-settings.json";

fn refuse(status_code: u16, error: impl Into<String>) -> Failure {
    Refusal { error: error.into(), status_code }.into()
}

/// `target` is in `base` as spelled, or where links really lead both: a
/// folder reached through a link (macOS's temp folder, `/var` ->
/// `/private/var`) holds what is asked for by its real path. A link inside
/// `base` that leads out of it still counts as in it here; readers check
/// the real path of what they open against the real root.
pub fn is_within(target: &str, base: &str) -> bool {
    let host = Host::current();
    host.is_within_directory(target, base) || {
        let real =
            |path: &Path| real_through_links(path).map(|p| strip_verbatim(&p.to_string_lossy()));
        match (real(Path::new(target)), real(Path::new(base))) {
            (Some(target), Some(base)) => host.is_within_directory(&target, &base),
            _ => false,
        }
    }
}

/// The real path of `path`'s nearest existing folder, with the rest of
/// `path` after it: what `path` will be once it is made.
fn real_through_links(path: &Path) -> Option<PathBuf> {
    let mut rest = Vec::new();
    let mut at = path;
    loop {
        if let Ok(mut real) = std::fs::canonicalize(at) {
            real.extend(rest.iter().rev());
            return Some(real);
        }
        rest.push(at.file_name()?);
        at = at.parent()?;
    }
}

/// `fs.stat(path)`, links followed.
fn stat(path: &str) -> io::Result<Metadata> {
    if path.is_empty() {
        return Err(ErrorKind::NotFound.into());
    }
    std::fs::metadata(path)
}

fn missing(error: &io::Error) -> bool {
    error.kind() == ErrorKind::NotFound
}

/// `stat`, or a refusal: 404 `not_found` when nothing is there, else 500.
fn stat_or(path: &str, not_found: &str, failed: &str) -> Result<Metadata, Failure> {
    stat(path).map_err(|e| if missing(&e) { refuse(404, not_found) } else { refuse(500, failed) })
}

fn on(syscall: &'static str, path: &str) -> impl Fn(io::Error) -> String {
    let path = path.to_owned();
    move |e| node_error(&e, syscall, Some(&path), None)
}

fn cwd() -> String {
    std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default()
}

/// One repo's task folders.
#[derive(Clone, Debug)]
pub struct TaskRepo {
    data_dir: String,
    workspace_id: String,
    root_path: String,
    /// Folders outside the repo that may be read, never written.
    trusted_dirs: Vec<String>,
    cwd: String,
}

impl TaskRepo {
    pub fn new(
        data_dir: String,
        workspace_id: String,
        root_path: String,
        trusted_dirs: Vec<String>,
    ) -> Self {
        TaskRepo { data_dir, workspace_id, root_path, trusted_dirs, cwd: cwd() }
    }

    fn np(&self) -> NodePath<'_> {
        NodePath::new(cfg!(windows), &self.cwd)
    }

    fn root_options(&self) -> TaskRootOptions<'_> {
        TaskRootOptions {
            data_dir: &self.data_dir,
            root_path: &self.root_path,
            workspace_id: &self.workspace_id,
        }
    }

    /// The repo's own task root, existing or not.
    fn primary_root(&self) -> String {
        resolve_task_root(self.np(), self.root_options()).absolute_path
    }

    /// The saved extra folders; `None` when none were ever saved.
    fn saved_folder_paths(&self) -> Option<Vec<String>> {
        read_task_folder_settings(self.np(), &HostFs, &self.data_dir, &self.workspace_id)
    }

    fn all_roots(&self) -> Vec<LabeledTaskRoot> {
        let extra = self.saved_folder_paths().unwrap_or_default();
        resolve_all_task_roots(self.np(), self.root_options(), &extra)
    }

    fn matching_root(&self, root: &str) -> Option<String> {
        let np = self.np();
        let wanted = np.resolve(&[root]);
        self.all_roots()
            .into_iter()
            .map(|r| r.absolute_path)
            .find(|path| np.resolve(&[path]) == wanted)
    }

    /// A named task root: empty for the repo's own, else a configured one.
    pub fn named_root(&self, root: &str) -> Result<String, Failure> {
        if root.is_empty() {
            return Ok(self.primary_root());
        }
        self.matching_root(root)
            .ok_or_else(|| refuse(403, "Access denied: folderPath is not a configured task root"))
    }

    fn is_trusted(&self, target: &str) -> bool {
        self.trusted_dirs.iter().any(|dir| is_within(target, dir))
            || (!self.data_dir.is_empty() && is_within(target, &self.data_dir))
    }

    /// `user_path` against `folder`, when it stays inside it.
    fn inside(&self, folder: &str, user_path: &str) -> Option<String> {
        let resolved = self.np().resolve(&[folder, user_path]);
        is_within(&resolved, folder).then_some(resolved)
    }
}
