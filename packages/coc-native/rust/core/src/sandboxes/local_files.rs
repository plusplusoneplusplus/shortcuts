//! Private copies of a sandbox's small ignored files, kept while its folder is
//! gone (was coc's `sandbox-local-files.ts`, whose format this keeps, so either
//! side restores what the other saved).
//!
//! `<dataDir>/sandbox-local-files/<id>/` holds `manifest.json`, the JSON list
//! of `{ path, mode, link? }` in UTF-16 order, and the files under `files/`.
//! Files that could not go back stay in `<id>-conflicts`. Generated folders,
//! compiled files and binaries are left out; more than 5 MB in one file or
//! 50 MB in all is refused, so nothing is dropped silently.
//!
//! The sandbox may be in a WSL distribution ([`disk`]); the copies never are.
//!
//! [`list`], [`pack`] and [`unpack`] take the same files to another server in
//! a folder of the same format.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::forge_git::branch_service::mkdtemp;
use crate::forge_skills::node_fs::{exists, node_error, read_dir};
use crate::forge_skills::node_path::{dirname, join, resolve};
use crate::llm_tools::items;
use crate::ralph::json::Js;
use crate::sandbox_manager::remove_tree;
use disk::{Disk, Kind};

mod disk;

#[rustfmt::skip]
const GENERATED: [&str; 26] = [
    "node_modules", "target", "dist", "build", ".venv", "venv", ".next", ".turbo", "coverage",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", ".dart_tool", "DerivedData", ".build",
    "Pods", "obj", ".cache", ".parcel-cache", ".nuxt", ".svelte-kit", ".tox", "test-results",
    "playwright-report", ".nyc_output",
];
#[rustfmt::skip]
const COMPILED: [&str; 11] = [
    "node", "o", "a", "so", "dylib", "dll", "exe", "pdb", "class", "pyc", "tsbuildinfo",
];
const MAX_FILE: u64 = 5 * 1024 * 1024;
const MAX_TOTAL: u64 = 50 * 1024 * 1024;
const MAX_DIAGNOSTIC_ENTRIES: usize = 10_000;
const SEP: char = std::path::MAIN_SEPARATOR;

fn format_size(bytes: u64, floor: bool) -> String {
    let unit: u64 = if bytes >= 1024 * 1024 { 1024 * 1024 } else { 1024 };
    let value = u128::from(bytes) * 10 + if floor { 0 } else { u128::from(unit / 2) };
    let tenths = value / u128::from(unit);
    let fraction = if tenths % 10 == 0 { String::new() } else { format!(".{}", tenths % 10) };
    format!("{}{fraction} {}", tenths / 10, if unit == 1024 { "KB" } else { "MB" })
}

fn total_limit_message(groups: &HashMap<String, u64>, truncated: bool) -> String {
    let mut ranked: Vec<_> = groups.iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.encode_utf16().cmp(b.0.encode_utf16())));
    let count = if ranked.len() > 1 && u128::from(*ranked[1].1) * 2 >= u128::from(*ranked[0].1) {
        2
    } else {
        1
    };
    let names = ranked
        .iter()
        .take(count)
        .map(|(name, size)| {
            format!(
                "`{name}` ({}{})",
                if truncated { "at least " } else { "" },
                format_size(**size, truncated)
            )
        })
        .collect::<Vec<_>>()
        .join(" and ");
    format!("Sandbox kept: {}{names} {} the most space in local files; the total exceeds the {} backup limit. Delete unwanted files or move what you need, then close again.",
        if truncated { "among files checked, " } else { "" },
        if count == 1 { "takes" } else { "take" }, format_size(MAX_TOTAL, false))
}

fn changed(path: Option<&str>) -> String {
    let subject =
        path.map_or_else(|| "local files changed".to_owned(), |path| format!("`{path}` changed"));
    format!("Sandbox kept: {subject} during backup. Close again after changes stop.")
}

fn read_error(path: &str, error: &str) -> String {
    local_file_error(path, error, "read")
}

fn local_file_error(path: &str, error: &str, action: &str) -> String {
    if error.starts_with("Sandbox kept: ") {
        return error.to_owned();
    }
    let detail = error.split_once(", ").map(|(detail, _)| detail).unwrap_or("UNKNOWN");
    let detail = if detail.split_once(": ").is_some_and(|(code, _)| {
        code.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    }) {
        detail
    } else {
        "UNKNOWN"
    };
    let path = if path.is_empty() { "." } else { path };
    format!(
        "Sandbox kept: `{path}` could not be {action} ({detail}). Fix the error, then close again."
    )
}

/// Runs git with arguments in a folder and answers its output as is.
pub type RunGit<'a> = &'a dyn Fn(&[&str], &str) -> Result<String, String>;

/// One of the sandbox's worktrees; `snapshot` when its changes get committed.
pub struct Tree {
    pub dir: String,
    pub snapshot: bool,
}

#[derive(Clone, PartialEq)]
struct Entry {
    path: String,
    mode: u32,
    link: Option<String>,
}

impl Entry {
    fn to_js(&self) -> Js {
        let mut entry =
            Js::obj(vec![("path", Js::str(&self.path)), ("mode", Js::Num(f64::from(self.mode)))]);
        if let Some(link) = &self.link {
            entry.set("link", Js::str(link));
        }
        entry
    }
}

fn manifest(entries: &[Entry]) -> String {
    Js::Arr(entries.iter().map(Entry::to_js).collect()).stringify().unwrap_or_default()
}

fn read_manifest(backup: &str) -> Result<Vec<Entry>, String> {
    let file = join(&[backup, "manifest.json"]);
    let text = String::from_utf8_lossy(&read(&file)?).into_owned();
    let parsed = Js::parse(&text).ok_or("The saved local file list is not JSON")?;
    Ok(items(&parsed)
        .iter()
        .map(|entry| Entry {
            path: entry.prop("path").js_string(),
            mode: entry.prop("mode").to_number() as u32,
            link: entry.get("link").map(Js::js_string),
        })
        .collect())
}

fn read(file: &str) -> Result<Vec<u8>, String> {
    fs::read(file).map_err(|e| node_error(&e, "open", Some(file), None))
}

#[cfg(unix)]
fn mode_of(meta: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o7777
}

#[cfg(not(unix))]
fn mode_of(meta: &fs::Metadata) -> u32 {
    if meta.permissions().readonly() {
        0o444
    } else {
        0o666
    }
}

#[cfg(unix)]
fn chmod(path: &str, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|e| node_error(&e, "chmod", Some(path), None))
}

#[cfg(not(unix))]
fn chmod(path: &str, mode: u32) -> Result<(), String> {
    let set = || {
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_readonly(mode & 0o200 == 0);
        fs::set_permissions(path, permissions)
    };
    set().map_err(|e| node_error(&e, "chmod", Some(path), None))
}

/// `mkdir -p`, private to this user where new.
fn make_dirs(dir: &str) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))
}

/// Write a new file only this user can read; an existing one fails.
fn write_new(file: &str, content: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(file)
        .and_then(|mut handle| handle.write_all(content))
        .map_err(|e| node_error(&e, "open", Some(file), None))
}

fn symlink(link: &str, target: &str) -> Result<(), String> {
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(link, target);
    #[cfg(windows)]
    let made = if Path::new(&resolve(&dirname(target), &[link])).is_dir() {
        std::os::windows::fs::symlink_dir(link, target)
    } else {
        std::os::windows::fs::symlink_file(link, target)
    };
    made.map_err(|e| node_error(&e, "symlink", Some(link), Some(target)))
}

fn is_binary(bytes: &[u8]) -> bool {
    const MAGIC: [u32; 9] = [
        0x7f45_4c46,
        0xfeed_face,
        0xcefa_edfe,
        0xfeed_facf,
        0xcffa_edfe,
        0xcafe_babe,
        0xbeba_feca,
        0xcafe_babf,
        0xbfba_feca,
    ];
    if let Some(head) = bytes.first_chunk::<4>() {
        if MAGIC.contains(&u32::from_be_bytes(*head)) {
            return true;
        }
    }
    bytes.starts_with(b"MZ")
}

fn is_compiled(file: &str) -> bool {
    Path::new(file)
        .extension()
        .is_some_and(|ext| COMPILED.contains(&ext.to_string_lossy().to_lowercase().as_str()))
}

fn is_generated(part: &str) -> bool {
    GENERATED.contains(&part)
}

fn backups(data_dir: &str) -> String {
    join(&[data_dir, "sandbox-local-files"])
}

fn backup_path(data_dir: &str, id: &str) -> Result<String, String> {
    let rest = id.strip_prefix("sb").unwrap_or_default();
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid sandbox identifier".into());
    }
    Ok(join(&[&backups(data_dir), id]))
}

fn conflicts_path(data_dir: &str, id: &str) -> Result<String, String> {
    Ok(format!("{}-conflicts", backup_path(data_dir, id)?))
}

fn secure_backups(dir: &str) -> Result<(), String> {
    make_dirs(dir)?;
    let meta = fs::symlink_metadata(dir).map_err(|e| node_error(&e, "lstat", Some(dir), None))?;
    if !meta.is_dir() {
        return Err("Invalid local file backup directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid has no preconditions and cannot fail.
        if meta.uid() != unsafe { libc::getuid() } {
            return Err("Invalid local file backup owner".into());
        }
        chmod(dir, 0o700)?;
    }
    Ok(())
}

/// The files being copied into a stage folder.
struct Stage<'a> {
    disk: &'a Disk,
    root: &'a str,
    /// Without one the files are only listed, whatever their size.
    dir: Option<&'a str>,
    git: RunGit<'a>,
    /// Paths with `/` that stay behind.
    leave_out: &'a [String],
    entries: Vec<Entry>,
    sizes: Vec<u64>,
    seen: HashSet<String>,
    total: u64,
    groups: HashMap<String, u64>,
    diagnostic_entries: usize,
    truncated: bool,
}

impl<'a> Stage<'a> {
    /// The local files of the sandbox folder `root`.
    fn fill(
        disk: &'a Disk,
        root: &'a str,
        trees: &[Tree],
        git: RunGit<'a>,
        dir: Option<&'a str>,
        leave_out: &'a [String],
    ) -> Result<Self, String> {
        let mut files = Stage {
            disk,
            root,
            dir,
            git,
            leave_out,
            entries: Vec::new(),
            sizes: Vec::new(),
            seen: HashSet::new(),
            total: 0,
            groups: HashMap::new(),
            diagnostic_entries: 0,
            truncated: false,
        };
        let mut present = Vec::new();
        for tree in trees {
            let (of, real) = Disk::open(&tree.dir)?;
            if let Some(real) = real {
                if of != *disk {
                    return Err("A checkout is on a different file system".to_owned());
                }
                present.push((tree, real));
            }
        }
        if present.iter().any(|(_, real)| !disk.is_below(&disk.relative(root, real))) {
            return Err("A checkout is outside the sandbox root".to_owned());
        }
        let real: Vec<String> = present.iter().map(|(_, real)| real.clone()).collect();
        files.outside(root, &real)?;
        for (tree, real) in &present {
            files.checkout(&tree.dir, real, tree.snapshot)?;
        }
        if files.total > MAX_TOTAL {
            return Err(total_limit_message(&files.groups, files.truncated));
        }
        Ok(files)
    }

    /// A path there, with `/`.
    fn slashed(&self, path: &str) -> String {
        path.replace(self.disk.separator(), "/")
    }

    fn hold(&mut self, path: &str, boundary: &str, size: u64) -> Result<bool, String> {
        self.sizes.push(size);
        if self.dir.is_none() {
            return Ok(true);
        }
        if self.total <= MAX_TOTAL && size > MAX_FILE {
            let formatted = format_size(size, false);
            let display = if formatted == format_size(MAX_FILE, false) {
                format!("more than {formatted}")
            } else {
                formatted
            };
            return Err(format!("Sandbox kept: `{path}` exceeds the backup size limit (size {display}; file limit {}). Delete it or move what you need, then close again.", format_size(MAX_FILE, false)));
        }
        let file = self.disk.join(&[self.root, path]);
        let below = self.disk.relative(boundary, &file);
        let first = below.split(self.disk.separator()).next().unwrap_or_default();
        let group = self.disk.relative(self.root, &self.disk.join(&[boundary, first]));
        *self.groups.entry(group).or_default() += size;
        self.total += size;
        Ok(self.total <= MAX_TOTAL)
    }

    /// Copy a file, or a folder's files. Names below `boundary` decide what is
    /// generated, so a checkout may itself sit in a folder with such a name.
    fn add(&mut self, file: &str, boundary: &str) -> Result<(), String> {
        if self.truncated {
            return Ok(());
        }
        if self.total > MAX_TOTAL {
            if self.diagnostic_entries >= MAX_DIAGNOSTIC_ENTRIES {
                self.truncated = true;
                return Ok(());
            }
            self.diagnostic_entries += 1;
        }
        let path = self.disk.relative(self.root, file);
        if !self.disk.is_below(&path) {
            return Err("Invalid local file path".into());
        }
        if self.disk.relative(boundary, file).split(self.disk.separator()).any(is_generated) {
            return Ok(());
        }
        if !self.seen.insert(path.clone()) {
            return Ok(());
        }
        self.add_one(file, boundary, &path).map_err(|error| read_error(&path, &error))
    }

    fn add_one(&mut self, file: &str, boundary: &str, path: &str) -> Result<(), String> {
        let stat = match self.disk.stat(file)? {
            Kind::Directory => {
                if !is_generated(file.rsplit(self.disk.separator()).next().unwrap_or_default()) {
                    for name in self.disk.names(file)? {
                        if self.truncated {
                            break;
                        }
                        self.add(&self.disk.join(&[file, &name]), boundary)?;
                    }
                }
                return Ok(());
            }
            _ if self.leave_out.contains(&self.slashed(path)) => return Ok(()),
            Kind::Symlink(link) => {
                if !self.hold(path, boundary, link.len() as u64)? {
                    return Ok(());
                }
                self.entries.push(Entry { path: path.to_owned(), mode: 0, link: Some(link) });
                return Ok(());
            }
            Kind::Other => return Ok(()),
            Kind::File { .. } if is_compiled(file) => return Ok(()),
            Kind::File { mode, size } => (mode, size),
        };
        if self.total > MAX_TOTAL {
            self.hold(path, boundary, stat.1)?;
            return Ok(());
        }
        let whole = self.dir.is_some();
        let content = self.disk.read(file, stat, whole)?.ok_or_else(|| changed(Some(path)))?;
        if is_binary(&content) || !self.hold(path, boundary, stat.1)? {
            return Ok(());
        }
        let mode = stat.0;
        if let Some(dir) = self.dir {
            let target = join(&[dir, "files", path]);
            make_dirs(&dirname(&target))
                .map_err(|error| local_file_error(path, &error, "saved"))?;
            write_new(&target, &content)
                .map_err(|error| local_file_error(path, &error, "saved"))?;
        }
        self.entries.push(Entry { path: path.to_owned(), mode, link: None });
        Ok(())
    }

    /// Everything in the sandbox folder that is in none of its checkouts.
    fn outside(&mut self, dir: &str, trees: &[String]) -> Result<(), String> {
        for name in self
            .disk
            .names(dir)
            .map_err(|error| read_error(&self.disk.relative(self.root, dir), &error))?
        {
            if self.truncated {
                break;
            }
            let full = self.disk.join(&[dir, &name]);
            if trees.contains(&full) {
                continue;
            }
            if trees
                .iter()
                .any(|tree| tree.starts_with(&format!("{full}{}", self.disk.separator())))
            {
                if self.disk.stat(&full)? != Kind::Directory {
                    return Err("A checkout path is not a directory".into());
                }
                self.outside(&full, trees)?;
            } else {
                let root = self.root;
                self.add(&full, root)?;
            }
        }
        Ok(())
    }

    /// A checkout's ignored files, and its submodules'. One whose changes no
    /// snapshot commits must have none.
    fn checkout(&mut self, dir: &str, real: &str, snapshot: bool) -> Result<(), String> {
        let status = ["status", "--porcelain", "--untracked-files=normal"];
        if !snapshot && !(self.git)(&status, dir)?.is_empty() {
            let path = self.disk.relative(self.root, real);
            return Err(format!("Sandbox kept: nested or read-only checkout `{path}` has unsaved changes. Save them, then close again."));
        }
        #[rustfmt::skip]
        let ignored = [
            "ls-files", "--others", "--ignored", "--exclude-standard", "--directory",
            "--no-empty-directory", "-z",
        ];
        for name in (self.git)(&ignored, dir)?.split('\0').filter(|name| !name.is_empty()) {
            self.add(&self.disk.resolve(real, name), real)?;
        }
        let indexed = (self.git)(&["ls-files", "--stage", "-z"], dir)?;
        for entry in indexed.split('\0').filter(|entry| entry.starts_with("160000 ")) {
            let (_, name) = entry.split_once('\t').ok_or("Invalid submodule entry")?;
            let submodule = self.disk.resolve(real, name);
            let below = self.disk.relative(real, &submodule);
            if !self.disk.is_below(&below) {
                return Err("Invalid submodule path".into());
            }
            match self.disk.stat(&submodule)? {
                Kind::Other => continue,
                Kind::Directory => {}
                _ => return Err("Invalid submodule directory".into()),
            }
            if self.disk.stat(&self.disk.join(&[&submodule, ".git"]))? != Kind::Other {
                self.checkout(&resolve(dir, &[name]), &submodule, false)?;
            } else if !self.disk.names(&submodule)?.is_empty() {
                let root = self.root;
                self.add(&submodule, root)?;
            }
        }
        Ok(())
    }
}

fn names(dir: &str) -> Result<Vec<String>, String> {
    let entries = read_dir(dir).map_err(|e| node_error(&e, "scandir", Some(dir), None))?;
    Ok(entries.into_iter().map(|entry| entry.name).collect())
}

/// Save the local files of the sandbox `id` at `root_path`; answers how many.
/// With `verify`, only check that the last save still holds exactly them.
pub fn save(
    data_dir: &str,
    id: &str,
    root_path: &str,
    trees: &[Tree],
    git: RunGit,
    verify: bool,
) -> Result<usize, String> {
    let (disk, root) = Disk::open(root_path)?;
    let Some(root) = root else { return Ok(0) };
    if disk.stat(&root)? != Kind::Directory {
        return Err("Sandbox root is not a directory".into());
    }
    let destination = backup_path(data_dir, id)?;
    let parent = backups(data_dir);
    secure_backups(&parent)?;
    let prefix = format!(".{id}-pending-");
    let stage = mkdtemp(Path::new(&parent), &prefix)?.to_string_lossy().into_owned();
    let result = (|| {
        chmod(&stage, 0o700)?;
        let files = Stage::fill(&disk, &root, trees, git, Some(&stage), &[])?;
        let mut entries = files.entries;
        entries.sort_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
        if verify {
            unchanged(&destination, &stage, &entries)?;
            remove_tree(&stage)?;
        } else {
            replace(&destination, &stage, &entries)?;
            for name in names(&parent)?.iter().filter(|name| name.starts_with(&prefix)) {
                remove_tree(&join(&[&parent, name]))?;
            }
        }
        Ok(entries.len())
    })();
    if result.is_err() {
        let _ = remove_tree(&stage);
    }
    result
}

/// Whether the backup is byte for byte what the stage holds.
fn unchanged(destination: &str, stage: &str, entries: &[Entry]) -> Result<(), String> {
    if !exists(destination) && !entries.is_empty() {
        return Err(changed(Some(&entries[0].path)));
    }
    if exists(destination) && entries.is_empty() {
        return Err(changed(read_manifest(destination)?.first().map(|entry| entry.path.as_str())));
    }
    if entries.is_empty() {
        return Ok(());
    }
    if read(&join(&[destination, "manifest.json"]))? != manifest(entries).as_bytes() {
        let previous = read_manifest(destination)?;
        let old_by_path: HashMap<_, _> =
            previous.iter().map(|entry| (entry.path.as_str(), entry)).collect();
        let new_by_path: HashMap<_, _> =
            entries.iter().map(|entry| (entry.path.as_str(), entry)).collect();
        let different = previous.iter().chain(entries).find(|entry| {
            old_by_path.get(entry.path.as_str()) != new_by_path.get(entry.path.as_str())
        });
        return Err(changed(different.map(|entry| entry.path.as_str())));
    }
    for entry in entries.iter().filter(|entry| entry.link.is_none()) {
        let copy = |dir: &str| read(&join(&[dir, "files", &entry.path]));
        if copy(destination)? != copy(stage)? {
            return Err(changed(Some(&entry.path)));
        }
    }
    Ok(())
}

/// Put the stage where the backup is; the old one goes only once it is there.
fn replace(destination: &str, stage: &str, entries: &[Entry]) -> Result<(), String> {
    let rename = |from: &str, to: &str| {
        fs::rename(from, to).map_err(|e| node_error(&e, "rename", Some(from), Some(to)))
    };
    if entries.is_empty() {
        remove_tree(stage)?;
        return remove_tree(destination);
    }
    write_new(&join(&[stage, "manifest.json"]), manifest(entries).as_bytes())?;
    let previous = format!("{stage}-previous");
    let moved = exists(destination);
    if moved {
        rename(destination, &previous)?;
    }
    if let Err(error) = rename(stage, destination) {
        if moved {
            rename(&previous, destination)?;
        }
        return Err(error);
    }
    if moved {
        remove_tree(&previous)?;
    }
    Ok(())
}

/// Put the saved files back, never over other content. Answers whether some
/// remain in private storage instead.
pub fn restore(data_dir: &str, id: &str, root_path: &str) -> Result<bool, String> {
    let backup = backup_path(data_dir, id)?;
    let kept = conflicts_path(data_dir, id)?;
    let had_conflicts = exists(&kept);
    if !exists(&backup) {
        return Ok(had_conflicts);
    }
    let entries = read_manifest(&backup)?;
    let (disk, root) = Disk::open(root_path)?;
    let root = root.ok_or("Sandbox root is missing during restore")?;
    let mut conflicts = Vec::new();
    for entry in entries {
        if !restore_one(&disk, &backup, &root, &entry)? {
            conflicts.push(entry);
        }
    }
    if conflicts.is_empty() {
        return Ok(had_conflicts);
    }
    make_dirs(&kept)?;
    let batch = mkdtemp(Path::new(&kept), "saved-")?.to_string_lossy().into_owned();
    for entry in &conflicts {
        let file = join(&[&batch, "files", &entry.path]);
        make_dirs(&dirname(&file))?;
        match &entry.link {
            Some(link) => symlink(link, &file)?,
            None => write_new(&file, &read(&join(&[&backup, "files", &entry.path]))?)?,
        }
    }
    write_new(&join(&[&batch, "manifest.json"]), manifest(&conflicts).as_bytes())?;
    Ok(true)
}

/// Where the entry belongs, in folders made when missing; `None` when a file
/// or a link is in the way of one.
fn place(disk: &Disk, root: &str, entry: &Entry) -> Result<Option<String>, String> {
    let target = disk.resolve(root, &entry.path);
    let path = disk.relative(root, &target);
    if !disk.is_below(&path) {
        return Err("Invalid saved file path".into());
    }
    let mut current = root.to_owned();
    let parts: Vec<&str> = path.split(disk.separator()).collect();
    for part in &parts[..parts.len() - 1] {
        current = disk.join(&[&current, part]);
        if !disk.exists(&current)? {
            disk.make_dir(&current)?;
        }
        if disk.stat(&current)? != Kind::Directory {
            return Ok(None);
        }
    }
    Ok(Some(target))
}

/// Whether the entry is back where it was, now or already.
fn restore_one(disk: &Disk, backup: &str, root: &str, entry: &Entry) -> Result<bool, String> {
    let Some(target) = place(disk, root, entry)? else { return Ok(false) };
    if let Some(link) = &entry.link {
        return match disk.symlink(link, &target) {
            Ok(()) => Ok(true),
            Err(error) => match disk.stat(&target)? {
                Kind::Symlink(found) => Ok(&found == link),
                _ if disk.exists(&target)? => Ok(false),
                _ => Err(error),
            },
        };
    }
    let saved = read(&join(&[backup, "files", &entry.path]))?;
    match disk.write_new(&target, &saved, entry.mode) {
        Ok(()) => Ok(true),
        Err(error) if !disk.exists(&target)? => Err(error),
        Err(_) => Ok(match disk.stat(&target)? {
            Kind::File { mode, .. } => {
                (!disk.has_modes() || mode == entry.mode) && disk.read_whole(&target)? == saved
            }
            _ => false,
        }),
    }
}

/// A local file as a person sees it, its path with `/`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalFile {
    pub path: String,
    pub size: u64,
}

impl LocalFile {
    pub fn too_big(&self) -> bool {
        self.size > MAX_FILE
    }
}

/// Whether [`pack`] takes `files`.
pub fn fits<'a>(files: impl IntoIterator<Item = &'a LocalFile>) -> bool {
    let mut total = 0;
    files.into_iter().all(|file| {
        total += file.size;
        !file.too_big() && total <= MAX_TOTAL
    })
}

fn slashed(path: &str) -> String {
    path.replace(SEP, "/")
}

/// What is in the way of a move, from what is in the way of closing.
fn not_moved(error: String) -> String {
    let Some(reason) = error.strip_prefix("Sandbox kept: ") else { return error };
    let words = [
        ("Delete it or move what you need, then close again.", "Leave it out and move again."),
        (
            "Delete unwanted files or move what you need, then close again.",
            "Leave some out and move again.",
        ),
        ("Close again after", "Move again after"),
        ("then close again.", "then move again."),
        ("during backup", "during the move"),
        ("backup size limit", "size limit"),
        ("backup limit", "limit"),
    ];
    let reason = words.iter().fold(reason.to_owned(), |text, (old, new)| text.replace(old, new));
    format!("Not moved: {reason}")
}

/// The local files of the sandbox at `root`, also those too big to move.
pub fn list(root: &str, trees: &[Tree], git: RunGit) -> Result<Vec<LocalFile>, String> {
    let (disk, root) = Disk::open(root)?;
    let Some(root) = root else { return Ok(Vec::new()) };
    let files = Stage::fill(&disk, &root, trees, git, None, &[]).map_err(not_moved)?;
    let listed = files.entries.iter().zip(&files.sizes);
    let mut listed: Vec<LocalFile> =
        listed.map(|(entry, size)| LocalFile { path: slashed(&entry.path), size: *size }).collect();
    listed.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(listed)
}

/// Copy the local files of the sandbox at `root`, except those in `leave_out`,
/// to the new folder `into`.
pub fn pack(
    root: &str,
    trees: &[Tree],
    git: RunGit,
    leave_out: &[String],
    into: &str,
) -> Result<(), String> {
    let (disk, root) = Disk::open(root)?;
    let root = root.ok_or("Sandbox root is missing")?;
    make_dirs(into)?;
    let staged = Stage::fill(&disk, &root, trees, git, Some(into), leave_out).map_err(not_moved)?;
    let mut entries = staged.entries;
    for entry in &mut entries {
        entry.path = slashed(&entry.path);
        // Windows has no more to say than whether a file can be written.
        if !disk.has_modes() {
            entry.mode &= 0o600;
        }
    }
    write_new(&join(&[into, "manifest.json"]), manifest(&entries).as_bytes())
}

/// Put the files that [`pack`] copied to `from` in the sandbox at `root`, in
/// place of the ones its setup made there.
pub fn unpack(from: &str, root: &str) -> Result<(), String> {
    let (disk, root) = Disk::open(root)?;
    let root = root.ok_or("Sandbox root is missing")?;
    for entry in read_manifest(from)? {
        if restore_one(&disk, from, &root, &entry)? {
            continue;
        }
        if let Some(target) = place(&disk, &root, &entry)? {
            if matches!(disk.stat(&target)?, Kind::File { .. } | Kind::Symlink(_)) {
                disk.remove_file(&target)?;
            }
        }
        if !restore_one(&disk, from, &root, &entry)? {
            return Err(format!("{} can't be put in the new sandbox", entry.path));
        }
    }
    Ok(())
}

pub fn remove(data_dir: &str, id: &str) -> Result<(), String> {
    remove_tree(&backup_path(data_dir, id)?)
}

pub fn has_conflicts(data_dir: &str, id: &str) -> Result<bool, String> {
    Ok(exists(&conflicts_path(data_dir, id)?))
}

/// The saved files' paths, relative to the sandbox folder.
pub fn saved_paths(data_dir: &str, id: &str) -> Result<Vec<String>, String> {
    let backup = backup_path(data_dir, id)?;
    if !exists(&backup) {
        return Ok(Vec::new());
    }
    Ok(read_manifest(&backup)?.into_iter().map(|entry| entry.path).collect())
}

/// Whether two paths name the same file, or one is a folder over the other.
pub fn overlaps(a: &str, b: &str) -> bool {
    let (a, b) = (a.replace(SEP, "/"), b.replace(SEP, "/"));
    a == b || a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

/// Everything kept for a sandbox that is gone for good.
pub fn remove_all(data_dir: &str, id: &str) -> Result<(), String> {
    remove(data_dir, id)?;
    remove_tree(&conflicts_path(data_dir, id)?)?;
    let parent = backups(data_dir);
    if exists(&parent) {
        let prefix = format!(".{id}-pending-");
        for name in names(&parent)?.iter().filter(|name| name.starts_with(&prefix)) {
            remove_tree(&join(&[&parent, name]))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox_manager::real_path_strict;

    struct Fixture {
        dir: tempfile::TempDir,
        root: String,
    }

    const ID: &str = "sb0123";

    impl Fixture {
        /// A sandbox folder with one checkout, `app`, whose `.env` git ignores.
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = real_path_strict(&dir.path().to_string_lossy()).unwrap().unwrap();
            let root = join(&[&root, ID]);
            make_dirs(&join(&[&root, "app"])).unwrap();
            fs::write(join(&[&root, "app", ".env"]), "secret").unwrap();
            Fixture { dir, root }
        }

        fn data(&self) -> String {
            join(&[&self.dir.path().to_string_lossy(), "data"])
        }

        fn save(&self, dirs: &[&str], verify: bool) -> Result<usize, String> {
            let trees: Vec<Tree> = dirs
                .iter()
                .map(|dir| Tree { dir: join(&[&self.root, dir]), snapshot: true })
                .collect();
            let git = |args: &[&str], _: &str| {
                let ignored = args.contains(&"--ignored");
                Ok(if ignored { ".env\0".to_owned() } else { String::new() })
            };
            save(&self.data(), ID, &self.root, &trees, &git, verify)
        }
    }

    #[test]
    fn saves_and_restores_ignored_files_and_leaves_a_missing_checkout_out() {
        let sandbox = Fixture::new();
        fs::write(join(&[&sandbox.root, "notes.txt"]), "beside the checkout").unwrap();
        assert_eq!(sandbox.save(&["app", "deleted"], false), Ok(2));
        assert_eq!(sandbox.save(&["app", "deleted"], true), Ok(2));
        let list = join(&[&sandbox.data(), "sandbox-local-files", ID, "manifest.json"]);
        let list = fs::read_to_string(list).unwrap();
        assert!(list.starts_with(r#"[{"path":"app"#), "{list}");

        fs::write(join(&[&sandbox.root, "app", ".env"]), "changed").unwrap();
        assert_eq!(sandbox.save(&["app"], true), Err(changed(Some(&join(&["app", ".env"])))));

        fs::remove_dir_all(&sandbox.root).unwrap();
        make_dirs(&sandbox.root).unwrap();
        assert_eq!(restore(&sandbox.data(), ID, &sandbox.root), Ok(false));
        let env = join(&[&sandbox.root, "app", ".env"]);
        assert_eq!(fs::read_to_string(&env).unwrap(), "secret");

        fs::write(&env, "newer").unwrap();
        assert_eq!(restore(&sandbox.data(), ID, &sandbox.root), Ok(true));
        assert_eq!(fs::read_to_string(&env).unwrap(), "newer");
        assert_eq!(has_conflicts(&sandbox.data(), ID), Ok(true));
        remove_all(&sandbox.data(), ID).unwrap();
        assert!(names(&join(&[&sandbox.data(), "sandbox-local-files"])).unwrap().is_empty());
    }

    #[test]
    fn refuses_a_checkout_outside_the_sandbox_and_leaves_no_stage() {
        let sandbox = Fixture::new();
        make_dirs(&join(&[&dirname(&sandbox.root), "elsewhere"])).unwrap();
        let refused = sandbox.save(&["../elsewhere"], false);
        assert_eq!(refused, Err("A checkout is outside the sandbox root".to_owned()));
        assert!(names(&join(&[&sandbox.data(), "sandbox-local-files"])).unwrap().is_empty());
    }

    #[test]
    fn leaves_generated_compiled_and_binary_files_out() {
        let sandbox = Fixture::new();
        let app = join(&[&sandbox.root, "app"]);
        fs::remove_file(join(&[&app, ".env"])).unwrap();
        make_dirs(&join(&[&sandbox.root, "node_modules"])).unwrap();
        fs::write(join(&[&sandbox.root, "node_modules", "a.js"]), "x").unwrap();
        fs::write(join(&[&sandbox.root, "a.so"]), "x").unwrap();
        fs::write(join(&[&sandbox.root, "tool"]), b"\x7fELF...").unwrap();
        assert_eq!(sandbox.save(&["app"], false), Ok(0));
        assert!(!exists(&join(&[&sandbox.data(), "sandbox-local-files", ID])));
    }

    fn file(path: &str, size: u64) -> LocalFile {
        LocalFile { path: path.into(), size }
    }

    #[test]
    fn moves_local_files_to_another_sandbox() {
        let sandbox = Fixture::new();
        let app = join(&[&sandbox.root, "app"]);
        make_dirs(&join(&[&sandbox.root, "notes"])).unwrap();
        fs::write(join(&[&sandbox.root, "notes", "a.txt"]), "beside").unwrap();
        fs::write(join(&[&sandbox.root, "big.log"]), vec![b'x'; MAX_FILE as usize + 1]).unwrap();
        let trees = [Tree { dir: app, snapshot: true }];
        let git = |args: &[&str], _: &str| {
            let ignored = args.contains(&"--ignored");
            Ok(if ignored { ".env\0".to_owned() } else { String::new() })
        };
        let listed = list(&sandbox.root, &trees, &git).unwrap();
        let expected = [file("app/.env", 6), file("big.log", MAX_FILE + 1), file("notes/a.txt", 6)];
        assert_eq!(listed, expected);

        let packed = |name: &str| join(&[&sandbox.data(), name]);
        let refused = pack(&sandbox.root, &trees, &git, &[], &packed("all"));
        assert_eq!(refused, Err("Not moved: `big.log` exceeds the size limit (size more than 5 MB; file limit 5 MB). Leave it out and move again.".to_owned()));
        let groups = HashMap::from([("extra".to_owned(), 60 * 1024 * 1024)]);
        assert_eq!(not_moved(total_limit_message(&groups, false)), "Not moved: `extra` (60 MB) takes the most space in local files; the total exceeds the 50 MB limit. Leave some out and move again.");
        assert_eq!(
            not_moved(changed(None)),
            "Not moved: local files changed during the move. Move again after changes stop."
        );
        assert_eq!(not_moved(read_error("a", "EACCES: permission denied, open")), "Not moved: `a` could not be read (EACCES: permission denied). Fix the error, then move again.");
        let leave_out = ["big.log".to_owned()];
        pack(&sandbox.root, &trees, &git, &leave_out, &packed("some")).unwrap();

        // The new sandbox's setup made a file of its own.
        let there = join(&[&sandbox.data(), "sb9"]);
        make_dirs(&join(&[&there, "app"])).unwrap();
        fs::write(join(&[&there, "app", ".env"]), "from setup").unwrap();
        for _ in 0..2 {
            unpack(&packed("some"), &there).unwrap();
        }
        assert_eq!(fs::read_to_string(join(&[&there, "app", ".env"])).unwrap(), "secret");
        assert_eq!(fs::read_to_string(join(&[&there, "notes", "a.txt"])).unwrap(), "beside");
        assert!(!exists(&join(&[&there, "big.log"])));

        // A folder in the way is not deleted.
        fs::remove_file(join(&[&there, "app", ".env"])).unwrap();
        make_dirs(&join(&[&there, "app", ".env", "kept"])).unwrap();
        assert!(unpack(&packed("some"), &there).is_err());
        assert!(exists(&join(&[&there, "app", ".env", "kept"])));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_the_new_sandbox_is_not_followed() {
        let sandbox = Fixture::new();
        let trees = [Tree { dir: join(&[&sandbox.root, "app"]), snapshot: true }];
        let git = |args: &[&str], _: &str| {
            let ignored = args.contains(&"--ignored");
            Ok(if ignored { ".env\0".to_owned() } else { String::new() })
        };
        let packed = join(&[&sandbox.data(), "packed"]);
        pack(&sandbox.root, &trees, &git, &[], &packed).unwrap();
        let (there, outside) =
            (join(&[&sandbox.data(), "sb9"]), join(&[&sandbox.data(), "outside"]));
        make_dirs(&there).unwrap();
        make_dirs(&outside).unwrap();
        fs::write(join(&[&outside, ".env"]), "not ours").unwrap();
        symlink(&outside, &join(&[&there, "app"])).unwrap();
        assert!(unpack(&packed, &there).is_err());
        assert_eq!(fs::read_to_string(join(&[&outside, ".env"])).unwrap(), "not ours");
    }

    #[test]
    fn reports_file_and_total_limits_with_relative_paths() {
        let sandbox = Fixture::new();
        let file = join(&[&sandbox.root, "large.txt"]);
        fs::File::create(&file).unwrap().set_len(MAX_FILE + 1).unwrap();
        assert_eq!(
            sandbox.save(&["app"], false),
            Err("Sandbox kept: `large.txt` exceeds the backup size limit (size more than 5 MB; file limit 5 MB). Delete it or move what you need, then close again.".to_owned())
        );
        fs::remove_file(file).unwrap();
        make_dirs(&join(&[&sandbox.root, "extra"])).unwrap();
        for i in 0..1100 {
            fs::File::create(join(&[&sandbox.root, "extra", &format!("file-{i:04}")]))
                .unwrap()
                .set_len(64 * 1024)
                .unwrap();
        }
        assert_eq!(
            sandbox.save(&["app"], false),
            Err("Sandbox kept: `extra` (68.8 MB) takes the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.".to_owned())
        );
    }

    #[test]
    fn reports_two_ignored_folders_and_rounded_sizes() {
        let sandbox = Fixture::new();
        for (dir, count) in [("one", 32), ("two", 28)] {
            make_dirs(&join(&[&sandbox.root, "app", dir])).unwrap();
            for i in 0..count {
                fs::File::create(join(&[&sandbox.root, "app", dir, &format!("file-{i:02}")]))
                    .unwrap()
                    .set_len(1024 * 1024)
                    .unwrap();
            }
        }
        let trees = [Tree { dir: join(&[&sandbox.root, "app"]), snapshot: true }];
        let git = |args: &[&str], _: &str| {
            Ok(if args.contains(&"--ignored") { "one/\0two/\0".into() } else { String::new() })
        };
        assert_eq!(
            save(&sandbox.data(), ID, &sandbox.root, &trees, &git, false),
            Err(format!("Sandbox kept: `{}` (32 MB) and `{}` (28 MB) take the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.", join(&["app", "one"]), join(&["app", "two"])))
        );
        assert_eq!(format_size(1536, false), "1.5 KB");
        assert_eq!(format_size(5 * 1024 * 1024 + 256 * 1024, false), "5.3 MB");
        let groups = HashMap::from([("extra".to_owned(), 60 * 1024 * 1024 + 1)]);
        assert_eq!(total_limit_message(&groups, true),
            "Sandbox kept: among files checked, `extra` (at least 60 MB) takes the most space in local files; the total exceeds the 50 MB backup limit. Delete unwanted files or move what you need, then close again.");
    }

    #[test]
    fn reports_changed_and_nested_checkout_paths() {
        let sandbox = Fixture::new();
        assert_eq!(sandbox.save(&["app"], false), Ok(1));
        fs::write(join(&[&sandbox.root, "app", ".env"]), "changed").unwrap();
        assert_eq!(sandbox.save(&["app"], true), Err(changed(Some(&join(&["app", ".env"])))));
        let trees = [Tree { dir: join(&[&sandbox.root, "app"]), snapshot: false }];
        let git = |args: &[&str], _: &str| {
            Ok(if args[0] == "status" { "dirty".into() } else { String::new() })
        };
        assert_eq!(
            save(&sandbox.data(), ID, &sandbox.root, &trees, &git, false),
            Err("Sandbox kept: nested or read-only checkout `app` has unsaved changes. Save them, then close again.".to_owned())
        );
    }

    #[test]
    fn reports_read_errors_without_absolute_paths() {
        assert_eq!(
            read_error("private.txt", "EACCES: permission denied, open '/tmp/private.txt'"),
            "Sandbox kept: `private.txt` could not be read (EACCES: permission denied). Fix the error, then close again."
        );
        assert_eq!(
            local_file_error("private.txt", "ENOSPC: no space left on device, open '/tmp/private.txt'", "saved"),
            "Sandbox kept: `private.txt` could not be saved (ENOSPC: no space left on device). Fix the error, then close again."
        );
    }

    /// Linux stands in for the distribution, with the scripts that run in
    /// one. They use GNU tools (`realpath -e`, `stat --printf`), as every WSL
    /// distribution has; macOS's BSD tools take other options, so a Mac can't
    /// stand in.
    #[cfg(target_os = "linux")]
    #[test]
    fn keeps_bytes_modes_and_links_of_files_in_wsl() {
        let sandbox = Fixture::new();
        let app = join(&[&sandbox.root, "app"]);
        let (env, link) = (join(&[&app, ".env"]), join(&[&app, "env-link"]));
        let content = [0, 255, 10, 17, 128, 10];
        fs::write(&env, content).unwrap();
        chmod(&env, 0o640).unwrap();
        symlink(".env", &link).unwrap();
        fs::write(join(&[&sandbox.root, "a.so"]), "x").unwrap();
        fs::write(join(&[&sandbox.root, "tool"]), b"\x7fELF...").unwrap();
        make_dirs(&join(&[&sandbox.root, "notes", "node_modules"])).unwrap();
        fs::write(join(&[&sandbox.root, "notes", "empty"]), "").unwrap();

        let there = |path: &str| format!("test-wsl:{path}");
        let trees = [&app, &join(&[&sandbox.root, "deleted"])]
            .map(|dir| Tree { dir: there(dir), snapshot: true });
        let git = |args: &[&str], cwd: &str| {
            assert_eq!(cwd, there(&app));
            let ignored = args.contains(&"--ignored");
            Ok(if ignored { ".env\0env-link\0".to_owned() } else { String::new() })
        };
        let root = there(&sandbox.root);
        let save =
            |root: &str, verify| super::save(&sandbox.data(), ID, root, &trees, &git, verify);
        assert_eq!(save(&there(&join(&[&sandbox.root, "missing"])), false), Ok(0));
        assert_eq!(save(&root, false), Ok(3));
        assert_eq!(save(&root, true), Ok(3));
        assert_eq!(
            saved_paths(&sandbox.data(), ID).unwrap(),
            ["app/.env", "app/env-link", "notes/empty"]
        );
        fs::write(&env, "changed").unwrap();
        assert_eq!(save(&root, true), Err(changed(Some("app/.env"))));

        fs::remove_file(&env).unwrap();
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(join(&[&sandbox.root, "notes"])).unwrap();
        for _ in 0..2 {
            assert_eq!(restore(&sandbox.data(), ID, &root), Ok(false));
        }
        assert_eq!(fs::read(&env).unwrap(), content);
        assert_eq!(mode_of(&fs::metadata(&env).unwrap()), 0o640);
        assert_eq!(fs::read_link(&link).unwrap(), Path::new(".env"));
        assert!(exists(&join(&[&sandbox.root, "notes", "empty"])));

        fs::write(&env, "newer").unwrap();
        assert_eq!(restore(&sandbox.data(), ID, &root), Ok(true));
        assert_eq!(fs::read_to_string(&env).unwrap(), "newer");

        let here = [Tree { dir: app.clone(), snapshot: true }];
        let refused = super::save(&sandbox.data(), ID, &root, &here, &git, false);
        assert_eq!(refused, Err("A checkout is on a different file system".to_owned()));
    }

    #[test]
    fn refuses_ids_that_are_no_sandbox() {
        assert!(remove("/tmp", "../x").is_err());
        assert!(remove("/tmp", "sb").is_err());
    }
}
