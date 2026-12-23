//! The task tree scan behind the Tasks panel: forge's `getFullTaskHierarchy`
//! and coc's archive folder node, with the same `readdir` / `stat` calls.
//!
//! - Names come back in `readdir` order: libuv sorts them by bytes on Unix and
//!   keeps the filesystem's order on Windows. A name that is not UTF-8 is read
//!   lossily, as Node decodes it, so its `stat` fails and it is skipped.
//! - `stat` follows links: a link to a folder is walked, a broken link skipped.
//! - Paths are built with Node's `path.join` for the host, relative paths with
//!   `/`. The root keeps the spelling it was given.
//! - A document's `modifiedTime` is `stats.mtime` in epoch ms
//!   (`Math.round(mtimeMs)`).
//! - Status frontmatter is cut here, between the opening `---` and the next
//!   `---`, trimmed; the caller reads `status` from it with its YAML parser.

use std::collections::HashMap;
use std::fs;
use std::time::UNIX_EPOCH;

use coc_base::paths::to_forward_slashes;
use coc_base::workspace::node_path_join;

use super::parse_file_name;
use crate::forge_utils::js_trim;

const ARCHIVE_FOLDER_NAME: &str = "archive";

/// Context and documentation files that are not tasks (`isContextFile`).
const CONTEXT_FILES: [&str; 15] = [
    "readme",
    "readme.md",
    "claude.md",
    "license",
    "license.md",
    "changelog.md",
    "contributing.md",
    "code_of_conduct.md",
    "security.md",
    "index",
    "index.md",
    "context",
    "context.md",
    ".gitignore",
    ".gitattributes",
];

pub fn is_context_file(file_name: &str) -> bool {
    CONTEXT_FILES.contains(&file_name.to_lowercase().as_str())
}

/// One markdown file of the tree.
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
#[derive(Clone, Debug, PartialEq)]
pub struct ScannedTaskDocument {
    pub base_name: String,
    pub doc_type: Option<String>,
    pub file_name: String,
    pub file_path: String,
    /// `stats.mtime` in epoch ms.
    pub modified_time: f64,
    pub is_archived: bool,
    pub relative_path: Option<String>,
    /// The trimmed frontmatter text of a task document, when it has some.
    /// Always `None` for context documents, which carry no status.
    pub frontmatter: Option<String>,
}

/// Documents sharing a base name, folder and archived state.
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
#[derive(Clone, Debug, PartialEq)]
pub struct ScannedTaskGroup {
    pub base_name: String,
    pub documents: Vec<ScannedTaskDocument>,
    pub is_archived: bool,
    /// The latest `modified_time` of the group, the first one on ties.
    pub latest_modified_time: f64,
}

/// One folder of the tree; `tasks` is always empty, so it is not carried.
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
#[derive(Clone, Debug, PartialEq)]
pub struct ScannedTaskFolder {
    pub name: String,
    pub folder_path: String,
    pub relative_path: String,
    pub is_archived: bool,
    pub children: Vec<ScannedTaskFolder>,
    pub document_groups: Vec<ScannedTaskGroup>,
    pub single_documents: Vec<ScannedTaskDocument>,
    /// Present only when the folder holds at least one context document.
    pub context_documents: Option<Vec<ScannedTaskDocument>>,
    /// The task root the folder was scanned from, when the scan was of a
    /// repo's task roots (`task_files::TaskRepo::tree`).
    pub task_root_path: Option<String>,
}

fn join(base: &str, name: &str) -> String {
    node_path_join(cfg!(windows), &[base, name])
}

/// `toForwardSlashes(relativePath ? path.join(relativePath, item) : item)`.
fn child_relative_path(relative_path: &str, name: &str) -> String {
    if relative_path.is_empty() {
        to_forward_slashes(name)
    } else {
        to_forward_slashes(&join(relative_path, name))
    }
}

/// `fs.promises.readdir(dir)`: every name or nothing.
fn read_dir_names(dir: &str) -> Option<Vec<String>> {
    let mut names = fs::read_dir(dir)
        .ok()?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    if cfg!(not(windows)) {
        names.sort();
    }
    Some(names.into_iter().map(|name| name.to_string_lossy().into_owned()).collect())
}

/// `Math.round` (halves toward +∞).
fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `stats.mtime.getTime()`: `Math.round(sec * 1e3 + nsec / 1e6)`.
fn mtime_ms(metadata: &fs::Metadata) -> f64 {
    let Ok(modified) = metadata.modified() else { return f64::NAN };
    let ms = match modified.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs() as f64 * 1e3 + f64::from(after.subsec_nanos()) / 1e6,
        Err(before) => {
            // Node keeps a non-negative nanosecond part under a floored second.
            let before = before.duration();
            let nanos = before.subsec_nanos();
            let secs = before.as_secs() as f64 + if nanos > 0 { 1.0 } else { 0.0 };
            let nsec = if nanos > 0 { 1_000_000_000 - nanos } else { 0 };
            -secs * 1e3 + f64::from(nsec) / 1e6
        }
    };
    js_round(ms)
}

/// `parseTaskStatus` up to the YAML parse: the trimmed text between a leading
/// `---` and the next `---`, or `None` when there is none or it is blank. An
/// unreadable file has none.
pub fn read_frontmatter(file_path: &str) -> Option<String> {
    let bytes = fs::read(file_path).ok()?;
    frontmatter_of(&String::from_utf8_lossy(&bytes))
}

pub fn frontmatter_of(content: &str) -> Option<String> {
    if !content.starts_with("---") {
        return None;
    }
    let end = content[3..].find("---")? + 3;
    let text = js_trim(&content[3..end]);
    (!text.is_empty()).then(|| text.to_owned())
}

fn document(
    name: &str,
    item_path: String,
    metadata: &fs::Metadata,
    is_archived: bool,
    relative_path: &str,
    frontmatter: Option<String>,
) -> ScannedTaskDocument {
    let (base_name, doc_type) = parse_file_name(name);
    ScannedTaskDocument {
        base_name,
        doc_type,
        file_name: name.to_owned(),
        file_path: item_path,
        modified_time: mtime_ms(metadata),
        is_archived,
        relative_path: (!relative_path.is_empty()).then(|| relative_path.to_owned()),
        frontmatter,
    }
}

/// `scanDocumentsRecursively`: every task `.md` file under `dir`, depth first
/// in `readdir` order; `archive` folders are skipped unless already archived.
pub fn scan_documents(
    dir: &str,
    relative_path: &str,
    is_archived: bool,
) -> Vec<ScannedTaskDocument> {
    let mut documents = Vec::new();
    collect_documents(dir, relative_path, is_archived, &mut documents);
    documents
}

fn collect_documents(
    dir: &str,
    relative_path: &str,
    is_archived: bool,
    out: &mut Vec<ScannedTaskDocument>,
) {
    let Some(names) = read_dir_names(dir) else { return };
    for name in names {
        let item_path = join(dir, &name);
        let Ok(metadata) = fs::metadata(&item_path) else { continue };
        if metadata.is_dir() {
            if !is_archived && name == ARCHIVE_FOLDER_NAME {
                continue;
            }
            let sub = child_relative_path(relative_path, &name);
            collect_documents(&item_path, &sub, is_archived, out);
        } else if metadata.is_file() && name.ends_with(".md") && !is_context_file(&name) {
            let frontmatter = read_frontmatter(&item_path);
            out.push(document(
                &name,
                item_path,
                &metadata,
                is_archived,
                relative_path,
                frontmatter,
            ));
        }
    }
}

/// `scanContextDocumentsInFolder`: the context `.md` files directly in `dir`.
fn scan_context_documents(
    dir: &str,
    relative_path: &str,
    is_archived: bool,
) -> Vec<ScannedTaskDocument> {
    let Some(names) = read_dir_names(dir) else { return Vec::new() };
    let mut documents = Vec::new();
    for name in names {
        if !name.ends_with(".md") || !is_context_file(&name) {
            continue;
        }
        let item_path = join(dir, &name);
        let Ok(metadata) = fs::metadata(&item_path) else { continue };
        if metadata.is_file() {
            documents.push(document(&name, item_path, &metadata, is_archived, relative_path, None));
        }
    }
    documents
}

/// `groupTaskDocuments`: documents keyed by base name, archived state and
/// folder; keys with two or more documents become groups, in first-seen order.
pub fn group_documents(
    documents: Vec<ScannedTaskDocument>,
) -> (Vec<ScannedTaskGroup>, Vec<ScannedTaskDocument>) {
    let mut order: Vec<Vec<ScannedTaskDocument>> = Vec::new();
    let mut index: HashMap<(String, bool, String), usize> = HashMap::new();
    for doc in documents {
        let key =
            (doc.base_name.clone(), doc.is_archived, doc.relative_path.clone().unwrap_or_default());
        match index.get(&key) {
            Some(&at) => order[at].push(doc),
            None => {
                index.insert(key, order.len());
                order.push(vec![doc]);
            }
        }
    }
    let mut groups = Vec::new();
    let mut singles = Vec::new();
    for mut docs in order {
        if docs.len() > 1 {
            let latest = docs.iter().skip(1).fold(docs[0].modified_time, |latest, doc| {
                if doc.modified_time > latest {
                    doc.modified_time
                } else {
                    latest
                }
            });
            groups.push(ScannedTaskGroup {
                base_name: docs[0].base_name.clone(),
                is_archived: docs[0].is_archived,
                documents: docs,
                latest_modified_time: latest,
            });
        } else {
            singles.push(docs.remove(0));
        }
    }
    (groups, singles)
}

/// Folders by relative path in insertion order, children as indices.
struct FolderArena {
    nodes: Vec<(ScannedTaskFolder, Vec<usize>)>,
    by_path: HashMap<String, usize>,
}

impl FolderArena {
    fn new(root: ScannedTaskFolder) -> Self {
        let path = root.relative_path.clone();
        Self { nodes: vec![(root, Vec::new())], by_path: HashMap::from([(path, 0)]) }
    }

    fn insert(&mut self, folder: ScannedTaskFolder, parent: Option<usize>) -> usize {
        let at = self.nodes.len();
        self.by_path.insert(folder.relative_path.clone(), at);
        self.nodes.push((folder, Vec::new()));
        if let Some(parent) = parent {
            self.nodes[parent].1.push(at);
        }
        at
    }

    fn into_tree(self) -> ScannedTaskFolder {
        let (folders, children): (Vec<_>, Vec<_>) = self.nodes.into_iter().unzip();
        let mut slots: Vec<Option<ScannedTaskFolder>> = folders.into_iter().map(Some).collect();
        build_tree(0, &mut slots, &children)
    }
}

fn build_tree(
    at: usize,
    slots: &mut [Option<ScannedTaskFolder>],
    children: &[Vec<usize>],
) -> ScannedTaskFolder {
    let mut folder = slots[at].take().expect("each folder is placed once");
    folder.children =
        children[at].iter().map(|&child| build_tree(child, slots, children)).collect();
    folder
}

fn new_folder(
    name: String,
    folder_path: String,
    relative_path: String,
    is_archived: bool,
) -> ScannedTaskFolder {
    ScannedTaskFolder {
        name,
        folder_path,
        relative_path,
        is_archived,
        children: Vec::new(),
        document_groups: Vec::new(),
        single_documents: Vec::new(),
        context_documents: None,
        task_root_path: None,
    }
}

/// `scanFoldersRecursively`: every folder under `dir`, empty ones included,
/// added under `parent` unless its relative path is already known.
fn scan_folders(
    dir: &str,
    relative_path: &str,
    is_archived: bool,
    arena: &mut FolderArena,
    parent: usize,
) {
    let Some(names) = read_dir_names(dir) else { return };
    for name in names {
        let item_path = join(dir, &name);
        let Ok(metadata) = fs::metadata(&item_path) else { continue };
        if !metadata.is_dir() {
            continue;
        }
        if !is_archived && name == ARCHIVE_FOLDER_NAME {
            continue;
        }
        let folder_relative_path = child_relative_path(relative_path, &name);
        let at = match arena.by_path.get(&folder_relative_path) {
            Some(&existing) => existing,
            None => {
                let folder = new_folder(
                    name.clone(),
                    item_path.clone(),
                    folder_relative_path.clone(),
                    is_archived,
                );
                arena.insert(folder, Some(parent))
            }
        };
        scan_folders(&item_path, &folder_relative_path, is_archived, arena, at);
    }
}

/// `getFullTaskHierarchy(tasksFolder)`: the active tree (no `archive`), with
/// groups and single documents in their folders and context documents listed
/// per folder.
pub fn scan_task_hierarchy(tasks_folder: &str) -> ScannedTaskFolder {
    let documents = scan_documents(tasks_folder, "", false);
    let (groups, singles) = group_documents(documents);

    let mut arena =
        FolderArena::new(new_folder(String::new(), tasks_folder.to_owned(), String::new(), false));
    scan_folders(tasks_folder, "", false, &mut arena, 0);

    // Intermediate folders for every document path, should a scan have missed one.
    for doc in groups.iter().flat_map(|group| group.documents.iter()).chain(singles.iter()) {
        let Some(relative_path) = doc.relative_path.as_deref() else { continue };
        let mut current = String::new();
        for part in relative_path.split('/') {
            let parent_path = current.clone();
            current =
                if current.is_empty() { part.to_owned() } else { format!("{current}/{part}") };
            if arena.by_path.contains_key(&current) {
                continue;
            }
            let folder = new_folder(
                part.to_owned(),
                join(tasks_folder, &current),
                current.clone(),
                doc.is_archived,
            );
            let parent = arena.by_path.get(&parent_path).copied();
            arena.insert(folder, parent);
        }
    }

    for group in groups {
        let path = group.documents[0].relative_path.clone().unwrap_or_default();
        if let Some(&at) = arena.by_path.get(&path) {
            arena.nodes[at].0.document_groups.push(group);
        }
    }
    for doc in singles {
        let path = doc.relative_path.clone().unwrap_or_default();
        if let Some(&at) = arena.by_path.get(&path) {
            arena.nodes[at].0.single_documents.push(doc);
        }
    }

    for (folder, _) in &mut arena.nodes {
        let context =
            scan_context_documents(&folder.folder_path, &folder.relative_path, folder.is_archived);
        if !context.is_empty() {
            folder.context_documents = Some(context);
        }
    }

    arena.into_tree()
}

/// coc's `buildArchiveFolderNode`: an `archive` folder node holding every
/// archived document as its own groups and singles, and the folder tree under
/// it (those folders stay empty). No context documents.
pub fn scan_archive_folder(archive_dir: &str) -> ScannedTaskFolder {
    let documents = scan_documents(archive_dir, ARCHIVE_FOLDER_NAME, true);
    let (groups, singles) = group_documents(documents);
    let mut node = new_folder(
        ARCHIVE_FOLDER_NAME.to_owned(),
        archive_dir.to_owned(),
        ARCHIVE_FOLDER_NAME.to_owned(),
        true,
    );
    node.document_groups = groups;
    node.single_documents = singles;
    let mut arena = FolderArena::new(node);
    scan_folders(archive_dir, ARCHIVE_FOLDER_NAME, true, &mut arena, 0);
    arena.into_tree()
}
