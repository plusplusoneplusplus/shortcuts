//! Workspace file previews: which file a path in a chat, note or the Files
//! tab names, whether it may be read, and what its preview shows.
//!
//! A path is relative to the workspace root (for a project: its member
//! repos; for a sandbox: its checkouts first) or absolute under the
//! workspace, a project member, the data folder, the task folder or a
//! trusted folder.

use std::cmp::Reverse;
use std::io::{self, ErrorKind};

use coc_base::paths::get_wsl_unc_root;
use coc_base::workspace::Host;

use super::{cwd, on, refuse, stat, TaskRepo};
use crate::forge_skills::node_fs::{read_dir, read_text};
use crate::language_servers::runtimes::native::strip_verbatim;
use crate::language_servers::runtimes::npath::NodePath;
use crate::notes_files::Failure;
use crate::notes_fs::unix_millis_f64;
use crate::repo_files::locale_compare;
use crate::shared_helpers::browser::is_unsupported_preview_file;

const MAX_TEXT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 30;
const DEFAULT_LINES: usize = 20;
const MAX_LINES: usize = 500;
const HTML_TYPES: [&str; 2] = [".html", ".htm"];
/// The images that are shown, by extension.
pub const IMAGE_TYPES: [(&str, &str); 8] = [
    (".svg", "image/svg+xml"),
    (".png", "image/png"),
    (".jpg", "image/jpeg"),
    (".jpeg", "image/jpeg"),
    (".gif", "image/gif"),
    (".webp", "image/webp"),
    (".bmp", "image/bmp"),
    (".ico", "image/x-icon"),
];

/// A live member repo of a project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberRoot {
    pub workspace_id: String,
    pub root_path: String,
}

/// The workspace a preview is for, with what coc looked up about it.
#[derive(Clone, Debug)]
pub struct PreviewWorkspace {
    pub data_dir: String,
    pub workspace_id: String,
    pub root_path: String,
    pub is_project: bool,
    /// A project's live members, in order.
    pub members: Vec<MemberRoot>,
    /// A sandbox's checkouts, in order.
    pub checkouts: Vec<String>,
    /// Folders outside the workspace that may be read.
    pub trusted_dirs: Vec<String>,
}

/// A path that may be read, as asked for and as it is on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreviewTarget {
    /// The resolved path, links kept; what answers report.
    pub resolved_path: String,
    /// Its real path, checked to stay inside an allowed root.
    pub real_path: String,
    /// The workspace the file belongs to (a member, for project paths).
    pub workspace_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PreviewBody {
    /// The first entries: folders first, then by name.
    Directory {
        entries: Vec<(String, bool)>,
        total: usize,
    },
    Image {
        mime_type: &'static str,
        data: Vec<u8>,
    },
    ImageTooLarge {
        size: u64,
    },
    Text {
        lines: Vec<String>,
        total_lines: usize,
        truncated: bool,
        language: String,
        mtime: f64,
        /// The whole text, when every line was asked for.
        content: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Preview {
    pub target: PreviewTarget,
    pub name: String,
    pub body: PreviewBody,
}

/// What a path names, without reading it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedFile {
    pub target: PreviewTarget,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

/// A requested path against a workspace root.
///
/// Absolute paths resolve as they are, except on Windows, where the agents
/// of a WSL workspace (`\\wsl$\<distro>\...`) write plain Linux paths: those
/// are re-rooted at the workspace's share.
pub fn resolve_requested_path(np: NodePath, requested: &str, root: &str) -> String {
    if !np.is_absolute(requested) {
        return np.resolve(&[root, requested]);
    }
    if np.win32 && requested.starts_with('/') && !requested.starts_with("//") {
        if let Some(share) = get_wsl_unc_root(root) {
            return np.resolve(&[&format!("{share}{requested}")]);
        }
    }
    np.resolve(&[requested])
}

/// Where a relative project path may be: one candidate per member, in member
/// order, each attributed to the innermost member that contains it.
pub fn member_candidates(
    np: NodePath,
    host: Host,
    requested: &str,
    members: &[MemberRoot],
) -> Vec<(MemberRoot, String)> {
    let mut owners: Vec<&MemberRoot> = members.iter().collect();
    owners.sort_by_key(|m| Reverse(m.root_path.encode_utf16().count()));
    members
        .iter()
        .filter_map(|member| {
            let path = resolve_requested_path(np, requested, &member.root_path);
            let owner = owners.iter().find(|o| host.is_within_directory(&path, &o.root_path))?;
            Some(((*owner).clone(), path))
        })
        .collect()
}

fn is_within(target: &str, base: &str) -> bool {
    Host::current().is_within_directory(target, base)
}

fn realpath(path: &str) -> io::Result<String> {
    if path.is_empty() {
        return Err(ErrorKind::NotFound.into());
    }
    std::fs::canonicalize(path).map(|p| strip_verbatim(&p.to_string_lossy()))
}

/// Nothing is there: no such entry, or a file where a folder should be.
fn absent(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

fn read_failed(syscall: &'static str, path: &str) -> impl Fn(io::Error) -> Failure {
    let path = path.to_owned();
    move |e| {
        if e.kind() == ErrorKind::NotFound {
            refuse(404, "File not found")
        } else {
            refuse(500, format!("Failed to read file: {}", on(syscall, &path)(e)))
        }
    }
}

impl PreviewWorkspace {
    /// macOS keeps the shared temp folder apart from its per-user one.
    fn trusted(&self) -> impl Iterator<Item = &str> {
        let shared: &[&str] =
            if cfg!(target_os = "macos") { &["/tmp", "/private/tmp"] } else { &[] };
        self.trusted_dirs.iter().map(String::as_str).chain(shared.iter().copied())
    }

    /// Resolve a path and check that it may be read.
    pub fn target(&self, requested: &str) -> Result<PreviewTarget, Failure> {
        if requested.is_empty() {
            return Err(refuse(400, "Missing required query parameter: path"));
        }
        if requested.contains('\0') {
            return Err(refuse(400, "Invalid path"));
        }
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        let root = np.resolve(&[&self.root_path]);
        let (resolved_path, workspace_id) = self.locate(np, &root, requested)?;

        let task_root = TaskRepo::new(
            self.data_dir.clone(),
            self.workspace_id.clone(),
            self.root_path.clone(),
            Vec::new(),
        )
        .primary_root();
        let allowed: Vec<&str> = [root.as_str()]
            .into_iter()
            .chain(self.members.iter().map(|m| m.root_path.as_str()))
            .chain(self.trusted())
            .chain([self.data_dir.as_str(), task_root.as_str()])
            .filter(|root| is_within(&resolved_path, root))
            .collect();
        if allowed.is_empty() {
            return Err(refuse(403, "Access denied: path is outside workspace"));
        }
        let real_path = realpath(&resolved_path).map_err(|e| {
            if absent(&e) {
                refuse(404, "File not found")
            } else {
                refuse(500, format!("Failed to read file: {}", on("realpath", &resolved_path)(e)))
            }
        })?;
        // A link must not lead out of the root that allowed it.
        if !allowed.iter().any(|root| realpath(root).is_ok_and(|real| is_within(&real_path, &real)))
        {
            return Err(refuse(403, "Access denied: path is outside allowed file roots"));
        }
        Ok(PreviewTarget { resolved_path, real_path, workspace_id })
    }

    /// The path a request means, and the workspace it belongs to.
    fn locate(
        &self,
        np: NodePath,
        root: &str,
        requested: &str,
    ) -> Result<(String, String), Failure> {
        if np.is_absolute(requested) {
            let mut inside: Vec<(&MemberRoot, String)> = self
                .members
                .iter()
                .map(|m| (m, resolve_requested_path(np, requested, &m.root_path)))
                .filter(|(m, path)| is_within(path, &m.root_path))
                .collect();
            inside.sort_by_key(|(m, _)| Reverse(m.root_path.encode_utf16().count()));
            return Ok(match inside.into_iter().next() {
                Some((member, path)) => (path, member.workspace_id.clone()),
                None => (resolve_requested_path(np, requested, root), self.workspace_id.clone()),
            });
        }
        // A sandbox's root holds one folder per checkout and its chats run in
        // one of them: the first checkout that has the path wins.
        let in_checkout = self.checkouts.iter().find_map(|checkout| {
            let checkout = np.resolve(&[checkout]);
            let path = resolve_requested_path(np, requested, &checkout);
            (is_within(&path, &checkout) && realpath(&path).is_ok()).then_some(path)
        });
        if self.is_project {
            let (path, workspace_id) = self.in_members(np, requested)?;
            return Ok((in_checkout.unwrap_or(path), workspace_id));
        }
        let path = in_checkout.unwrap_or_else(|| resolve_requested_path(np, requested, root));
        Ok((path, self.workspace_id.clone()))
    }

    fn in_members(&self, np: NodePath, requested: &str) -> Result<(String, String), Failure> {
        let candidates = member_candidates(np, Host::current(), requested, &self.members);
        if candidates.is_empty() && !self.members.is_empty() {
            return Err(refuse(403, "Access denied: path is outside project member workspaces"));
        }
        for (member, path) in &candidates {
            match stat(path) {
                Ok(_) => return Ok((path.clone(), member.workspace_id.clone())),
                Err(e) if absent(&e) => {}
                Err(e) => {
                    let e = on("stat", path)(e);
                    return Err(refuse(500, format!("Failed to resolve project file: {e}")));
                }
            }
        }
        let tried = if candidates.is_empty() {
            "(no live members)".to_owned()
        } else {
            candidates.into_iter().map(|(_, path)| path).collect::<Vec<_>>().join(", ")
        };
        Err(refuse(404, format!("File not found in project members. Tried: {tried}")))
    }

    /// A file's first `lines` lines (20 when absent or invalid, 0 for all, at
    /// most 500), an image, or a folder's first entries.
    pub fn preview(&self, requested: &str, lines: Option<f64>) -> Result<Preview, Failure> {
        let target = self.target(requested)?;
        let real = target.real_path.as_str();
        let meta = stat(real).map_err(read_failed("stat", real))?;
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        let name = np.basename(&target.resolved_path);
        let ext = np.extname(&target.resolved_path).to_lowercase();

        let body = if meta.is_dir() {
            let mut entries: Vec<(String, bool)> = read_dir(real)
                .map_err(read_failed("scandir", real))?
                .into_iter()
                .map(|e| (e.name, e.is_dir))
                .collect();
            entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| locale_compare(&a.0, &b.0)));
            let total = entries.len();
            entries.truncate(MAX_DIR_ENTRIES);
            PreviewBody::Directory { entries, total }
        } else if let Some((_, mime_type)) = IMAGE_TYPES.iter().find(|(e, _)| *e == ext) {
            if !meta.is_file() {
                return Err(refuse(404, "Not a file"));
            }
            if meta.len() > MAX_IMAGE_BYTES {
                PreviewBody::ImageTooLarge { size: meta.len() }
            } else {
                let data = std::fs::read(real).map_err(read_failed("open", real))?;
                PreviewBody::Image { mime_type, data }
            }
        } else {
            if is_unsupported_preview_file(&target.resolved_path) {
                return Err(refuse(400, "Binary files are not supported"));
            }
            if !meta.is_file() {
                return Err(refuse(404, "Not a file"));
            }
            if meta.len() > MAX_TEXT_BYTES {
                return Err(refuse(400, "File too large (max 16MB)"));
            }
            let content = read_text(real).map_err(read_failed("open", real))?;
            let mtime = meta.modified().map_err(read_failed("stat", real))?;
            text_body(content, max_lines(lines), &ext, unix_millis_f64(mtime))
        };
        Ok(Preview { target, name, body })
    }

    pub fn resolve(&self, requested: &str) -> Result<ResolvedFile, Failure> {
        let target = self.target(requested)?;
        let meta = stat(&target.real_path).map_err(read_failed("stat", &target.real_path))?;
        if !meta.is_file() && !meta.is_dir() {
            return Err(refuse(404, "Not a file or directory"));
        }
        let cwd = cwd();
        let name = NodePath::new(cfg!(windows), &cwd).basename(&target.resolved_path);
        Ok(ResolvedFile { target, name, is_dir: meta.is_dir(), size: meta.len() })
    }

    /// The real path of an HTML file that may be shown in a sandboxed frame:
    /// in the workspace, its `outputs` data folder, a trusted folder, or an
    /// agent's own folder in `home`. A query or fragment is ignored.
    pub fn html(&self, requested: &str, home: &str) -> Result<String, Failure> {
        if requested.is_empty() {
            return Err(refuse(400, "Missing required query parameter: path"));
        }
        let requested = requested.split(['?', '#']).next().unwrap_or_default();
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        let is_html = |path: &str| HTML_TYPES.contains(&np.extname(path).to_lowercase().as_str());
        if !is_html(requested) {
            return Err(refuse(415, "Unsupported HTML type"));
        }
        let root = np.resolve(&[&self.root_path]);
        let candidate = np.resolve(&[&root, requested]);
        if !np.is_absolute(requested) && !is_within(&candidate, &root) {
            return Err(refuse(403, "Access denied: path is outside workspace"));
        }
        let real = realpath(&candidate).map_err(|e| {
            if absent(&e) {
                refuse(404, "HTML file not found")
            } else {
                let e = on("realpath", &candidate)(e);
                refuse(500, format!("Failed to resolve HTML file: {e}"))
            }
        })?;
        if !is_html(&real) {
            return Err(refuse(415, "Unsupported HTML type"));
        }
        let own = [
            root,
            np.join(&[&self.data_dir, "repos", &self.workspace_id, "outputs"]),
            np.join(&[home, ".codex"]),
            np.join(&[home, ".claude"]),
        ];
        let allowed = own
            .iter()
            .map(String::as_str)
            .chain(self.trusted())
            .any(|root| realpath(root).is_ok_and(|root| is_within(&real, &root)));
        if allowed {
            Ok(real)
        } else {
            Err(refuse(403, "Access denied: path is outside allowed HTML roots"))
        }
    }
}

/// 0 for every line.
fn max_lines(lines: Option<f64>) -> usize {
    match lines {
        Some(n) if n >= 0.0 && n.fract() == 0.0 => (n as usize).min(MAX_LINES),
        _ => DEFAULT_LINES,
    }
}

fn text_body(content: String, max: usize, ext: &str, mtime: f64) -> PreviewBody {
    let mut lines: Vec<&str> = content.split('\n').collect();
    // Drop the empty piece after a final newline.
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let total_lines = lines.len();
    let truncated = max > 0 && total_lines > max;
    if truncated {
        lines.truncate(max);
    }
    let lines = lines.into_iter().map(str::to_owned).collect();
    PreviewBody::Text {
        lines,
        total_lines,
        truncated,
        language: ext.strip_prefix('.').unwrap_or_default().to_owned(),
        mtime,
        content: (max == 0).then_some(content),
    }
}
