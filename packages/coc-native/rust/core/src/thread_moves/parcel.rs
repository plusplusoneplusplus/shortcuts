//! Everything that moves with a thread's sandbox, in one file: its repos and
//! ignored files, its chats' artifacts, and of each chat the rows, the pad and
//! the AI session.
//!
//! In order: [`Side::record`] on the source, `known_commits` of the target's
//! engine, [`Side::pack`] on the source, and [`Side::unpack`] on the target,
//! which checks that all of it can be used but shows no chat yet. After the
//! switch, [`Side::adopt`] stores the chats, once. [`Side::forget`] cleans up
//! on both sides. Each can be repeated.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::halts::{Halted, Halts};
use super::sessions::Store;
use crate::canvas::CanvasStore;
use crate::dreams::now_millis;
use crate::llm_tools::Host;
use crate::processes::chat_rules::active_session;
use crate::ralph::json::Js;
use crate::sandboxes::engine::{Engine, MovingRepo};
use crate::sqlite::Database;
use crate::store::chat_move::{self, Rename};
use crate::store::chat_pads::CHAT_PADS;
use crate::store::documents::Documents;
use crate::store::process_ops::get_process_head_json;
use crate::store::queue::remove_finished_tasks_of;

/// Moves whose chats are stored here, by the workspace they are in.
const ADOPTED: &str = "thread-moves-adopted";
const LIST: &str = "parcel.json";
const ENGINE: &str = "sandbox";
const CHATS: &str = "chats";
const SESSIONS: &str = "sessions";
const ARTIFACTS: &str = "artifacts";

/// Where the providers keep their sessions on this computer.
#[derive(Clone, Debug)]
pub struct Homes {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub copilot: PathBuf,
}

/// One end of a move: a server's sandboxes and chats.
pub struct Side<H> {
    pub engine: Engine<H>,
    pub database: Database,
    pub homes: Homes,
    /// A folder of its own for each move is made in it.
    pub work: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parcel {
    root: String,
    /// As Rust names it (`macos`).
    os: String,
    workspace: String,
    branch: String,
    repos: Vec<MovingRepo>,
    chats: Vec<Chat>,
}

/// Its rows and its session are in the parcel under its place in the list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Chat {
    id: String,
    /// `None` for one that has not run yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<Session>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pad: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    halted: Option<Halted>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Session {
    provider: String,
    id: String,
    /// Where the chat works.
    cwd: String,
}

type Done<T> = Result<T, String>;

fn shown(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) if !text.is_empty() => Some(text),
        _ => None,
    }
}

fn need(value: &Js, key: &str) -> Done<String> {
    text(value, key).ok_or_else(|| format!("The sandbox has no {key}"))
}

fn utf8(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl<H: Host + Send + Sync + 'static> Side<H> {
    /// The repos of the sandbox as they are now.
    pub async fn record(&self, sandbox: &str, of: &str) -> Done<Vec<MovingRepo>> {
        self.engine.record_move(sandbox, of).await.map_err(|error| error.message)
    }

    /// Writes the parcel to `file`, given what the target said it knows. No
    /// chat of the sandbox may be running; what waits there comes along.
    pub async fn pack(
        &self,
        sandbox: &str,
        of: &str,
        repos: Vec<MovingRepo>,
        known: &[Vec<String>],
        leave_out: &[String],
        file: &Path,
    ) -> Done<()> {
        let folder = self.folder(of)?;
        remove(&folder)?;
        fs::create_dir_all(&folder).map_err(shown)?;
        let into = utf8(&folder.join(ENGINE));
        let packed = self.engine.pack_move(sandbox, of, known, leave_out, &into).await;
        let record = packed.map_err(|error| error.message)?;
        let (database, homes) = (self.database.clone(), self.homes.clone());
        let (file, of) = (file.to_owned(), of.to_owned());
        let artifacts = self.artifacts();
        blocking(move || {
            let workspace = need(&record, "workspaceId")?;
            let halts = Halts::new(database.clone())?;
            // First: one that comes meanwhile is sent after the parcel.
            let waiting = halts.waiting(&workspace)?;
            let chats = pack_chats(&database, &homes, (&workspace, &of), &folder)?;
            let packed = artifacts.pack_records(&workspace, &utf8(&folder.join(ARTIFACTS)));
            packed.map_err(|error| error.message)?;
            let (root, branch) = (need(&record, "rootPath")?, need(&record, "branch")?);
            let os = std::env::consts::OS.to_owned();
            let parcel = Parcel { root, os, workspace, branch, repos, chats };
            let list = serde_json::to_vec(&parcel).map_err(shown)?;
            fs::write(folder.join(LIST), list).map_err(shown)?;
            write_archive(&folder, &file).map_err(shown)?;
            halts.packed(&parcel.workspace, &of, waiting)?;
            remove(&folder)
        })
        .await
    }

    /// Puts the repos, files and AI sessions of the parcel `file` in the
    /// sandbox made for it, and tries whether its chats can be stored.
    pub async fn unpack(&self, sandbox: &str, of: &str, file: &Path) -> Done<()> {
        let folder = self.folder(of)?;
        let (from, to) = (file.to_owned(), folder.clone());
        let parcel = blocking(move || {
            remove(&to)?;
            read_archive(&from, &to).map_err(shown)?;
            read_parcel(&to)
        })
        .await?;
        let from = utf8(&folder.join(ENGINE));
        let Parcel { branch, repos, root, os, .. } = &parcel;
        let moved = Js::obj(vec![("rootPath", Js::str(root)), ("os", Js::str(os))]);
        let record = self.engine.unpack_move(sandbox, of, branch, repos, moved, &from).await;
        let rename = rename(&parcel, &record.map_err(|error| error.message)?)?;
        let (database, homes) = (self.database.clone(), self.homes.clone());
        let artifacts = self.artifacts();
        blocking(move || {
            artifacts.check_place(&rename.workspace.1).map_err(|error| error.message)?;
            for (index, chat) in parcel.chats.iter().enumerate() {
                if let Some(Session { provider, id, cwd }) = &chat.session {
                    let cwd = rename.path(cwd).ok_or("A chat works outside its sandbox")?;
                    let from = folder.join(SESSIONS).join(index.to_string());
                    homes.of(provider)?.unpack(id, &cwd, &from)?;
                }
                chat_move::check(&database, &chat.id, &rename, rows(&folder, index)?)
                    .map_err(shown)?;
            }
            Ok(())
        })
        .await
    }

    /// Stores the chats that [`Side::unpack`] checked. Once: they may have gone
    /// on since. Answers their ids.
    pub async fn adopt(&self, sandbox: &str, of: &str) -> Done<Vec<String>> {
        let folder = self.folder(of)?;
        let record = self.engine.sandbox(sandbox).await.map_err(|error| error.message)?;
        let (database, of) = (self.database.clone(), of.to_owned());
        let artifacts = self.artifacts();
        blocking(move || {
            let workspace = need(&record, "workspaceId")?;
            let adopted = Documents::new(database.clone(), ADOPTED).map_err(shown)?;
            let pads = adopted.collection(CHAT_PADS);
            let stored = database.transaction_with(|| {
                if let Some(known) = adopted.get(&workspace, &of).map_err(shown)? {
                    return serde_json::from_str(&known).map_err(shown);
                }
                let parcel = read_parcel(&folder)?;
                let rename = rename(&parcel, &record)?;
                // Again after a failure further down, it finds none left to move.
                let placed = artifacts.unpack_records(&utf8(&folder.join(ARTIFACTS)), &workspace);
                placed.map_err(|error| error.message)?;
                let (mut ids, mut halted) = (Vec::new(), Vec::new());
                for (index, chat) in parcel.chats.into_iter().enumerate() {
                    chat_move::read(&database, &chat.id, &rename, rows(&folder, index)?)
                        .map_err(shown)?;
                    if let Some(pad) = &chat.pad {
                        pads.put(&workspace, &chat.id, pad, now_millis()).map_err(shown)?;
                    }
                    // Of a time before, when it was here: its messages run anew.
                    remove_finished_tasks_of(&database, &chat.id).map_err(shown)?;
                    halted.extend(chat.halted);
                    ids.push(chat.id);
                }
                Halts::new(database.clone())?.arrived(&workspace, &of, halted)?;
                let known = serde_json::to_string(&ids).map_err(shown)?;
                adopted.put(&workspace, &of, &known, now_millis()).map_err(shown)?;
                Ok(ids)
            });
            stored.map_err(shown)?
        })
        .await
    }

    /// Drops what the move left here to work with.
    pub async fn forget(&self, sandbox: &str, of: &str) -> Done<()> {
        self.engine.forget_move(sandbox, of).await.map_err(|error| error.message)?;
        remove(&self.folder(of)?)
    }

    fn artifacts(&self) -> CanvasStore {
        CanvasStore::new(self.engine.data_dir())
    }

    fn folder(&self, of: &str) -> Done<PathBuf> {
        let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-';
        match !of.is_empty() && of.bytes().all(plain) {
            true => Ok(self.work.join(of)),
            false => Err("Invalid move id".into()),
        }
    }
}

impl Homes {
    fn of(&self, provider: &str) -> Done<Store> {
        match provider {
            "claude" => Ok(Store::Claude(self.claude.clone())),
            "codex" => Ok(Store::Codex(self.codex.clone())),
            "copilot" => Ok(Store::Copilot(self.copilot.clone())),
            other => Err(format!("Chats with {other} can't be moved")),
        }
    }
}

fn pack_chats(
    database: &Database,
    homes: &Homes,
    (workspace, of): (&str, &str),
    folder: &Path,
) -> Done<Vec<Chat>> {
    fs::create_dir_all(folder.join(CHATS)).map_err(shown)?;
    let pads = Documents::new(database.clone(), CHAT_PADS).map_err(shown)?;
    let halts = Halts::new(database.clone())?;
    let ids = chat_move::chats_of(database, workspace).map_err(shown)?;
    let mut chats = Vec::new();
    for (index, id) in ids.into_iter().enumerate() {
        let head = get_process_head_json(database, &id, false).map_err(shown)?;
        let head = head.as_deref().and_then(Js::parse).ok_or("A chat can't be read")?;
        let session = active_session(&Js::obj(vec![
            ("stored", head.prop("activeProviderSession")),
            ("provider", head.prop("metadata").prop("provider")),
            ("sessionId", head.prop("sdkSessionId")),
        ]));
        let session = match text(&session, "sessionId") {
            Some(id) => {
                let provider = need(&session, "provider")?;
                let cwd = text(&head, "workingDirectory").ok_or("A chat has no folder")?;
                let to = folder.join(SESSIONS).join(index.to_string());
                homes.of(&provider)?.pack(&id, &cwd, &to)?;
                Some(Session { provider, id, cwd })
            }
            None => None,
        };
        let out = File::create(folder.join(CHATS).join(index.to_string())).map_err(shown)?;
        chat_move::write(database, &id, &mut BufWriter::new(out)).map_err(shown)?;
        let pad = pads.get(workspace, &id).map_err(shown)?;
        let halted = halts.pack(workspace, of, &id)?;
        chats.push(Chat { id, session, pad, halted });
    }
    Ok(chats)
}

fn rows(folder: &Path, index: usize) -> Done<BufReader<File>> {
    File::open(folder.join(CHATS).join(index.to_string())).map(BufReader::new).map_err(shown)
}

fn read_parcel(folder: &Path) -> Done<Parcel> {
    let list = fs::read(folder.join(LIST)).map_err(|error| format!("No parcel: {error}"))?;
    serde_json::from_slice(&list).map_err(|error| format!("The parcel can't be read: {error}"))
}

fn rename(parcel: &Parcel, record: &Js) -> Done<Rename> {
    Ok(Rename {
        workspace: (parcel.workspace.clone(), need(record, "workspaceId")?),
        root: (parcel.root.clone(), need(record, "rootPath")?),
    })
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Done<T> + Send + 'static) -> Done<T> {
    tokio::task::spawn_blocking(work).await.map_err(shown)?
}

fn remove(folder: &Path) -> Done<()> {
    match fs::remove_dir_all(folder) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(shown(error)),
        _ => Ok(()),
    }
}

/// What comes before a file's bytes in the archive, on a line of its own.
#[derive(Serialize, Deserialize)]
struct Entry {
    /// With `/`.
    path: String,
    size: u64,
}

/// Writes the files in `folder` to `file`, links as an error: nothing packs one
/// but as text.
fn write_archive(folder: &Path, file: &Path) -> io::Result<()> {
    let mut out = BufWriter::new(File::create(file)?);
    let mut folders = vec![(folder.to_owned(), String::new())];
    while let Some((folder, inside)) = folders.pop() {
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            let name = entry.file_name().into_string();
            let name = name.map_err(|_| io::Error::other("A file's name is not Unicode"))?;
            let path = format!("{inside}{name}");
            let kind = entry.file_type()?;
            if kind.is_dir() {
                folders.push((entry.path(), format!("{path}/")));
                continue;
            }
            if !kind.is_file() {
                return Err(io::Error::other(format!("{path} is not a file")));
            }
            let mut from = File::open(entry.path())?;
            let size = from.metadata()?.len();
            serde_json::to_writer(&mut out, &Entry { path, size })?;
            out.write_all(b"\n")?;
            if io::copy(&mut (&mut from).take(size), &mut out)? != size {
                return Err(io::Error::other("A file changed while it was packed"));
            }
        }
    }
    // The end, so that a file cut short is noticed.
    out.write_all(b"\n")?;
    out.into_inner()?.sync_all()
}

/// Reads what [`write_archive`] wrote. It came from another server: no path in
/// it may lead out of `folder`.
fn read_archive(file: &Path, folder: &Path) -> io::Result<()> {
    let bad = |what: &str| io::Error::other(format!("The parcel is damaged: {what}"));
    let mut from = BufReader::new(File::open(file)?);
    loop {
        let mut line = String::new();
        from.read_line(&mut line)?;
        if line == "\n" {
            return Ok(());
        }
        if !line.ends_with('\n') {
            return Err(bad("it ends too early"));
        }
        let Entry { path, size } = serde_json::from_str(&line)?;
        let inside = Path::new(&path).components().all(|part| matches!(part, Component::Normal(_)));
        if path.is_empty() || !inside {
            return Err(bad("a path leads out of it"));
        }
        let to = folder.join(&path);
        fs::create_dir_all(to.parent().unwrap_or(folder))?;
        let mut out = File::options().write(true).create_new(true).open(&to)?;
        if io::copy(&mut (&mut from).take(size), &mut out)? != size {
            return Err(bad("it ends too early"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canvas::js;
    use crate::sandboxes::engine::moving::tests::{git, remote, Computer, TestHost};
    use crate::sqlite::{Parameters, Value};

    use crate::store::{cron, schema, tool_inventory};

    const SESSION: &str = "0190aaaa-1111";

    async fn side(dir: &Path, name: &str, sandbox: &'static str, branch: &str) -> Side<TestHost> {
        let Computer { engine, dir: home, .. } = Computer::new(dir, name, sandbox, branch).await;
        let database = Database::open(":memory:", false).unwrap();
        schema::initialize(&database).unwrap();
        cron::ensure_crons_table(&database).unwrap();
        cron::ensure_wakeups_table(&database).unwrap();
        tool_inventory::ensure_tool_inventory_table(&database).unwrap();
        let of = |folder: &str| home.join(folder);
        let homes = Homes { claude: of("claude"), codex: of("codex"), copilot: of("copilot") };
        Side { engine, database, homes, work: home.join("moves") }
    }

    /// A chat in the sandbox `sb1` of the computer `from`.
    fn add_chat(side: &Side<TestHost>, dir: &Path, id: &str, session: Option<&str>) {
        let app = utf8(&dir.join("from").join("sb1").join("app"));
        let sql = "INSERT INTO processes (id, workspace_id, status, start_time, metadata, \
                   sdk_session_id, working_directory) \
                   VALUES (?, 'sandbox-sb1', 'completed', 't', '{\"provider\":\"copilot\"}', ?, ?)";
        let session = session.map_or(Value::Null, |id| Value::Text(id.into()));
        let values = vec![Value::Text(id.into()), session, Value::Text(app)];
        side.database.prepare(sql).run(&Parameters::Positional(values)).unwrap();
    }

    fn column(side: &Side<TestHost>, sql: &str) -> Vec<Value> {
        let rows = side.database.prepare(sql).all(&Parameters::Positional(vec![])).unwrap();
        rows.into_iter().map(|row| row.into_values().next().unwrap()).collect()
    }

    async fn send(from: &Side<TestHost>, to: &Side<TestHost>, file: &Path) -> Done<()> {
        let repos = from.record("sb1", "m1").await?;
        let known = to.engine.known_commits("sb2", &repos).await.map_err(|error| error.message)?;
        from.pack("sb1", "m1", repos, &known, &[], file).await?;
        to.unpack("sb2", "m1", file).await
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_thread_arrives_with_its_chats_and_is_stored_once() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        remote(dir);
        let from = side(dir, "from", "sb1", "coc/task").await;
        let to = side(dir, "to", "sb2", "coc/made").await;
        add_chat(&from, dir, "c1", Some(SESSION));
        add_chat(&from, dir, "c2", None);
        let session = from.homes.copilot.join(SESSION);
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("events.jsonl"), "said").unwrap();
        let pads = Documents::new(from.database.clone(), CHAT_PADS).unwrap();
        pads.put("sandbox-sb1", "c1", "{\"note\":\"n\"}", 1).unwrap();
        fs::write(dir.join("from/sb1/app/a.txt"), "changed").unwrap();

        let create = |side: &Side<TestHost>, id: &str, workspace: &str, chat: &str| {
            let input = format!(
                r#"{{"id":"{id}","title":"T","type":"markdown","content":"by {chat}",
                    "workspaceId":"{workspace}","processId":"{chat}"}}"#
            );
            side.artifacts().create_canvas(&js::parse(&input).unwrap(), "now").unwrap();
        };
        create(&from, "plan", "sandbox-sb1", "c1");
        // The thread was here before, and another chat has one with its name.
        create(&to, "plan", "sandbox-before", "c1");
        create(&to, "plan", "sandbox-other", "c9");
        let file = dir.join("parcel");
        for _ in 0..2 {
            send(&from, &to, &file).await.unwrap();
        }
        assert_eq!(fs::read_to_string(dir.join("to/sb2/app/a.txt")).unwrap(), "changed");
        let there = to.homes.copilot.join(SESSION).join("events.jsonl");
        assert_eq!(fs::read_to_string(there).unwrap(), "said");
        // Before the switch nothing shows, and no timer can fire.
        assert!(column(&to, "SELECT id FROM processes").is_empty());

        assert_eq!(to.artifacts().find_workspace_ids("plan").unwrap().len(), 2);

        assert_eq!(to.adopt("sb2", "m1").await.unwrap(), ["c1", "c2"]);
        let mut places = to.artifacts().find_workspace_ids("plan").unwrap();
        places.sort();
        assert_eq!(places, ["sandbox-other", "sandbox-sb2"]);
        let artifact = to.artifacts().get_canvas("sandbox-sb2", "plan").unwrap().unwrap();
        assert_eq!(js::str_of(js::get(&artifact, "content")), Some("by c1"));
        assert_eq!(js::str_of(js::get(&artifact, "workspaceId")), Some("sandbox-sb2"));
        assert_eq!(from.artifacts().find_workspace_ids("plan").unwrap(), ["sandbox-sb1"]);
        to.database.exec("UPDATE processes SET status = 'running' WHERE id = 'c1'").unwrap();
        // Asked again after the chats went on, it changes nothing.
        assert_eq!(to.adopt("sb2", "m1").await.unwrap(), ["c1", "c2"]);
        let status = "SELECT status FROM processes WHERE id = 'c1'";
        assert_eq!(column(&to, status), [Value::Text("running".into())]);
        let folders = column(&to, "SELECT DISTINCT working_directory FROM processes");
        assert_eq!(folders, [Value::Text(utf8(&dir.join("to").join("sb2").join("app")))]);
        let pads = Documents::new(to.database.clone(), CHAT_PADS).unwrap();
        assert_eq!(pads.get("sandbox-sb2", "c1").unwrap().unwrap(), "{\"note\":\"n\"}");

        to.forget("sb2", "m1").await.unwrap();
        from.forget("sb1", "m1").await.unwrap();
        assert!(!to.work.join("m1").exists());
        assert_eq!(to.adopt("sb2", "m1").await.unwrap(), ["c1", "c2"]);
        assert_eq!(git(&dir.join("from/sb1/app"), &["status", "--porcelain"]), "M a.txt");
        assert_eq!(column(&from, "SELECT id FROM processes").len(), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_that_could_not_go_on_stops_the_move_on_the_source() {
        let dir = tempfile::tempdir().unwrap();
        remote(dir.path());
        let from = side(dir.path(), "from", "sb1", "coc/task").await;
        let to = side(dir.path(), "to", "sb2", "coc/made").await;
        add_chat(&from, dir.path(), "c1", Some("gone"));
        let error = send(&from, &to, &dir.path().join("parcel")).await.unwrap_err();
        assert_eq!(error, "The AI session of a Copilot chat is missing");
        assert!(to.adopt("sb2", "m1").await.unwrap_err().starts_with("No parcel"));
        assert!(from.folder("../m").is_err());
    }

    #[test]
    fn a_damaged_or_hostile_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (folder, file) = (dir.path().join("a"), dir.path().join("file"));
        fs::create_dir_all(folder.join("deep")).unwrap();
        fs::write(folder.join("deep").join("b"), "bytes\n\n{}").unwrap();
        write_archive(&folder, &file).unwrap();
        let to = |name: &str| dir.path().join(name);
        read_archive(&file, &to("whole")).unwrap();
        let read = fs::read_to_string(to("whole").join("deep").join("b")).unwrap();
        assert_eq!(read, "bytes\n\n{}");

        let whole = fs::read(&file).unwrap();
        for cut in 0..whole.len() {
            fs::write(&file, &whole[..cut]).unwrap();
            assert!(read_archive(&file, &to(&format!("cut{cut}"))).is_err(), "{cut}");
        }
        for path in ["../out", "/out", "a/../../out", ""] {
            let entry = serde_json::to_string(&Entry { path: path.into(), size: 0 }).unwrap();
            fs::write(&file, format!("{entry}\n\n")).unwrap();
            assert!(read_archive(&file, &to("hostile")).is_err(), "{path}");
        }
        assert!(!to("out").exists());
    }
}
