//! A project's artifacts folder: where the store reads and writes, and moves
//! that fail, stop or are cut off at every step.

use std::collections::BTreeMap;
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use coc_native_core::canvas::fsx::Failure;
use coc_native_core::canvas::location::{
    delete_all, follow_project, move_to, recover, status, Moved, Step, FOLDER_MISSING, MOVE_REFUSED,
};
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::transcripts::json::Json;

const PROJECT: &str = "group-demo";
const SANDBOX: &str = "sandbox-1";
const NOW: &str = "2026-12-24T00:00:00.000Z";

struct World {
    _temp: tempfile::TempDir,
    data: String,
    root: PathBuf,
    store: CanvasStore,
}

fn json(text: String) -> Json {
    js::parse(&text).unwrap()
}

impl World {
    /// A project with two artifacts, one with an old version and a comment,
    /// a sandbox with one, and a Kusto canvas.
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let data = root.join("data").to_string_lossy().into_owned();
        let world = World { store: CanvasStore::new(&data), _temp: temp, data, root };
        world.create(PROJECT, "plan", "markdown");
        world.create(PROJECT, "notes", "markdown");
        world.create(PROJECT, "query", "kusto");
        world.create(SANDBOX, "report", "markdown");
        world.save(PROJECT, "plan", "second").unwrap();
        let comments = r#"[{"id":"0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a","selectedText":"s","comment":"c","status":"open","createdAt":"x","updatedAt":"x"}]"#;
        let commented = world
            .store
            .update_comments::<Failure>(PROJECT, "plan", |_| Ok(Some(json(comments.into()))));
        assert!(commented.unwrap());
        follow_project(&world.data, SANDBOX, PROJECT).unwrap();
        world
    }

    fn create(&self, ws: &str, id: &str, kind: &str) {
        let input = format!(
            r#"{{"id":"{id}","workspaceId":"{ws}","title":"{id}","type":"{kind}","content":"first"}}"#
        );
        self.store.create_canvas(&json(input), NOW).unwrap();
    }

    fn save(&self, ws: &str, id: &str, content: &str) -> Result<(), Failure> {
        let input = json(format!(r#"{{"content":"{content}","editor":"ai"}}"#));
        self.store.update_canvas(ws, id, &input, NOW).map(|_| ())
    }

    fn folder(&self, name: &str) -> String {
        let path = self.root.join(name);
        fs::create_dir_all(&path).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn go(&self, folder: Option<&str>) -> Result<Moved, Failure> {
        move_to(&self.data, PROJECT, folder, false, &|_| Ok(()))
    }

    fn content(&self, ws: &str, id: &str) -> String {
        let record = self.store.get_canvas(ws, id).unwrap().expect(id);
        js::str_of(js::get(&record, "content")).unwrap().to_owned()
    }

    /// Everything a user can see is as `new` left it.
    fn check_intact(&self) {
        assert_eq!(self.content(PROJECT, "plan"), "second");
        assert_eq!(self.content(PROJECT, "notes"), "first");
        assert_eq!(self.content(PROJECT, "query"), "first");
        assert_eq!(self.content(SANDBOX, "report"), "first");
        assert_eq!(self.store.list_versions(PROJECT, "plan").unwrap().len(), 2);
        assert!(self.store.get_version(PROJECT, "plan", 1.0).unwrap().is_some());
        assert_eq!(self.store.read_comments(PROJECT, "plan").unwrap().unwrap().len(), 1);
        assert_eq!(self.store.list_artifacts(PROJECT, None).unwrap().len(), 2);
        assert_eq!(self.store.find_workspace_ids("plan").unwrap(), [PROJECT]);
        assert!(self.store.take_reports().is_empty());
    }

    fn default_records(&self, ws: &str) -> PathBuf {
        Path::new(&self.data).join("repos").join(ws).join("artifacts")
    }

    fn chosen(&self) -> Option<String> {
        status(&self.data, PROJECT).unwrap().folder
    }
}

/// Every file under a folder.
fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    let Ok(entries) = fs::read_dir(dir) else { return out };
    for entry in entries {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(files(&path));
        } else {
            out.insert(path.clone(), fs::read(&path).unwrap());
        }
    }
    out
}

fn code(failure: &Failure) -> &str {
    failure.code.as_deref().unwrap_or_default()
}

#[test]
fn moves_there_on_and_back() {
    let w = World::new();
    let before = status(&w.data, PROJECT).unwrap();
    assert_eq!((before.folder, before.artifacts), (None, 3));
    let (first, second) = (w.folder("first"), w.folder("second"));
    fs::write(Path::new(&first).join("mine.txt"), "mine").unwrap();

    let moved = w.go(Some(&first)).unwrap();
    assert!(moved.files > 6 && moved.not_deleted.is_none(), "{moved:?}");
    w.check_intact();
    assert_eq!(w.chosen().as_deref(), Some(&*first));
    assert_eq!(status(&w.data, PROJECT).unwrap().bytes, before.bytes);
    assert!(Path::new(&first).join(PROJECT).join("plan/artifact.md").is_file());
    assert!(Path::new(&first).join(SANDBOX).join("report/artifact.md").is_file());
    assert!(!w.default_records(PROJECT).exists() && !w.default_records(SANDBOX).exists());

    // New work goes there, and a delete stays in there.
    w.create(PROJECT, "later", "markdown");
    assert!(Path::new(&first).join(PROJECT).join("later/canvas.json").is_file());
    w.store.delete_canvas(PROJECT, "later").unwrap();
    assert!(!Path::new(&first).join(PROJECT).join("later").exists());

    w.go(Some(&second)).unwrap();
    w.check_intact();
    assert_eq!(files(Path::new(&first)).len(), 1, "only the user's own file is left");
    assert_eq!(w.go(Some(&format!("{second}/"))).unwrap().files, 0, "already there");

    w.go(None).unwrap();
    w.check_intact();
    assert_eq!(w.chosen(), None);
    assert!(files(Path::new(&second)).is_empty());
}

#[test]
fn a_sandbox_made_later_saves_in_the_folder_and_cleans_up_there() {
    let w = World::new();
    let folder = w.folder("there");
    w.go(Some(&folder)).unwrap();
    // It saved something before it was linked.
    w.create("sandbox-2", "early", "markdown");
    follow_project(&w.data, "sandbox-2", PROJECT).unwrap();
    w.create("sandbox-2", "late", "markdown");
    let there = Path::new(&folder).join("sandbox-2");
    assert!(there.join("early/canvas.json").is_file() && there.join("late/canvas.json").is_file());
    assert_eq!(w.store.list_artifacts("sandbox-2", None).unwrap().len(), 2);
    delete_all(&w.data, "sandbox-2").unwrap();
    assert!(!there.exists());
    w.check_intact();
}

#[test]
fn projects_can_share_a_folder() {
    let w = World::new();
    let folder = w.folder("shared");
    w.create("group-other", "plan", "markdown");
    w.go(Some(&folder)).unwrap();
    move_to(&w.data, "group-other", Some(&folder), false, &|_| Ok(())).unwrap();
    assert_eq!(w.content("group-other", "plan"), "first");
    assert_eq!(w.content(PROJECT, "plan"), "second");
    w.go(None).unwrap();
    assert_eq!(w.content("group-other", "plan"), "first");
}

#[test]
fn refuses_folders_that_can_not_work() {
    let w = World::new();
    let folder = w.folder("there");
    let inside_data = Path::new(&w.data).join("repos").to_string_lossy().into_owned();
    let new_inside_data = Path::new(&w.data).join("new").to_string_lossy().into_owned();
    let missing = w.root.join("missing").join("new").to_string_lossy().into_owned();
    for bad in ["relative/folder", "", &inside_data, &new_inside_data, &missing] {
        assert_eq!(code(&w.go(Some(bad)).unwrap_err()), MOVE_REFUSED, "{bad}");
    }
    assert!(!Path::new(&new_inside_data).exists());
    let taken = Path::new(&folder).join(SANDBOX);
    fs::create_dir_all(&taken).unwrap();
    fs::write(taken.join("mine.txt"), "mine").unwrap();
    let error = w.go(Some(&folder)).unwrap_err();
    assert!(error.message.contains("already has files in it"), "{error:?}");
    assert_eq!(files(Path::new(&folder)).len(), 1);
    w.check_intact();

    fs::remove_file(taken.join("mine.txt")).unwrap();
    w.go(Some(&folder)).unwrap();
    let nested = Path::new(&folder).join(PROJECT).join("plan").to_string_lossy().into_owned();
    assert_eq!(code(&w.go(Some(&nested)).unwrap_err()), MOVE_REFUSED);
    let error = move_to(&w.data, "ws-1", Some(&folder), false, &|_| Ok(())).unwrap_err();
    assert_eq!(code(&error), MOVE_REFUSED);
    // A new folder is made, in one that exists.
    let new = w.root.join("new").to_string_lossy().into_owned();
    w.go(Some(&new)).unwrap();
    w.check_intact();
}

/// Fails, or dies, at each step in turn; the artifacts are whole every time
/// and nothing is left over once the next move or look has cleaned up.
#[test]
fn a_move_stopped_anywhere_loses_nothing() {
    let w = World::new();
    let steps = {
        let count = AtomicUsize::new(0);
        let probe = World::new();
        let folder = probe.folder("probe");
        let step = |_| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        };
        move_to(&probe.data, PROJECT, Some(&folder), false, &step).unwrap();
        count.into_inner()
    };
    assert!(steps > 15, "{steps}");
    for dies in [false, true] {
        for stop_at in 1..=steps {
            for back in [false, true] {
                let folder = w.folder("there");
                if back {
                    w.go(Some(&folder)).unwrap();
                }
                let target = (!back).then_some(&*folder);
                let (seen, switched) = (AtomicUsize::new(0), AtomicBool::new(false));
                let step = |step| {
                    switched.fetch_or(step == Step::Switched, Ordering::SeqCst);
                    if seen.fetch_add(1, Ordering::SeqCst) + 1 < stop_at {
                        return Ok(());
                    }
                    if dies {
                        std::panic::resume_unwind(Box::new("killed"));
                    }
                    Err(Failure::error("No space left on device"))
                };
                let label = format!("dies {dies}, step {stop_at}, back {back}");
                let run = || move_to(&w.data, PROJECT, target, false, &step);
                let done = catch_unwind(AssertUnwindSafe(run));
                let switched = switched.load(Ordering::SeqCst);
                if let Ok(done) = done {
                    assert_eq!(done.is_ok(), switched, "{label}: {done:?}");
                }
                w.check_intact();
                recover(&w.data, PROJECT).unwrap();
                w.check_intact();
                assert_eq!(w.chosen().is_some(), back != switched, "{label}");
                let (in_folder, in_data) =
                    (files(Path::new(&folder)).len(), files(&w.default_records(PROJECT)).len());
                assert!((in_folder == 0) != (in_data == 0), "{label}: {in_folder} {in_data}");
                w.go(None).unwrap();
            }
        }
    }
}

#[test]
fn chats_keep_saving_during_a_move() {
    let w = World::new();
    let folders = [w.folder("a"), w.folder("b")];
    let (stop, saves) = (AtomicBool::new(false), AtomicUsize::new(0));
    std::thread::scope(|scope| {
        for thread in 0..3 {
            let (stop, saves, w) = (&stop, &saves, &w);
            scope.spawn(move || {
                // A store of its own, like another process has.
                let store = CanvasStore::new(&w.data);
                let ws = if thread == 0 { SANDBOX } else { PROJECT };
                let mut made: Vec<String> = Vec::new();
                let mut count = 0;
                while !stop.load(Ordering::SeqCst) || count < 20 {
                    let id = format!("t{thread}-{count}");
                    count += 1;
                    let input = format!(
                        r#"{{"id":"{id}","workspaceId":"{ws}","title":"t","type":"markdown","content":"{id}"}}"#
                    );
                    store.create_canvas(&json(input), NOW).unwrap();
                    let update = json(format!(r#"{{"content":"{id}!","editor":"ai"}}"#));
                    store.update_canvas(ws, &id, &update, NOW).unwrap();
                    if count % 5 == 4 {
                        store.delete_canvas(ws, &made.pop().unwrap()).unwrap();
                    }
                    made.push(id);
                    for id in made.iter().rev().take(5) {
                        let record = store.get_canvas(ws, id).unwrap().expect(id);
                        let content = js::str_of(js::get(&record, "content")).unwrap();
                        assert_eq!(content, format!("{id}!"));
                    }
                    saves.fetch_add(1, Ordering::SeqCst);
                }
                assert!(store.take_reports().is_empty());
            });
        }
        for target in [Some(&*folders[0]), Some(&*folders[1]), None] {
            let moved = w.go(target).unwrap();
            assert_eq!(moved.not_deleted, None);
        }
        stop.store(true, Ordering::SeqCst);
    });
    assert!(saves.into_inner() >= 60);
    assert_eq!(w.content(PROJECT, "plan"), "second");
    assert!(folders.iter().all(|folder| files(Path::new(folder)).is_empty()));
}

#[test]
fn a_missing_folder_is_an_error_and_never_replaced() {
    let w = World::new();
    let (folder, away) = (w.folder("drive"), w.root.join("away"));
    w.go(Some(&folder)).unwrap();
    // Unplugged, then plugged with an empty disk at the same path.
    for empty_disk in [false, true] {
        fs::rename(&folder, &away).unwrap();
        if empty_disk {
            fs::create_dir(&folder).unwrap();
        }
        let missing = |error: Failure| assert_eq!(code(&error), FOLDER_MISSING, "{error:?}");
        missing(w.store.get_canvas(PROJECT, "plan").unwrap_err());
        missing(w.store.get_canvas(SANDBOX, "report").unwrap_err());
        missing(w.store.list_artifacts(PROJECT, None).unwrap_err());
        missing(w.store.read_comments(PROJECT, "plan").unwrap_err());
        missing(w.store.find_workspace_ids("plan").unwrap_err());
        missing(w.save(PROJECT, "plan", "third").unwrap_err());
        missing(w.go(None).unwrap_err());
        let input = json(format!(
            r#"{{"id":"new","workspaceId":"{PROJECT}","title":"t","type":"markdown","content":""}}"#
        ));
        missing(w.store.create_canvas(&input, NOW).unwrap_err());
        assert!(status(&w.data, PROJECT).unwrap().missing.unwrap().contains(&folder));
        assert_eq!(w.content(PROJECT, "query"), "first", "Kusto canvases never left");
        assert!(files(Path::new(&folder)).is_empty() && !w.default_records(PROJECT).exists());
        let _ = fs::remove_dir(&folder);
        fs::rename(&away, &folder).unwrap();
        w.check_intact();
    }
    // The user gives it up: the project starts empty, the old files stay.
    fs::rename(&folder, &away).unwrap();
    let next = w.folder("next");
    move_to(&w.data, PROJECT, Some(&next), true, &|_| Ok(())).unwrap();
    assert!(w.store.list_artifacts(PROJECT, None).unwrap().is_empty());
    w.create(PROJECT, "fresh", "markdown");
    assert!(away.join(PROJECT).join("plan/canvas.json").is_file());
}

#[test]
fn a_damaged_setting_is_an_error() {
    let w = World::new();
    fs::write(Path::new(&w.data).join("repos").join(PROJECT).join("artifacts-folder.json"), "{")
        .unwrap();
    assert!(w.store.get_canvas(PROJECT, "plan").unwrap_err().message.contains("damaged"));
}

#[test]
fn a_background_move_reports_and_can_be_cancelled() {
    use coc_native_core::canvas::folder_moves::{cancel, settings, start, FolderSettings};
    let w = World::new();
    let folder = w.folder("there");
    let look = || settings(&w.data, PROJECT, &[SANDBOX.into()]).unwrap();
    let ended = || -> FolderSettings {
        for _ in 0..2000 {
            let now = look();
            if !now.current_move.as_ref().is_some_and(|m| m.running) {
                return now;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("the move never ended");
    };
    assert_eq!((look().folder.as_str(), look().artifacts), ("", 3));
    let error = start(&w.data, PROJECT, &[], "nowhere", false).unwrap_err();
    assert_eq!(code(&error), MOVE_REFUSED);
    assert_eq!(look().current_move, None);

    for i in 0..60 {
        w.create(PROJECT, &format!("many-{i}"), "markdown");
    }
    start(&w.data, PROJECT, &[], &folder, false).unwrap();
    cancel(&w.data, PROJECT);
    let now = ended();
    assert_eq!((now.folder.as_str(), now.current_move, now.artifacts), ("", None, 63));
    assert!(files(Path::new(&folder)).is_empty());

    start(&w.data, PROJECT, &[], &folder, false).unwrap();
    let now = ended();
    assert_eq!((now.folder, now.current_move, now.artifacts), (folder, None, 63));
}

#[test]
fn a_moved_thread_takes_its_artifacts_from_one_chosen_folder_to_another() {
    let (from, to) = (World::new(), World::new());
    from.go(Some(&from.folder("chosen"))).unwrap();
    from.create(SANDBOX, "query", "kusto");
    from.save(SANDBOX, "report", "second").unwrap();
    let there = to.folder("chosen");
    to.go(Some(&there)).unwrap();
    to.store.delete_canvas(SANDBOX, "report").unwrap();

    let packed = from.folder("packed");
    from.store.pack_records(SANDBOX, &packed).unwrap();
    let away = to.root.join("away");
    fs::rename(&there, &away).unwrap();
    assert_eq!(code(&to.store.check_place(SANDBOX).unwrap_err()), FOLDER_MISSING);
    let refused = to.store.unpack_records(&packed, SANDBOX).unwrap_err();
    assert_eq!(code(&refused), FOLDER_MISSING);
    fs::rename(&away, &there).unwrap();

    // The second time there is nothing left to move.
    for _ in 0..2 {
        to.store.unpack_records(&packed, SANDBOX).unwrap();
        assert_eq!(to.content(SANDBOX, "report"), "second");
        assert_eq!(to.content(SANDBOX, "query"), "first");
    }
    assert_eq!(to.store.list_versions(SANDBOX, "report").unwrap().len(), 2);
    assert!(Path::new(&there).join(SANDBOX).join("report/artifact.md").is_file());
    assert_eq!(from.content(SANDBOX, "report"), "second");
    assert_eq!(to.content(PROJECT, "plan"), "second");
}
