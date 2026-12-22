//! Task roots of a workspace: the managed `<dataDir>/repos/<id>/tasks`
//! directory, the legacy `<repo>/.vscode/tasks` folder and the folders the
//! task settings add. Port of `packages/coc/src/server/tasks/task-root-resolver.ts`.

use serde::Serialize;

use super::RootFs;
use crate::language_servers::runtimes::npath::NodePath;

/// Inputs every task-root function shares.
#[derive(Debug, Clone, Copy)]
pub struct TaskRootOptions<'a> {
    /// CoC data directory, typically `~/.coc`.
    pub data_dir: &'a str,
    /// Repository root path.
    pub root_path: &'a str,
    /// Workspace ID, e.g. `ws-kss6a7`.
    pub workspace_id: &'a str,
}

/// The managed task root of one workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRootInfo {
    pub absolute_path: String,
    pub repo_id: String,
    /// Same as `absolute_path`: task scans take absolute paths.
    pub relative_folder_path: String,
}

/// A task root with its `parent/basename` label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabeledTaskRoot {
    pub absolute_path: String,
    pub label: String,
}

/// Where an existing task root came from; also its label priority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskRootSource {
    Primary,
    Legacy,
    Configured,
}

impl TaskRootSource {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskRootSource::Primary => "primary",
            TaskRootSource::Legacy => "legacy",
            TaskRootSource::Configured => "configured",
        }
    }
}

/// A task root that exists as a directory, by its canonical path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingTaskRoot {
    pub absolute_path: String,
    pub label: String,
    pub source: TaskRootSource,
}

/// `<dataDir>/repos/<workspaceId>/tasks`, computed without any file I/O.
pub fn resolve_task_root(np: NodePath, options: TaskRootOptions) -> TaskRootInfo {
    let absolute_path = np.join(&[options.data_dir, "repos", options.workspace_id, "tasks"]);
    TaskRootInfo {
        relative_folder_path: absolute_path.clone(),
        absolute_path,
        repo_id: options.workspace_id.to_owned(),
    }
}

/// `path.join(basename(dirname(p)), basename(p))`, so roots sharing a
/// basename (e.g. `tasks`) are told apart.
pub fn build_root_label(np: NodePath, p: &str) -> String {
    np.join(&[&np.basename(&np.dirname(p)), &np.basename(p)])
}

/// A configured task folder: absolute paths are resolved on their own,
/// relative ones against the repository root.
fn resolve_configured(np: NodePath, root_path: &str, configured: &str) -> String {
    if np.is_absolute(configured) {
        np.resolve(&[configured])
    } else {
        np.resolve(&[root_path, configured])
    }
}

/// The managed root plus every configured path, existing or not.
pub fn resolve_all_task_roots(
    np: NodePath,
    options: TaskRootOptions,
    additional_paths: &[String],
) -> Vec<LabeledTaskRoot> {
    let primary = resolve_task_root(np, options).absolute_path;
    let mut roots =
        vec![LabeledTaskRoot { label: build_root_label(np, &primary), absolute_path: primary }];
    for p in additional_paths {
        let absolute_path = resolve_configured(np, options.root_path, p);
        roots.push(LabeledTaskRoot { label: build_root_label(np, &absolute_path), absolute_path });
    }
    roots
}

/// The comparison key of a canonical path: `path.normalize` in this flavour,
/// lowercased (JavaScript `toLocaleLowerCase('en-US')`) when `lowercase`, as
/// the TypeScript did for `platform === 'win32'`.
pub fn task_root_path_comparison_key(
    np: NodePath,
    lowercase: bool,
    canonical_path: &str,
) -> String {
    let normalized = np.normalize(canonical_path);
    if lowercase {
        normalized.to_lowercase()
    } else {
        normalized
    }
}

/// Task roots that exist as directories, canonical and deduplicated in
/// priority order (primary, legacy, then configured) so the managed labels win
/// when settings reach the same directory through another path. Comparison
/// keys are lowercased on win32.
pub fn resolve_existing_task_roots(
    np: NodePath,
    fs: &dyn RootFs,
    options: TaskRootOptions,
    additional_paths: &[String],
) -> Vec<ExistingTaskRoot> {
    let primary = resolve_task_root(np, options).absolute_path;
    let mut candidates = vec![
        (primary, "Task Plans".to_owned(), TaskRootSource::Primary),
        (
            np.resolve(&[options.root_path, ".vscode", "tasks"]),
            "Legacy Plans (.vscode/tasks)".to_owned(),
            TaskRootSource::Legacy,
        ),
    ];
    for configured in additional_paths {
        candidates.push((
            resolve_configured(np, options.root_path, configured),
            configured.clone(),
            TaskRootSource::Configured,
        ));
    }

    let mut seen: Vec<String> = Vec::new();
    let mut roots = Vec::new();
    for (path, label, source) in candidates {
        // Missing or inaccessible task directories are not Notes collections.
        if !fs.is_dir(&path) {
            continue;
        }
        let Some(canonical) = fs.realpath(&path) else { continue };
        let key = task_root_path_comparison_key(np, np.win32, &canonical);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        roots.push(ExistingTaskRoot { absolute_path: canonical, label, source });
    }
    roots
}
