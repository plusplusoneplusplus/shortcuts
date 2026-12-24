//! Where a project's artifacts are, and moving them to another folder.
//!
//! Artifacts are in `<dataDir>/repos/<workspaceId>/artifacts/` unless their
//! project names a folder of this computer: then they are in
//! `<folder>/<workspaceId>/`, for the project and for its sandboxes here. A
//! server keeps this for itself, so a thread on another computer saves there.
//!
//! `<dataDir>/repos/<workspaceId>/artifacts-folder.json` holds the project's
//! folder, or in a sandbox's workspace the project it follows. The folder is
//! never replaced by another when it is gone: a marker in it says it is the
//! right one, and without the marker every use fails.
//!
//! Uses of a project's artifacts hold a shared system lock. A move copies
//! beside them, then takes the lock alone to copy what changed meanwhile and
//! to write the new folder, which is the one step that counts: a move cut off
//! before it leaves the old folder in use, one cut off after it only leaves
//! old files to delete. [`recover`] cleans up either way.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::fsx::{self, join, Failure};
use super::ids::is_valid_canvas_id;
use super::store::{ARTIFACTS_DIR_NAME, CANVASES_DIR_NAME, DESCRIPTOR_FILE, LOCKS_DIR_NAME};
use crate::repo_groups::values::is_group_id;

const LOCATION_FILE: &str = "artifacts-folder.json";
/// In the project's own subfolder of the folder it chose.
const MARKER_FILE: &str = ".coc-artifacts.json";
const USE_LOCK: &str = ".artifacts-folder";
const MOVE_LOCK: &str = ".artifacts-move";
/// What a file manager leaves in a folder it showed.
const FILE_MANAGER_FILES: [&str; 3] = [".DS_Store", "Thumbs.db", "desktop.ini"];

/// `Failure::code` of a folder that is not there now.
pub const FOLDER_MISSING: &str = "ARTIFACTS_FOLDER_MISSING";
/// `Failure::code` of a move that can't be done as asked.
pub const MOVE_REFUSED: &str = "ARTIFACTS_MOVE_REFUSED";
/// `Failure::code` of a move that was cancelled.
pub const MOVE_CANCELLED: &str = "ARTIFACTS_MOVE_CANCELLED";

/// A folder and the id its marker has.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Chosen {
    folder: String,
    id: String,
}

/// The location file. `None` as a place is the data directory.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Location {
    /// The project whose folder this workspace follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chosen: Option<Chosen>,
    /// Where a move is copying to.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    copying_to: Vec<Option<Chosen>>,
    /// Where files a finished move copied are still to be deleted.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    delete_from: Vec<Option<Chosen>>,
}

fn coded(code: &str, message: impl Into<String>) -> Failure {
    Failure { class: "Error", code: Some(code.to_owned()), message: message.into() }
}

fn refused(message: impl Into<String>) -> Failure {
    coded(MOVE_REFUSED, message)
}

fn workspace_dir(data_dir: &str, ws: &str) -> String {
    join(&[data_dir, "repos", ws])
}

/// Only a project's artifacts, and those of its sandboxes, can be elsewhere.
fn can_move(ws: &str) -> bool {
    is_group_id(ws) || (ws.starts_with("sandbox-") && !ws.contains(['/', '\\']))
}

fn read_location(data_dir: &str, ws: &str) -> Result<Location, Failure> {
    let path = join(&[&workspace_dir(data_dir, ws), LOCATION_FILE]);
    let text = match fsx::read_text(&path) {
        Ok(text) => text,
        Err(error) if error.is_absent() => return Ok(Location::default()),
        Err(error) => return Err(error),
    };
    serde_json::from_str(&text)
        .map_err(|error| Failure::error(format!("{LOCATION_FILE} of {ws} is damaged: {error}")))
}

/// Replaces a file so that a crash leaves the old or the new one.
fn write_durably(path: &str, text: &str) -> Result<(), Failure> {
    let dir = fsx::dirname(path);
    fsx::mkdir_p(&dir)?;
    let tmp = format!("{path}.{}.tmp", uuid::Uuid::new_v4().simple());
    let written = File::create(&tmp)
        .and_then(|mut file| file.write_all(text.as_bytes()).and_then(|()| file.sync_all()))
        .map_err(|e| Failure::io(&e, "write", &tmp, None))
        .and_then(|()| fsx::rename(&tmp, path));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written.and_then(|()| sync_dir(&dir))
}

/// Makes the names in a folder survive a crash. Windows has no such call.
fn sync_dir(dir: &str) -> Result<(), Failure> {
    if cfg!(windows) {
        return Ok(());
    }
    File::open(dir).and_then(|dir| dir.sync_all()).map_err(|e| Failure::io(&e, "fsync", dir, None))
}

fn write_location(data_dir: &str, ws: &str, location: &Location) -> Result<(), Failure> {
    let text = serde_json::to_string_pretty(location).map_err(|e| Failure::error(e.to_string()))?;
    write_durably(&join(&[&workspace_dir(data_dir, ws), LOCATION_FILE]), &(text + "\n"))
}

/// A lock file of a workspace. The system frees it when its holder ends.
fn lock_file(data_dir: &str, ws: &str, name: &str) -> Result<File, Failure> {
    let dir = join(&[&workspace_dir(data_dir, ws), CANVASES_DIR_NAME, LOCKS_DIR_NAME]);
    fsx::mkdir_p(&dir)?;
    let path = join(&[&dir, name]);
    let file = File::options().write(true).create(true).truncate(false).open(&path);
    file.map_err(|e| Failure::io(&e, "open", &path, None))
}

fn lock_error(ws: &str, error: std::io::Error) -> Failure {
    Failure::io(&error, "lock", ws, None)
}

/// The folder with a workspace's artifact records.
fn records_dir(data_dir: &str, place: Option<&Chosen>, ws: &str) -> String {
    match place {
        Some(chosen) => join(&[&chosen.folder, ws]),
        None => join(&[&workspace_dir(data_dir, ws), ARTIFACTS_DIR_NAME]),
    }
}

fn marker_path(chosen: &Chosen, project: &str) -> String {
    join(&[&chosen.folder, project, MARKER_FILE])
}

/// Fails unless the project's folder is there, with its marker.
fn check_there(chosen: &Chosen, project: &str) -> Result<(), Failure> {
    let marked = fsx::read_text(&marker_path(chosen, project))
        .ok()
        .and_then(|text| serde_json::from_str::<Chosen>(&text).ok())
        .is_some_and(|marker| marker.id == chosen.id);
    if marked {
        return Ok(());
    }
    Err(coded(
        FOLDER_MISSING,
        format!(
            "Can't find the artifacts folder {}. Reconnect the drive, or put the folder back.",
            chosen.folder
        ),
    ))
}

/// Where a workspace's artifacts are. They stay there while this is held.
pub(super) struct Place {
    /// The folder with the records.
    pub ws: String,
    pub records: String,
    /// The folder deletes must stay in.
    pub root: String,
    /// Set when the folder is not there now.
    pub missing: Option<Failure>,
    _held: Option<File>,
}

impl Place {
    pub fn check(&self) -> Result<(), Failure> {
        self.missing.clone().map_or(Ok(()), Err)
    }
}

pub(super) fn open(data_dir: &str, ws: &str) -> Result<Place, Failure> {
    let default = |held| Place {
        ws: ws.to_owned(),
        records: records_dir(data_dir, None, ws),
        root: data_dir.to_owned(),
        missing: None,
        _held: held,
    };
    // A workspace with no folder has no artifacts, and a read makes none.
    if !can_move(ws) || !fsx::exists(&workspace_dir(data_dir, ws)) {
        return Ok(default(None));
    }
    loop {
        let owner = read_location(data_dir, ws)?.project.unwrap_or_else(|| ws.to_owned());
        let held = lock_file(data_dir, &owner, USE_LOCK)?;
        held.lock_shared().map_err(|e| lock_error(&owner, e))?;
        // It may have been linked to its project before the lock was held.
        if read_location(data_dir, ws)?.project.unwrap_or_else(|| ws.to_owned()) != owner {
            continue;
        }
        let Some(chosen) = read_location(data_dir, &owner)?.chosen else {
            return Ok(default(Some(held)));
        };
        return Ok(Place {
            ws: ws.to_owned(),
            records: records_dir(data_dir, Some(&chosen), ws),
            missing: check_there(&chosen, &owner).err(),
            root: chosen.folder,
            _held: Some(held),
        });
    }
}

/// Makes a sandbox's workspace follow its project's artifacts folder.
pub fn follow_project(data_dir: &str, ws: &str, project: &str) -> Result<(), Failure> {
    if !can_move(ws) || !is_group_id(project) || ws == project {
        return Err(Failure::error(format!("{ws} can't follow the artifacts folder of {project}")));
    }
    if read_location(data_dir, ws)?.project.as_deref() == Some(project) {
        return Ok(());
    }
    let alone = lock_file(data_dir, ws, USE_LOCK)?;
    alone.lock().map_err(|e| lock_error(ws, e))?;
    // What it saved before it followed goes along.
    let place = open(data_dir, project)?;
    if let Some(chosen) = read_location(data_dir, project)?.chosen {
        let (own, there) =
            (records_dir(data_dir, None, ws), records_dir(data_dir, Some(&chosen), ws));
        for id in record_ids(&own)? {
            place.check()?;
            fsx::mkdir_p(&there)?;
            move_dir(&join(&[&own, &id]), &join(&[&there, &id]))?;
        }
    }
    write_location(
        data_dir,
        ws,
        &Location { project: Some(project.to_owned()), ..Default::default() },
    )
}

/// Deletes the artifacts of a workspace that is being deleted, wherever they
/// are. Those in the data directory go with the workspace's folder.
pub fn delete_all(data_dir: &str, ws: &str) -> Result<(), Failure> {
    let place = open(data_dir, ws)?;
    place.check()?;
    delete_records(&place.records)
}

/// The project and the workspaces that follow it.
fn followers(data_dir: &str, project: &str) -> Result<Vec<String>, Failure> {
    let mut found = vec![project.to_owned()];
    for ws in fsx::read_dir(&join(&[data_dir, "repos"]))? {
        if ws != project
            && can_move(&ws)
            && read_location(data_dir, &ws)?.project.as_deref() == Some(project)
        {
            found.push(ws);
        }
    }
    Ok(found)
}

/// The record folders in a folder; none when it is not there.
pub(super) fn record_ids(records: &str) -> Result<Vec<String>, Failure> {
    let names = match fsx::read_dir(records) {
        Ok(names) => names,
        Err(error) if error.is_absent() => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let is_dir = |id: &String| {
        fs::symlink_metadata(join(&[records, id])).is_ok_and(|meta| meta.file_type().is_dir())
    };
    Ok(names.into_iter().filter(|id| is_valid_canvas_id(id) && is_dir(id)).collect())
}

/// Deletes the records in a folder, then the folder if nothing else is in it.
fn delete_records(records: &str) -> Result<(), Failure> {
    for id in record_ids(records)? {
        let dir = join(&[records, &id]);
        fs::remove_dir_all(&dir).map_err(|e| Failure::io(&e, "rm", &dir, None))?;
    }
    remove_if_empty(records)
}

fn remove_if_empty(dir: &str) -> Result<(), Failure> {
    match fs::remove_dir(dir) {
        Err(e) if ![ErrorKind::NotFound, ErrorKind::DirectoryNotEmpty].contains(&e.kind()) => {
            Err(Failure::io(&e, "rmdir", dir, None))
        }
        _ => Ok(()),
    }
}

/// Deletes a project's records from a place it does not use.
fn clear_place(data_dir: &str, project: &str, place: Option<&Chosen>) -> Result<(), Failure> {
    if let Some(chosen) = place {
        // Another disk may be there now, or none.
        check_there(chosen, project)?;
    }
    for ws in followers(data_dir, project)? {
        if ws != project {
            delete_records(&records_dir(data_dir, place, &ws))?;
        }
    }
    let own = records_dir(data_dir, place, project);
    for id in record_ids(&own)? {
        let dir = join(&[&own, &id]);
        fs::remove_dir_all(&dir).map_err(|e| Failure::io(&e, "rm", &dir, None))?;
    }
    // The marker goes last: it is what lets a cut-off cleanup go on.
    if let Some(chosen) = place {
        fsx::unlink(&marker_path(chosen, project))?;
    }
    remove_if_empty(&own)
}

/// A file as it was when it was copied.
#[derive(Clone, PartialEq)]
struct Stamp {
    size: u64,
    modified: Option<SystemTime>,
}

/// Every file of a workspace's records, by path under the records folder.
fn files_of(records: &str) -> Result<BTreeMap<PathBuf, Stamp>, Failure> {
    fn walk(root: &Path, at: &Path, out: &mut BTreeMap<PathBuf, Stamp>) -> Result<(), Failure> {
        let dir = root.join(at);
        let shown = |path: &Path| path.to_string_lossy().into_owned();
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            // Deleted since it was listed.
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(Failure::io(&e, "scandir", &shown(&dir), None)),
        };
        for entry in entries {
            let entry = entry.map_err(|e| Failure::io(&e, "scandir", &shown(&dir), None))?;
            let path = at.join(entry.file_name());
            let meta = match fs::symlink_metadata(root.join(&path)) {
                Ok(meta) => meta,
                // A save's temporary file, renamed since.
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(Failure::io(&e, "lstat", &shown(&root.join(&path)), None)),
            };
            if meta.is_dir() {
                walk(root, &path, out)?;
            } else if meta.is_file() {
                out.insert(path, Stamp { size: meta.len(), modified: meta.modified().ok() });
            } else {
                let path = shown(&root.join(&path));
                return Err(refused(format!("{path} is a link, which can't be moved")));
            }
        }
        Ok(())
    }
    let mut out = BTreeMap::new();
    for id in record_ids(records)? {
        walk(Path::new(records), Path::new(&id), &mut out)?;
    }
    Ok(out)
}

fn hash_of(path: &str) -> Result<[u8; 32], Failure> {
    let failed = |e: std::io::Error| Failure::io(&e, "read", path, None);
    let mut file = File::open(path).map_err(failed)?;
    let (mut hash, mut buffer) = (Sha256::new(), vec![0u8; 64 * 1024]);
    loop {
        match file.read(&mut buffer).map_err(failed)? {
            0 => return Ok(hash.finalize().into()),
            n => hash.update(&buffer[..n]),
        }
    }
}

/// Copies a file, writes it through to the disk and compares it. `false`
/// when the source is gone.
fn copy_file(from: &str, to: &str) -> Result<bool, Failure> {
    let mut source = match File::open(from) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(Failure::io(&e, "open", from, None)),
    };
    fsx::mkdir_p(&fsx::dirname(to))?;
    let failed = |e: std::io::Error| Failure::io(&e, "write", to, None);
    let mut target = File::create(to).map_err(failed)?;
    let (mut hash, mut buffer) = (Sha256::new(), vec![0u8; 64 * 1024]);
    loop {
        let read = source.read(&mut buffer).map_err(|e| Failure::io(&e, "read", from, None))?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
        target.write_all(&buffer[..read]).map_err(failed)?;
    }
    target.sync_all().map_err(failed)?;
    drop(target);
    let copied: [u8; 32] = hash.finalize().into();
    if hash_of(to)? != copied {
        return Err(Failure::error(format!("The copy {to} differs from its original")));
    }
    Ok(true)
}

/// Copies a tree that nothing else writes to.
pub(super) fn copy_tree(from: &str, to: &str) -> Result<(), Failure> {
    for name in fsx::read_dir(from)? {
        let (source, target) = (join(&[from, &name]), join(&[to, &name]));
        let meta =
            fs::symlink_metadata(&source).map_err(|e| Failure::io(&e, "lstat", &source, None))?;
        if meta.is_dir() {
            copy_tree(&source, &target)?;
        } else if meta.is_file() {
            copy_file(&source, &target)?;
        } else {
            return Err(Failure::error(format!("{source} is a link, which can't be moved")));
        }
    }
    Ok(())
}

/// Moves a record's folder, also to another disk. The target appears whole.
pub(super) fn move_dir(from: &str, to: &str) -> Result<(), Failure> {
    let error = match fs::rename(from, to) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if error.kind() != ErrorKind::CrossesDevices {
        return Err(Failure::io(&error, "rename", from, Some(to)));
    }
    let staged = join(&[
        &fsx::dirname(to),
        &format!("{}{}", fsx::CANVAS_TEMP_PREFIX, uuid::Uuid::new_v4().simple()),
    ]);
    let copied = copy_tree(from, &staged).and_then(|()| fsx::rename(&staged, to));
    if copied.is_err() {
        let _ = fs::remove_dir_all(&staged);
    }
    copied?;
    fs::remove_dir_all(from).map_err(|e| Failure::io(&e, "rm", from, None))
}

/// How far a move is.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// This many files are copied, of this many.
    Copied(usize, usize),
    /// Everything is copied; the new folder is about to be used.
    Switching,
    /// The new folder is in use; the old files are about to be deleted.
    Switched,
}

/// What a finished move leaves to say.
#[derive(Clone, Debug, PartialEq)]
pub struct Moved {
    pub files: usize,
    /// Why the old files are still there. The next [`recover`] tries again.
    pub not_deleted: Option<String>,
}

/// The artifacts folder of a project as the settings show it.
#[derive(Clone, Debug, PartialEq)]
pub struct Status {
    /// The chosen folder; `None` for the data directory.
    pub folder: Option<String>,
    /// Why it can't be used now.
    pub missing: Option<String>,
    pub artifacts: usize,
    pub bytes: u64,
}

pub fn status(data_dir: &str, project: &str) -> Result<Status, Failure> {
    let place = open(data_dir, project)?;
    let chosen = read_location(data_dir, project)?.chosen;
    let (mut artifacts, mut bytes) = (0, 0);
    if place.missing.is_none() {
        for ws in followers(data_dir, project)? {
            let records = records_dir(data_dir, chosen.as_ref(), &ws);
            for (path, stamp) in files_of(&records)? {
                bytes += stamp.size;
                let own = path.components().count() == 2;
                artifacts += usize::from(own && path.ends_with(DESCRIPTOR_FILE));
            }
        }
    }
    Ok(Status {
        folder: chosen.map(|chosen| chosen.folder),
        missing: place.missing.map(|failure| failure.message),
        artifacts,
        bytes,
    })
}

/// Held by the one move of a project; `None` while another runs.
fn only_mover(data_dir: &str, project: &str) -> Result<Option<File>, Failure> {
    let file = lock_file(data_dir, project, MOVE_LOCK)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(lock_error(project, e)),
    }
}

/// Deletes what a move that was cut off left behind. Does nothing while one
/// runs.
pub fn recover(data_dir: &str, project: &str) -> Result<(), Failure> {
    let location = read_location(data_dir, project)?;
    if location.copying_to.is_empty() && location.delete_from.is_empty() {
        return Ok(());
    }
    match only_mover(data_dir, project)? {
        Some(_mover) => clean_up(data_dir, project),
        None => Ok(()),
    }
}

/// [`recover`], with the move lock held.
fn clean_up(data_dir: &str, project: &str) -> Result<(), Failure> {
    let mut location = read_location(data_dir, project)?;
    let used = location.chosen.clone();
    let mut first_error = None;
    let mut kept = |places: Vec<Option<Chosen>>| {
        let mut left = Vec::new();
        for place in places {
            // The marker was the last thing deleted, or never written.
            let gone = place.as_ref().is_some_and(|chosen| {
                fsx::exists(&chosen.folder) && !fsx::exists(&marker_path(chosen, project))
            });
            if gone || place == used {
                continue;
            }
            if let Err(error) = clear_place(data_dir, project, place.as_ref()) {
                first_error.get_or_insert(error);
                left.push(place);
            }
        }
        left
    };
    location.copying_to = kept(std::mem::take(&mut location.copying_to));
    location.delete_from = kept(std::mem::take(&mut location.delete_from));
    write_location(data_dir, project, &location)?;
    first_error.map_or(Ok(()), Err)
}

fn real(path: &str) -> Result<PathBuf, Failure> {
    fs::canonicalize(path).map_err(|e| Failure::io(&e, "realpath", path, None))
}

/// Checks a folder someone chose, creates it if it is new, and names it without
/// a trailing separator.
fn check_folder(data_dir: &str, project: &str, folder: &str) -> Result<String, Failure> {
    let folder = folder.trim();
    if !Path::new(folder).is_absolute() {
        return Err(refused("Enter the folder's full path"));
    }
    let folder = coc_base::workspace::node_path_resolve(cfg!(windows), folder);
    // A new folder in one that exists is made here; a longer missing path is
    // more likely a typo, or a drive that isn't connected.
    let is_new = !fsx::exists(&folder);
    let there = if is_new { fsx::dirname(&folder) } else { folder.clone() };
    if !fs::metadata(&there).is_ok_and(|meta| meta.is_dir()) {
        return Err(refused(format!("The folder {there} doesn't exist")));
    }
    let at = real(&there)?;
    if at.starts_with(real(data_dir)?) {
        return Err(refused("Choose a folder outside CoC's data folder"));
    }
    if let Some(now) = read_location(data_dir, project)?.chosen {
        for ws in followers(data_dir, project)? {
            let records = records_dir(data_dir, Some(&now), &ws);
            if fsx::exists(&records) && at.starts_with(real(&records)?) {
                return Err(refused(format!("Choose a folder outside {records}")));
            }
        }
    }
    if is_new {
        fs::create_dir(&folder)
            .map_err(|e| refused(format!("Can't create the folder {folder}: {e}")))?;
    }
    Ok(folder)
}

/// Refuses a records folder that has something in it.
fn check_empty(records: &str) -> Result<(), Failure> {
    let names = match fsx::read_dir(records) {
        Ok(names) => names,
        Err(error) if error.code.as_deref() == Some("ENOENT") => return Ok(()),
        Err(error) => return Err(error),
    };
    if names.iter().all(|name| FILE_MANAGER_FILES.contains(&name.as_str())) {
        return Ok(());
    }
    Err(refused(format!("{records} already has files in it. Choose another folder.")))
}

/// Moves a project's artifacts, and those of the workspaces that follow it,
/// to `folder`, or to the data directory for `None`. `on_step` hears how far
/// it is; an error of it, up to `Switching`, stops the move and undoes it.
///
/// `leave_missing`: when the folder in use is gone, start empty in the new one
/// instead of failing. The records in the old folder stay there.
pub fn move_to(
    data_dir: &str,
    project: &str,
    folder: Option<&str>,
    leave_missing: bool,
    on_step: &dyn Fn(Step) -> Result<(), Failure>,
) -> Result<Moved, Failure> {
    if !is_group_id(project) {
        return Err(refused("Only a project has an artifacts folder"));
    }
    let _mover = only_mover(data_dir, project)?
        .ok_or_else(|| refused("This project's artifacts are being moved already"))?;
    // Old files on a drive that is gone don't stop a move to another folder.
    let _ = clean_up(data_dir, project);
    let from = read_location(data_dir, project)?.chosen;
    let lost = match from.as_ref().map(|chosen| check_there(chosen, project)) {
        Some(Err(error)) if !leave_missing => return Err(error),
        Some(Err(_)) => true,
        _ => false,
    };
    let to = match folder {
        None => None,
        Some(folder) => {
            let folder = check_folder(data_dir, project, folder)?;
            Some(Chosen { folder, id: uuid::Uuid::new_v4().to_string() })
        }
    };
    let same = match (&from, &to) {
        (None, None) => true,
        (Some(from), Some(to)) => !lost && real(&from.folder)? == real(&to.folder)?,
        _ => false,
    };
    if same {
        return Ok(Moved { files: 0, not_deleted: None });
    }
    for ws in followers(data_dir, project)? {
        check_empty(&records_dir(data_dir, to.as_ref(), &ws))?;
    }

    let mut location = read_location(data_dir, project)?;
    location.copying_to.push(to.clone());
    write_location(data_dir, project, &location)?;
    let copied = (|| {
        if let Some(to) = &to {
            let text = serde_json::to_string(to).map_err(|e| Failure::error(e.to_string()))?;
            write_durably(&marker_path(to, project), &(text + "\n"))?;
        }
        copy_and_switch(data_dir, project, &from, &to, lost, on_step)
    })();
    let files = match copied {
        Ok(files) => files,
        Err(error) => {
            // What can't be deleted now is still named in the location file.
            let _ = clean_up(data_dir, project);
            return Err(error);
        }
    };
    let deleted = on_step(Step::Switched).and_then(|()| clean_up(data_dir, project));
    Ok(Moved { files, not_deleted: deleted.err().map(|error| error.message) })
}

fn copy_and_switch(
    data_dir: &str,
    project: &str,
    from: &Option<Chosen>,
    to: &Option<Chosen>,
    lost: bool,
    on_step: &dyn Fn(Step) -> Result<(), Failure>,
) -> Result<usize, Failure> {
    let mut copied: BTreeMap<String, BTreeMap<PathBuf, Stamp>> = BTreeMap::new();
    // One pass beside the chats that save, one with nothing else saving.
    for last in [false, true] {
        let alone = lock_file(data_dir, project, USE_LOCK)?;
        if last {
            alone.lock().map_err(|e| lock_error(project, e))?;
        }
        let mut now = BTreeMap::new();
        if !lost {
            for ws in followers(data_dir, project)? {
                let files = files_of(&records_dir(data_dir, from.as_ref(), &ws))?;
                now.insert(ws, files);
            }
        }
        let total = now.values().map(BTreeMap::len).sum();
        let (mut done, mut changed) = (0, BTreeSet::new());
        for (ws, files) in &now {
            let source = records_dir(data_dir, from.as_ref(), ws);
            let target = records_dir(data_dir, to.as_ref(), ws);
            if !copied.contains_key(ws) && ws != project {
                // A sandbox made since the move began.
                check_empty(&target)?;
            }
            let before = copied.entry(ws.clone()).or_default();
            let path_in =
                |root: &str, file: &Path| Path::new(root).join(file).to_string_lossy().into_owned();
            let gone: Vec<PathBuf> =
                before.keys().filter(|file| !files.contains_key(*file)).cloned().collect();
            for file in gone {
                fsx::unlink(&path_in(&target, &file))?;
                before.remove(&file);
                // Folders of a deleted record, from the inside out.
                for dir in file.ancestors().skip(1).filter(|dir| !dir.as_os_str().is_empty()) {
                    remove_if_empty(&path_in(&target, dir))?;
                }
            }
            for (file, stamp) in files {
                if before.get(file) != Some(stamp) {
                    before.remove(file);
                    if copy_file(&path_in(&source, file), &path_in(&target, file))? {
                        let target = Path::new(&target).join(file);
                        let depth = file.components().count();
                        changed.extend(target.ancestors().skip(1).take(depth).map(Path::to_owned));
                        before.insert(file.clone(), stamp.clone());
                    }
                }
                done += 1;
                on_step(Step::Copied(done, total))?;
            }
        }
        for dir in changed {
            sync_dir(&dir.to_string_lossy())?;
        }
        if !last {
            continue;
        }
        if let Some(to) = to {
            check_there(to, project)?;
        }
        on_step(Step::Switching)?;
        let mut location = read_location(data_dir, project)?;
        location.chosen = to.clone();
        if !lost {
            location.delete_from.push(from.clone());
        }
        // Nothing may delete from the folder now in use.
        location.copying_to.retain(|place| place != to);
        location.delete_from.retain(|place| place != to);
        write_location(data_dir, project, &location)?;
        return Ok(total);
    }
    unreachable!("the last pass returns")
}
