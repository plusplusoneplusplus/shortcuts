//! Tells language servers about files that change on disk, whoever changed
//! them: an agent, Git, a build. A server asks for this by registering
//! `workspace/didChangeWatchedFiles` with the globs it cares about.
//!
//! One thread serves every session. It watches a session's project root and
//! keeps a snapshot of the matching files, because the watcher says only that
//! a path changed, or that a whole tree has to be read again.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::thread;
use std::time::SystemTime;

use ignore::WalkBuilder;

use super::flavor;
use crate::language_servers::client_requests::Registrations;
use crate::language_servers::config_store::obj;
use crate::language_servers::file_match::matches_pattern;
use crate::language_servers::uri_mapping::{
    file_url_to_path, is_absolute, path_to_file_url, relative, resolve,
};
use crate::transcripts::json::Json;
use crate::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};

pub(super) const DID_CHANGE_WATCHED_FILES: &str = "workspace/didChangeWatchedFiles";

/// Long enough to collect a save or a small agent edit into one message.
const DEBOUNCE_MS: u32 = 200;

/// `FileChangeType`; a watcher's `kind` is a set of `1 << (type - 1)`.
const CREATED: u8 = 1;
const CHANGED: u8 = 2;
const DELETED: u8 = 3;

/// One `FileSystemWatcher`, as a test on paths relative to the project root.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct FilePattern {
    glob: String,
    base: Base,
    kinds: u8,
}

/// Where a glob starts, seen from the project root.
#[derive(Clone, Debug, PartialEq)]
enum Base {
    /// This far above the root; empty at the root itself.
    Above(String),
    /// In this folder of the project.
    Below(String),
}

fn forward_slashes(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

impl FilePattern {
    /// `None` for a watcher that can match nothing inside `root`: servers
    /// also watch their SDK's folders.
    fn parse(root: &str, watcher: &Json) -> Option<Self> {
        let kinds = match watcher.get("kind") {
            Some(Json::Num(kinds)) => *kinds as u8,
            _ => 7,
        };
        let (glob, base) = match watcher.get("globPattern")? {
            Json::Str(glob) if is_absolute(flavor(), glob) => {
                // Matching drops a path's leading slash.
                let root = format!("{}/", forward_slashes(root).trim_start_matches('/'));
                (forward_slashes(glob).trim_start_matches('/').to_owned(), Base::Above(root))
            }
            Json::Str(glob) => (glob.clone(), Base::Above(String::new())),
            pattern => {
                let base = match pattern.get("baseUri")? {
                    Json::Str(uri) => uri,
                    folder => folder.get("uri")?.as_str()?,
                };
                let base = resolve(flavor(), &[&file_url_to_path(flavor(), base)?]);
                let inside = |from: &str, to: &str| {
                    let path = forward_slashes(&relative(flavor(), from, to));
                    let outside = path == ".." || path.starts_with("../");
                    (!outside && !is_absolute(flavor(), &path)).then_some(path)
                };
                let folder = |path: String| if path.is_empty() { path } else { path + "/" };
                let base = match inside(&base, root) {
                    Some(above) => Base::Above(folder(above)),
                    None => Base::Below(folder(inside(root, &base)?)),
                };
                (pattern.get("pattern")?.as_str()?.to_owned(), base)
            }
        };
        Some(Self { glob, base, kinds })
    }

    fn matches(&self, path: &str) -> bool {
        match &self.base {
            Base::Above(prefix) if prefix.is_empty() => matches_pattern(&self.glob, path),
            Base::Above(prefix) => matches_pattern(&self.glob, &format!("{prefix}{path}")),
            Base::Below(folder) => {
                path.strip_prefix(folder).is_some_and(|path| matches_pattern(&self.glob, path))
            }
        }
    }
}

/// The files inside `root` a server asked to hear about.
pub(super) fn watched_patterns(root: &str, registrations: &Registrations) -> Vec<FilePattern> {
    let root = resolve(flavor(), &[root]);
    let mut patterns = Vec::new();
    for registration in &registrations.0 {
        if registration.method != DID_CHANGE_WATCHED_FILES {
            continue;
        }
        let options = registration.register_options.as_ref();
        if let Some(Json::Arr(watchers)) = options.and_then(|options| options.get("watchers")) {
            patterns.extend(watchers.iter().filter_map(|w| FilePattern::parse(&root, w)));
        }
    }
    patterns
}

/// What a session is told: its serial, the process it was meant for, and the
/// notification's parameters.
pub(super) type OnChange = Box<dyn Fn(u32, u64, Json) + Send>;

enum Command {
    Watch { serial: u32, epoch: u64, root: String, patterns: Vec<FilePattern> },
    Unwatch(u32),
    Batch(WatchBatch),
    Stop,
}

pub(super) struct WatchedFiles {
    tx: Sender<Command>,
}

impl WatchedFiles {
    pub fn start(on_change: OnChange) -> Self {
        let (tx, rx) = channel();
        let batches = tx.clone();
        thread::Builder::new()
            .name("language-server-files".into())
            .spawn(move || run(&rx, &batches, &on_change))
            .expect("spawning the watched-files thread");
        Self { tx }
    }

    /// Replaces what a session watches.
    pub fn watch(&self, serial: u32, epoch: u64, root: String, patterns: Vec<FilePattern>) {
        let _ = self.tx.send(Command::Watch { serial, epoch, root, patterns });
    }

    pub fn unwatch(&self, serial: u32) {
        let _ = self.tx.send(Command::Unwatch(serial));
    }
}

impl Drop for WatchedFiles {
    fn drop(&mut self) {
        let _ = self.tx.send(Command::Stop);
    }
}

fn run(rx: &Receiver<Command>, batches: &Sender<Command>, on_change: &OnChange) {
    // Only while something is watched: the service wakes up to check its roots.
    let mut service: Option<WatchService> = None;
    let mut watched: HashMap<u32, Watched> = HashMap::new();
    while let Ok(command) = rx.recv() {
        match command {
            Command::Watch { serial, epoch, root, patterns } => {
                let service = service.get_or_insert_with(|| {
                    let batches = batches.clone();
                    WatchService::new(move |batch| {
                        let _ = batches.send(Command::Batch(batch));
                    })
                });
                let kept = watched.remove(&serial).map(|old| old.subscription);
                let subscription = match kept {
                    Some(subscription) => subscription,
                    None => match service.subscribe(WatchSubscription {
                        workspace_id: String::new(),
                        root: (&root).into(),
                        recursive: true,
                        filter: WatchFilter {
                            ignore_dirs: ignored_folders(&root),
                            ..WatchFilter::default()
                        },
                        debounce_ms: DEBOUNCE_MS,
                    }) {
                        Ok(subscription) => subscription,
                        Err(_) => continue,
                    },
                };
                watched.insert(serial, Watched::new(subscription, epoch, root, patterns));
            }
            Command::Unwatch(serial) => {
                if let (Some(old), Some(service)) = (watched.remove(&serial), &service) {
                    let _ = service.unsubscribe(old.subscription);
                }
                if watched.is_empty() {
                    service = None;
                }
            }
            Command::Batch(batch) => {
                let session = watched
                    .iter_mut()
                    .find(|(_, watched)| watched.subscription == batch.subscription_id);
                if let Some((serial, watched)) = session {
                    let changes =
                        if batch.rescan { watched.rescan() } else { watched.changed(&batch.paths) };
                    if !changes.is_empty() {
                        let params = watched.params(&changes);
                        on_change(*serial, watched.epoch, params);
                    }
                }
            }
            Command::Stop => return,
        }
    }
}

/// Folders that change all the time and hold nothing a server asks about.
/// `.git` is never watched.
fn ignored_folders(root: &str) -> Vec<String> {
    let mut folders = vec!["node_modules".to_owned()];
    if Path::new(root).join("Cargo.toml").exists() {
        folders.push("target".to_owned());
    }
    folders
}

type Stamp = (Option<SystemTime>, u64);

fn stamp(file: &Path) -> Option<Stamp> {
    let metadata = fs::metadata(file).ok()?;
    metadata.is_file().then(|| (metadata.modified().ok(), metadata.len()))
}

/// What one session watches.
struct Watched {
    subscription: u32,
    epoch: u64,
    root: String,
    patterns: Vec<FilePattern>,
    /// Every matching file, by its path from the root with `/` separators.
    files: HashMap<String, Stamp>,
}

impl Watched {
    fn new(subscription: u32, epoch: u64, root: String, patterns: Vec<FilePattern>) -> Self {
        let mut watched = Self { subscription, epoch, root, patterns, files: HashMap::new() };
        watched.files = watched.scan();
        watched
    }

    fn matches(&self, path: &str) -> bool {
        self.patterns.iter().any(|pattern| pattern.matches(path))
    }

    fn scan(&self) -> HashMap<String, Stamp> {
        let ignored = ignored_folders(&self.root);
        let entries = WalkBuilder::new(&self.root)
            .standard_filters(false)
            .filter_entry(move |entry| {
                let name = entry.file_name();
                entry.depth() == 0 || (name != ".git" && !ignored.iter().any(|i| name == &**i))
            })
            .build();
        entries
            .flatten()
            .filter(|entry| entry.file_type().is_some_and(|kind| !kind.is_dir()))
            .filter_map(|entry| {
                let path = entry.path().strip_prefix(&self.root).ok()?.to_str()?;
                let path = forward_slashes(path);
                if !self.matches(&path) {
                    return None;
                }
                Some((path, stamp(entry.path())?))
            })
            .collect()
    }

    /// The changes behind the paths the watcher named.
    fn changed(&mut self, paths: &[String]) -> Vec<(String, u8)> {
        let mut changes = Vec::new();
        for path in paths {
            if !self.matches(path) {
                continue;
            }
            let kind = match stamp(&Path::new(&self.root).join(path)) {
                Some(stamp) => match self.files.insert(path.clone(), stamp) {
                    Some(_) => CHANGED,
                    None => CREATED,
                },
                None if self.files.remove(path).is_some() => DELETED,
                None => continue,
            };
            changes.push((path.clone(), kind));
        }
        self.wanted(changes)
    }

    /// The changes since the last snapshot.
    fn rescan(&mut self) -> Vec<(String, u8)> {
        let now = self.scan();
        let mut before = std::mem::replace(&mut self.files, now);
        let mut changes: Vec<_> = self
            .files
            .iter()
            .filter_map(|(path, stamp)| match before.remove(path) {
                None => Some((path.clone(), CREATED)),
                Some(old) => (old != *stamp).then(|| (path.clone(), CHANGED)),
            })
            .collect();
        changes.extend(before.into_keys().map(|path| (path, DELETED)));
        changes.sort_unstable();
        self.wanted(changes)
    }

    fn wanted(&self, mut changes: Vec<(String, u8)>) -> Vec<(String, u8)> {
        changes.retain(|(path, kind)| {
            let bit = 1 << (kind - 1);
            self.patterns.iter().any(|pattern| pattern.kinds & bit != 0 && pattern.matches(path))
        });
        changes
    }

    fn params(&self, changes: &[(String, u8)]) -> Json {
        let changes = changes.iter().filter_map(|(path, kind)| {
            let uri = path_to_file_url(flavor(), &resolve(flavor(), &[&self.root, path]))?;
            Some(obj([("uri", Json::Str(uri)), ("type", Json::Num(f64::from(*kind)))]))
        });
        obj([("changes", Json::Arr(changes.collect()))])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patterns(root: &str, watchers: &str) -> Vec<FilePattern> {
        let mut registrations = Registrations::default();
        registrations.register(Json::parse(&format!(
            r#"{{"registrations":[{{"id":"1","method":"{DID_CHANGE_WATCHED_FILES}","registerOptions":{{"watchers":{watchers}}}}}]}}"#
        )).as_ref());
        watched_patterns(root, &registrations)
    }

    fn uri(path: &Path) -> String {
        path_to_file_url(flavor(), path.to_str().unwrap()).unwrap()
    }

    #[test]
    fn reads_every_form_of_pattern_servers_send() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let text = root.to_str().unwrap();
        let hits = |watcher: String, path: &str| {
            patterns(text, &format!("[{watcher}]")).iter().any(|pattern| pattern.matches(path))
        };
        let plain = |glob: &str| Json::Str(glob.into()).stringify();
        let string = |glob: &str| format!(r#"{{"globPattern":{}}}"#, plain(glob));
        let relative = |base: &Path, glob: &str| {
            let (base, glob) = (uri(base), plain(glob));
            format!(r#"{{"globPattern":{{"baseUri":"{base}","pattern":{glob}}}}}"#)
        };

        assert!(hits(string("**/*.java"), "src/App.java"));
        assert!(!hits(string("**/*.java"), "src/App.kt"));
        let absolute = format!("{}/**/*.{{go,mod}}", forward_slashes(text));
        assert!(hits(string(&absolute), "cmd/main.go"));
        assert!(hits(string(&absolute), "go.mod"));
        assert!(hits(relative(&root, "{**/*.cs,**/*.csproj}"), "lib/Lib.csproj"));
        assert!(hits(relative(dir.path(), "repo/*.sln"), "App.sln"));
        assert!(hits(relative(&root.join("lib"), "*.cs"), "lib/Lib.cs"));
        assert!(!hits(relative(&root.join("lib"), "*.cs"), "Lib.cs"));
        assert!(!hits(relative(&dir.path().join("sdk"), "**/*.dll"), "a.dll"));
    }

    #[test]
    fn tells_created_changed_and_deleted_files_apart() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_owned();
        let write = |path: &str, text: &str| {
            let file = dir.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        };
        write("a.cs", "1");
        write("old/b.cs", "1");
        write("node_modules/c.cs", "1");
        let wanted = patterns(&root, r#"[{"globPattern":"**/*.cs"}]"#);
        let mut watched = Watched::new(1, 1, root.clone(), wanted);
        let found = |changes: Vec<(String, u8)>| {
            changes.into_iter().map(|(path, kind)| format!("{path} {kind}")).collect::<Vec<_>>()
        };

        write("a.cs", "22");
        write("new.cs", "1");
        let named = ["a.cs", "new.cs", "gone.cs", "a.txt"].map(str::to_owned);
        assert_eq!(found(watched.changed(&named)), ["a.cs 2", "new.cs 1"]);

        fs::rename(dir.path().join("old"), dir.path().join("moved")).unwrap();
        write("a.cs", "333");
        assert_eq!(found(watched.rescan()), ["a.cs 2", "moved/b.cs 1", "old/b.cs 3"]);

        let only_deleted = patterns(&root, r#"[{"globPattern":"**/*.cs","kind":4}]"#);
        let mut watched = Watched::new(1, 1, root, only_deleted);
        write("a.cs", "4444");
        fs::remove_file(dir.path().join("new.cs")).unwrap();
        assert_eq!(found(watched.changed(&named)), ["new.cs 3"]);
    }
}
