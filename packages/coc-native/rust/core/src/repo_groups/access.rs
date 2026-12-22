//! Which project may write to a repo: root overlap, the read-only /
//! read-write directory split of one group, and the admission of new writers
//! when a repo is shared between groups.

use std::collections::HashMap;

use coc_base::workspace::node_path_resolve;

use super::file::{members_of, read, string_list};
use super::values::is_group_id;
use super::{GroupError, Registry, Workspace};
use crate::language_servers::runtimes::native::strip_verbatim;
use crate::ralph::json::Js;

fn compare_key(path: &str, platform: &str) -> String {
    let win32 = platform == "win32";
    let resolved = node_path_resolve(win32, path);
    let trimmed = resolved.trim_end_matches(['\\', '/']);
    let key = match (trimmed.is_empty(), win32) {
        (false, _) => trimmed,
        (true, true) => "\\",
        (true, false) => "/",
    };
    if win32 || platform == "darwin" {
        key.to_lowercase()
    } else {
        key.to_owned()
    }
}

/// True when two roots are the same folder or one holds the other, by the
/// path rules of `platform` (a Node `process.platform`).
pub fn roots_overlap(left: &str, right: &str, platform: &str) -> bool {
    let sep = if platform == "win32" { '\\' } else { '/' };
    let (left, right) = (compare_key(left, platform), compare_key(right, platform));
    let inside = |child: &str, parent: &str| {
        child
            .strip_prefix(parent)
            .is_some_and(|rest| parent.ends_with(sep) || rest.starts_with(sep))
    };
    left == right || inside(&left, &right) || inside(&right, &left)
}

/// `process.platform` of this host, as far as path rules go.
pub fn host_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

/// `fs.realpathSync.native`.
fn realpath(path: &str) -> std::io::Result<String> {
    std::fs::canonicalize(path).map(|p| strip_verbatim(&p.to_string_lossy()))
}

/// The live members with their real roots, split into writable and read-only
/// directories. Refused when a read-only root overlaps a writable one.
pub fn build_policy(members: &Js) -> Result<Js, GroupError> {
    let Js::Arr(members) = members else { return Ok(Js::Undef) };
    let (mut live, mut writable, mut read_only) = (Vec::new(), Vec::new(), Vec::new());
    for member in members {
        let Js::Str(root) = member.prop("rootPath") else { continue };
        if member.prop("stale").truthy() || root.is_empty() {
            continue;
        }
        let Ok(root) = realpath(&root) else { continue };
        let protected = member.prop("readOnly").truthy();
        if protected { &mut read_only } else { &mut writable }.push(root.clone());
        live.push(member.spread(vec![("rootPath", Js::Str(root))]));
    }
    for writable in &writable {
        for read_only in &read_only {
            if roots_overlap(writable, read_only, host_platform()) {
                return Err(GroupError::AccessPolicy(format!(
                    "Project read-only and read-write roots overlap: \"{read_only}\" and \"{writable}\""
                )));
            }
        }
    }
    let list = |items: Vec<String>| Js::Arr(items.into_iter().map(Js::Str).collect());
    Ok(Js::obj(vec![
        ("liveMembers", Js::Arr(live)),
        ("writableDirectories", list(writable)),
        ("readOnlyDirectories", list(read_only)),
    ]))
}

/// One group that holds a repo, or could hold it because its file is unreadable.
struct Match<'a> {
    group: &'a Workspace,
    writer: Option<String>,
    writable: bool,
    unresolved: bool,
}

impl Match<'_> {
    fn conflict(&self, workspace_id: &str) -> Js {
        let mut out = vec![("workspaceId", Js::str(workspace_id))];
        if let Some(writer) = &self.writer {
            out.push(("writerWorkspaceId", Js::str(writer)));
        }
        out.extend([
            ("writerGroupId", Js::str(&self.group.id)),
            ("writerGroupName", Js::str(&self.group.name)),
            // Group ids are slugs, so the link needs no encoding.
            ("writerGroupLink", Js::Str(format!("#repos/{}", self.group.id))),
            (
                "reason",
                Js::str(if self.unresolved { "unresolved-membership" } else { "writer-exists" }),
            ),
        ]);
        Js::obj(out)
    }
}

/// Every group's membership and every repo's real root, read once.
struct Memberships<'a> {
    registry: &'a Registry,
    groups: Vec<(&'a Workspace, Option<Js>)>,
    roots: HashMap<String, Option<String>>,
}

impl<'a> Memberships<'a> {
    fn new(data_dir: &str, registry: &'a Registry) -> Self {
        let groups = registry.0.iter().filter(|ws| is_group_id(&ws.id));
        Memberships {
            registry,
            groups: groups.map(|ws| (ws, read(data_dir, &ws.id, true))).collect(),
            roots: HashMap::new(),
        }
    }

    /// The repo's real root; `None` when it is unknown, virtual or missing.
    fn root(&mut self, id: &str) -> Result<Option<String>, GroupError> {
        if let Some(root) = self.roots.get(id) {
            return Ok(root.clone());
        }
        let root = match self.registry.get(id).filter(|ws| !ws.is_virtual) {
            None => None,
            Some(ws) => match realpath(&ws.root_path) {
                Ok(root) => Some(root),
                Err(e) => match GroupError::fs(&e, "realpath", &ws.root_path) {
                    GroupError::Fs { code: "ENOENT" | "ENOTDIR", .. } => None,
                    error => return Err(error),
                },
            },
        };
        self.roots.insert(id.to_owned(), root.clone());
        Ok(root)
    }

    fn matches(&mut self, id: &str, exclude: Option<&str>) -> Result<Vec<Match<'a>>, GroupError> {
        let candidate = self.root(id)?;
        let mut out = Vec::new();
        for at in 0..self.groups.len() {
            let group = self.groups[at].0;
            if exclude == Some(group.id.as_str()) {
                continue;
            }
            let Some(file) = self.groups[at].1.as_ref() else {
                out.push(Match { group, writer: None, writable: true, unresolved: true });
                continue;
            };
            let read_only = string_list(&file.prop("readOnlyMembers"));
            for other in members_of(file) {
                let other_root = self.root(&other)?;
                let overlap = match (&candidate, &other_root) {
                    (Some(a), Some(b)) => Some(roots_overlap(a, b, host_platform())),
                    _ => None,
                };
                if id != other && overlap == Some(false) {
                    continue;
                }
                out.push(Match {
                    group,
                    writable: !read_only.contains(&other),
                    writer: Some(other),
                    unresolved: overlap.is_none(),
                });
            }
        }
        Ok(out)
    }
}

/// Every repo's sharing and writers, for display; admission decides at save.
pub fn snapshot(
    data_dir: &str,
    registry: &Registry,
    group_id: Option<&str>,
) -> Result<Js, GroupError> {
    let mut memberships = Memberships::new(data_dir, registry);
    let mut ids: Vec<String> =
        registry.0.iter().filter(|ws| !ws.is_virtual).map(|ws| ws.id.clone()).collect();
    if let Some(file) = group_id.and_then(|id| read(data_dir, id, false)) {
        ids.extend(members_of(&file));
    }
    let mut members = Vec::new();
    for id in super::values::dedupe(ids) {
        let matches = memberships.matches(&id, None)?;
        let unresolved = memberships.root(&id)?.is_none() || matches.iter().any(|m| m.unresolved);
        let shared = matches.iter().any(|m| Some(m.group.id.as_str()) != group_id);
        let writers = matches.iter().filter(|m| m.writable).map(|m| m.conflict(&id)).collect();
        members.push(Js::obj(vec![
            ("workspaceId", Js::Str(id)),
            ("shared", Js::Bool(shared)),
            ("unresolved", Js::Bool(unresolved)),
            ("writers", Js::Arr(writers)),
        ]));
    }
    Ok(Js::obj(vec![("enabled", Js::Bool(true)), ("members", Js::Arr(members))]))
}

/// What one save asks for: the new members, the read-only ones so far, the
/// caller's explicit choices, and the group as saved before.
pub struct Admission<'a> {
    pub members: &'a [String],
    pub read_only: Vec<String>,
    pub explicit: &'a Js,
    pub group_id: Option<&'a str>,
    pub current: Option<&'a Js>,
}

/// Resolves new defaults and refuses new writers or incompatible overlapping
/// additions. Saved conflicts stay editable, and revoking access never needs
/// resolved roots. Returns the read-only members.
pub fn admit(
    data_dir: &str,
    registry: &Registry,
    request: Admission,
) -> Result<Vec<String>, GroupError> {
    let Admission { members, read_only: mut protected, explicit, group_id, current } = request;
    let mut memberships = Memberships::new(data_dir, registry);
    let saved = current.map(members_of).unwrap_or_default();
    let saved_read_only =
        current.map(|file| string_list(&file.prop("readOnlyMembers"))).unwrap_or_default();
    let saved_writer = |id: &String| saved.contains(id) && !saved_read_only.contains(id);
    let host = host_platform();

    let automatic: Vec<&String> =
        members.iter().filter(|id| !saved.contains(id) && explicit.prop(id) == Js::Undef).collect();
    for id in &automatic {
        if !memberships.matches(id, group_id)?.is_empty() && !protected.contains(id) {
            protected.push((*id).clone());
        }
    }
    // Protection spreads only through omitted new defaults, never through
    // saved or explicit writers.
    let mut changed = true;
    while changed {
        changed = false;
        for id in &automatic {
            let Some(candidate) = memberships.root(id)? else { continue };
            if protected.contains(id) {
                continue;
            }
            for at in 0..protected.len() {
                let root = memberships.root(&protected[at])?;
                if root.is_some_and(|root| roots_overlap(&candidate, &root, host)) {
                    protected.push((*id).clone());
                    changed = true;
                    break;
                }
            }
        }
    }

    let mut conflicts = Vec::new();
    for id in members {
        // Saved policies stay, stale members included, without a new writer.
        if protected.contains(id) || saved_writer(id) {
            continue;
        }
        let resolved = memberships.root(id)?.is_some();
        let before = conflicts.len();
        let matches = memberships.matches(id, group_id)?;
        conflicts.extend(matches.iter().filter(|m| m.writable).map(|m| m.conflict(id)));
        // A first writer also needs a real root, even with no other groups.
        if !resolved && conflicts.len() == before {
            return Err(GroupError::Conflict {
                message: format!("Cannot grant write access to unresolved member \"{id}\""),
                code: "REPO_GROUP_MEMBER_UNRESOLVED",
                details: Js::obj(vec![("workspaceId", Js::str(id))]),
            });
        }
    }
    if !conflicts.is_empty() {
        return Err(GroupError::Conflict {
            message: "Another project has write access; set it read-only first".into(),
            code: "REPO_GROUP_WRITER_CONFLICT",
            details: Js::obj(vec![("conflicts", Js::Arr(conflicts))]),
        });
    }
    for writable in members.iter().filter(|id| !protected.contains(id)) {
        let Some(writable_root) = memberships.root(writable)? else { continue };
        for read_only in &protected {
            let overlaps = memberships
                .root(read_only)?
                .is_some_and(|root| roots_overlap(&writable_root, &root, host));
            // Revoking a saved member's access may leave a mixed overlap.
            if !overlaps || (saved_writer(writable) && saved.contains(read_only)) {
                continue;
            }
            return Err(GroupError::Conflict {
                message: "Overlapping project members must have compatible read-only settings"
                    .into(),
                code: "REPO_GROUP_ACCESS_POLICY_CONFLICT",
                details: Js::obj(vec![
                    ("writableWorkspaceId", Js::str(writable)),
                    ("readOnlyWorkspaceId", Js::str(read_only)),
                ]),
            });
        }
    }
    Ok(super::file::prune_read_only(&protected, members))
}
