//! Publishing, replacing, recovering and deleting generated canvas packages,
//! and what a user may change on a record.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use coc_native_core::canvas::edits::{add_comment, save, CommentError, SaveOutcome};
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::canvas_extensions::generated::{
    list_generated_packages, stage_generated_package, write_generated_publication, SourceContext,
};
use coc_native_core::canvas_extensions::instances::{
    delete_generated_records, list_instances, resolve_instance, Record,
};
use coc_native_core::canvas_extensions::publication::{
    begin_deletion, confirm_package, finish_deletion, reconcile, Publication,
    REVISION_CONFLICT_CODE,
};
use coc_native_core::canvas_extensions::{Failure, Owner};
use coc_native_core::transcripts::json::Json;

const NOW: &str = "2026-12-22T00:00:00.000Z";

fn json(text: &str) -> Json {
    js::parse(text).expect("json")
}

fn quote(text: &str) -> String {
    Json::Str(text.to_owned()).stringify()
}

fn st<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_default()
}

fn revision(value: &Json) -> f64 {
    js::to_number(value.get("revision"))
}

struct World {
    _temp: tempfile::TempDir,
    root: String,
    store: Arc<CanvasStore>,
    owner: Owner,
}

impl World {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let real = fs::canonicalize(temp.path()).unwrap().to_string_lossy().into_owned();
        let root = real.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(real);
        fs::write(PathBuf::from(&root).join("source.mjs"), "export {};").unwrap();
        let data = PathBuf::from(&root).join("data").to_string_lossy().into_owned();
        World {
            _temp: temp,
            root,
            store: Arc::new(CanvasStore::new(&data)),
            owner: Owner { workspace_id: "ws1".into(), process_id: "p1".into() },
        }
    }

    fn context(&self) -> SourceContext {
        SourceContext { cwd: self.root.clone(), roots: vec![self.root.clone()] }
    }

    fn source(&self) -> String {
        PathBuf::from(&self.root).join("source.mjs").to_string_lossy().into_owned()
    }

    /// `extension_canvas` arguments: the source plus `extra` JSON members.
    fn begin(&self, extra: &str) -> Result<Publication, Failure> {
        let args = json(&format!(r#"{{"sourcePath":{},{extra}}}"#, quote(&self.source())));
        Publication::begin(self.store.clone(), self.owner.clone(), &self.context(), &args)
    }

    fn refused(&self, extra: &str) -> Failure {
        self.begin(extra).err().expect("refused")
    }

    fn publish(&self) -> Json {
        let publication =
            self.begin(r#""declaredCanvasId":"counter","input":{"count":4}"#).unwrap();
        let mut done = publication.commit(&["Counter".into()]).unwrap();
        assert_eq!(done.cleanup_error, None);
        done.canvases.remove(0)
    }

    fn save_instance(&self, instance: &str) -> Json {
        let input = format!(
            r#"{{"workspaceId":"ws1","processId":"p1","title":"T","type":"copilot-extension","content":{}}}"#,
            quote(instance)
        );
        self.store.create_canvas(&json(&input), NOW).unwrap()
    }

    /// The canvas as saved now.
    fn record(&self, canvas: &Json) -> Record {
        self.instances().into_iter().find(|r| r.id() == st(canvas, "id")).expect("saved")
    }

    fn instances(&self) -> Vec<Record> {
        list_instances(&self.store, &self.owner).unwrap()
    }

    fn packages(&self) -> Vec<Json> {
        list_generated_packages(self.store.data_dir(), &self.owner).unwrap()
    }

    fn package_dir(&self, package: &Json) -> PathBuf {
        PathBuf::from(st(package, "sourcePath")).ancestors().nth(3).unwrap().to_path_buf()
    }

    fn revisions(&self, package: &Json) -> Vec<String> {
        fs::read_dir(self.package_dir(package).join("revisions"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }

    fn journal(&self, package: &Json) -> PathBuf {
        self.package_dir(package).join("pending.json")
    }
}

fn replace_args(canvas: &Json, extra: &str) -> String {
    format!(
        r#""canvasId":{},"expectedRevision":{}{extra}"#,
        quote(st(canvas, "id")),
        revision(canvas)
    )
}

#[test]
fn publishes_a_new_package_with_its_record() {
    let w = World::new();
    let publication = w.begin(r#""declaredCanvasId":"counter","input":{"count":4}"#).unwrap();
    assert!(publication.previous().is_none());
    assert_eq!(publication.required_canvas_ids(), ["counter"]);
    let [opening] = publication.openings() else { panic!("one opening") };
    assert_eq!((opening.canvas_id.as_str(), &opening.title), ("counter", &None));
    assert_eq!(opening.input, Some(json(r#"{"count":4}"#)));
    assert!(w.journal(publication.candidate()).exists());
    assert!(w.packages().is_empty(), "not committed yet");

    assert!(publication.commit(&[]).is_err(), "a title for every opening");
    let done = publication.commit(&["Counter".into()]).unwrap();
    let id = format!("generated-{}", st(publication.candidate(), "id"));
    assert_eq!(st(&done.canvases[0], "id"), id);
    let saved = w.record(&done.canvases[0]);
    assert_eq!(st(&saved.canvas, "title"), "Counter");
    assert_eq!(
        saved.instance.stringify(),
        format!(
            r#"{{"extensionKey":{},"canvasId":"counter","instanceId":"{}","input":{{"count":4}},"title":"Counter"}}"#,
            quote(st(publication.candidate().get("extension").unwrap(), "extensionKey")),
            opening.instance_id
        )
    );
    assert_eq!(st(&w.packages()[0], "status"), "committed");
    assert!(!w.journal(publication.candidate()).exists());
}

#[test]
fn refuses_bad_arguments_before_staging() {
    let w = World::new();
    for (args, message) in [
        (r#""declaredCanvasId":"c","uiHtml":"x""#, "Invalid extension_canvas arguments"),
        (r#""canvasId":" ""#, "canvasId must be a non-empty string"),
        (r#""canvasId":null"#, "canvasId must be a non-empty string"),
        (r#""declaredCanvasId":"c","input":[1]"#, "input must be an object"),
        (r#""declaredCanvasId":" ""#, "declaredCanvasId is required on create"),
        (r#""canvasId":"nope""#, "Generated canvas is unavailable in this conversation"),
    ] {
        assert_eq!(w.refused(args).message, message, "{args}");
    }
    let installed = w.save_instance(
        r#"{"extensionKey":"ws1:demo","canvasId":"board","instanceId":"i","title":"T"}"#,
    );
    assert_eq!(
        w.refused(&replace_args(&installed, "")).message,
        "Only generated canvases can be replaced"
    );
    let canvas = w.publish();
    assert_eq!(
        w.refused(&replace_args(&canvas, r#","declaredCanvasId":"other""#)).message,
        "declaredCanvasId cannot replace saved identity"
    );
    let id = quote(st(&canvas, "id"));
    for stale in [format!(r#""canvasId":{id}"#), format!(r#""canvasId":{id},"expectedRevision":9"#)]
    {
        assert_eq!(w.refused(&stale).code.as_deref(), Some(REVISION_CONFLICT_CODE), "{stale}");
    }
    assert_eq!(w.packages().len(), 1);
    assert_eq!(w.revisions(&w.packages()[0]).len(), 1);
}

#[test]
fn replaces_a_package_and_keeps_closed_siblings_closed() {
    let w = World::new();
    let first = w.publish();
    let key = w.record(&first).extension_key().to_owned();
    let instance = |id: &str, canvas: &str, closed: bool| {
        format!(
            r#"{{"extensionKey":{},"canvasId":"{canvas}","instanceId":"{id}","title":"{id}","input":{{"n":1}},"closed":{closed}}}"#,
            quote(&key)
        )
    };
    let open = w.save_instance(&instance("open", "chart", false));
    let closed = w.save_instance(&instance("closed", "counter", true));

    let publication = w.begin(&replace_args(&first, r#","input":{"count":9}"#)).unwrap();
    assert!(publication.previous().is_some());
    let mut required = publication.required_canvas_ids();
    required.sort();
    assert_eq!(required, ["chart", "counter"]);
    let openings = publication.openings();
    assert_eq!(openings.len(), 2, "the closed sibling is not opened");
    assert_eq!(openings[0].input, Some(json(r#"{"count":9}"#)), "the published canvas is first");
    assert_eq!(openings[0].title.as_deref(), Some("Counter"));
    assert_eq!(openings[1].instance_id, "open");
    assert_eq!(openings[1].input, Some(json(r#"{"n":1}"#)));

    let done = publication.commit(&["New".into(), "open".into()]).unwrap();
    assert_eq!(st(&done.canvases[0], "id"), st(&first, "id"));
    let published = w.record(&first);
    assert_eq!(st(&published.canvas, "title"), "New");
    assert_eq!(published.instance.get("input"), Some(&json(r#"{"count":9}"#)));
    let reload = published.instance.get("runtimeReload").unwrap();
    assert_eq!(w.record(&open).instance.get("runtimeReload"), Some(reload));
    assert_eq!(w.record(&open).instance.get("closed"), None);
    let sibling = w.record(&closed);
    assert!(sibling.closed());
    assert_eq!(sibling.instance.get("runtimeReload"), None);
    assert!(revision(&sibling.canvas) > revision(&closed), "stale reads are invalidated");
    let package = &w.packages()[0];
    assert_eq!(w.revisions(package), [st(package, "revision")]);
}

#[test]
fn rolls_back_to_the_committed_package() {
    let w = World::new();
    let canvas = w.publish();
    let before = w.packages().remove(0);
    let staged = |w: &World| {
        let current = w.record(&canvas).canvas;
        let publication = w.begin(&replace_args(&current, "")).unwrap();
        assert_eq!(w.revisions(&before).len(), 2);
        publication
    };
    let restored = |w: &World, status: &str| {
        let package = w.packages().remove(0);
        assert_eq!(st(&package, "revision"), st(&before, "revision"));
        assert_eq!(st(&package, "status"), status);
        assert_eq!(w.revisions(&before), [st(&before, "revision")]);
        assert!(!w.journal(&before).exists());
    };

    // The committed extension still runs: nothing else changes.
    let kept = staged(&w).rollback(false, true, true);
    assert!(kept.canvases.is_empty() && kept.cleanup_error.is_none());
    assert_eq!(revision(&w.record(&canvas).canvas), revision(&canvas));
    restored(&w, "committed");

    // A record changed meanwhile, so the commit fails after the extension stopped.
    let publication = staged(&w);
    let title = json(r#"{"title":"Renamed","editor":"ai"}"#);
    w.store.update_canvas("ws1", st(&canvas, "id"), &title, NOW).unwrap();
    let failed = publication.commit(&["New".into()]).unwrap_err();
    assert_eq!(failed.message, "Canvas persistence failed: revision-conflict");
    let undone = publication.rollback(true, true, true);
    assert_eq!(undone.canvases.len(), 1);
    let instance = w.record(&canvas).instance;
    assert_eq!(
        st(instance.get("runtimeReload").unwrap(), "error"),
        "Replacement failed. Reload to retry committed source."
    );
    restored(&w, "failed");

    // An explicit reload that works clears the failure.
    confirm_package(&w.store, &w.owner, w.record(&canvas).extension_key()).unwrap();
    restored(&w, "committed");
    confirm_package(&w.store, &w.owner, "ws1:installed").unwrap();
}

#[test]
fn rolls_back_a_new_package_completely() {
    let w = World::new();
    let publication = w.begin(r#""declaredCanvasId":"counter""#).unwrap();
    let dir = w.package_dir(publication.candidate());
    // As if the record was saved and the publication then was not.
    let id = format!("generated-{}", st(publication.candidate(), "id"));
    let key = st(publication.candidate().get("extension").unwrap(), "extensionKey").to_owned();
    let content = format!(
        r#"{{"extensionKey":{},"canvasId":"counter","instanceId":"i","title":"T"}}"#,
        quote(&key)
    );
    let input = format!(
        r#"{{"id":"{id}","workspaceId":"ws1","processId":"p1","title":"T","type":"copilot-extension","content":{}}}"#,
        quote(&content)
    );
    w.store.create_canvas(&json(&input), NOW).unwrap();
    assert_eq!(publication.rollback(false, true, true).cleanup_error, None);
    assert!(w.instances().is_empty());
    assert!(!dir.exists());
}

#[test]
fn recovers_interrupted_publications() {
    let w = World::new();
    // A new package that never committed.
    let lost = w.begin(r#""declaredCanvasId":"counter""#).unwrap();
    let lost_dir = w.package_dir(lost.candidate());
    drop(lost);
    let canvas = w.publish();
    assert!(!lost_dir.exists(), "publishing recovers first");

    // A replacement that never committed.
    let before = w.packages().remove(0);
    drop(w.begin(&replace_args(&canvas, "")).unwrap());
    reconcile(&w.store, &w.owner).unwrap();
    let package = w.packages().remove(0);
    assert_eq!(st(&package, "revision"), st(&before, "revision"));
    assert_eq!(st(&package, "status"), "failed");
    assert_eq!(w.revisions(&package).len(), 1);
    let instance = w.record(&canvas).instance;
    assert_eq!(
        st(instance.get("runtimeReload").unwrap(), "error"),
        "Publication interrupted. Reload to retry committed source."
    );

    // A journal naming someone else's records is refused, and stays.
    let journal = w.journal(&package);
    fs::write(&journal, format!(r#"{{"candidate":{},"records":[{{}}]}}"#, package.stringify()))
        .unwrap();
    let error = reconcile(&w.store, &w.owner).unwrap_err();
    assert_eq!(error.message, "Invalid publication journal");
    assert!(journal.exists());
    fs::write(&journal, "{").unwrap();
    assert_eq!(reconcile(&w.store, &w.owner).unwrap_err().class, "SyntaxError");
}

#[test]
fn deletes_packages_and_finishes_interrupted_deletions() {
    let w = World::new();
    let first = w.publish();
    let second = w.publish();
    let key = |canvas: &Json| w.record(canvas).extension_key().to_owned();
    let refused = begin_deletion(&w.store, &w.owner, "ws1:installed").unwrap_err();
    assert_eq!(refused.message, "Permanent deletion is only available for generated canvases");

    let package = begin_deletion(&w.store, &w.owner, &key(&first)).unwrap();
    let removed = finish_deletion(&w.store, &w.owner, st(&package, "id")).unwrap();
    assert_eq!(removed.iter().map(|c| st(c, "id")).collect::<Vec<_>>(), [st(&first, "id")]);
    assert_eq!(w.packages().len(), 1);

    begin_deletion(&w.store, &w.owner, &key(&second)).unwrap();
    assert_eq!(st(&w.packages()[0], "status"), "deleting");
    reconcile(&w.store, &w.owner).unwrap();
    assert!(w.packages().is_empty() && w.instances().is_empty());

    // A committed package whose last record is gone goes too.
    let third = w.publish();
    w.store.delete_canvas("ws1", st(&third, "id")).unwrap();
    reconcile(&w.store, &w.owner).unwrap();
    assert!(w.packages().is_empty());
}

#[test]
fn keeps_other_conversations_apart() {
    let w = World::new();
    let mine = w.publish();
    let other = Owner { workspace_id: "ws1".into(), process_id: "p2".into() };
    let staged = stage_generated_package(
        w.store.data_dir(),
        &other,
        &w.context(),
        &json(&format!(r#"{{"sourcePath":{}}}"#, quote(&w.source()))),
        "0f8fad5b-d9cb-469f-a165-70867728950e",
        "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    )
    .unwrap();
    write_generated_publication(w.store.data_dir(), &other, &staged).unwrap();
    assert!(delete_generated_records(&w.store, &other).unwrap().is_empty());
    reconcile(&w.store, &other).unwrap();
    assert!(list_generated_packages(w.store.data_dir(), &other).unwrap().is_empty());
    assert_eq!(w.packages().len(), 1);
    assert_eq!(delete_generated_records(&w.store, &w.owner).unwrap(), [st(&mine, "id")]);
}

#[test]
fn an_open_request_finds_the_saved_instance() {
    let w = World::new();
    let save = |id: &str, canvas: &str, closed: bool| {
        w.save_instance(&format!(
            r#"{{"extensionKey":"k","canvasId":"{canvas}","instanceId":"{id}","title":"t","closed":{closed}}}"#
        ));
    };
    let find = |canvas: &str, instance: Option<&str>| {
        resolve_instance(&w.store, &w.owner, "k", canvas, instance)
            .map(|found| found.map(|r| st(&r.instance, "instanceId").to_owned()))
    };
    assert_eq!(find("a", None), Ok(None));
    save("closed-old", "a", true);
    save("closed-new", "a", true);
    assert_eq!(find("a", None), Ok(Some("closed-new".into())), "the latest closed one");
    save("open", "a", false);
    save("closed-last", "a", true);
    save("elsewhere", "b", false);
    assert_eq!(find("a", None), Ok(Some("open".into())), "an open one first");
    assert_eq!(find("a", Some("closed-old")), Ok(Some("closed-old".into())), "by id");
    assert_eq!(find("a", Some("unknown")), Ok(Some("open".into())), "one instance per chat");
    assert_eq!(
        find("a", Some("elsewhere")).unwrap_err().message,
        "Canvas instance belongs to another canvas"
    );
}

#[test]
fn user_saves_follow_the_record_type() {
    let w = World::new();
    let create = |extra: &str| {
        let input = format!(r#"{{"workspaceId":"ws1","title":"T","content":"a b"{extra}}}"#);
        st(&w.store.create_canvas(&json(&input), NOW).unwrap(), "id").to_owned()
    };
    let save = |id: &str, input: &str| save(&w.store, "ws1", id, &json(input), NOW).unwrap();

    let doc = create("");
    let SaveOutcome::Ok(saved) = save(&doc, r#"{"content":"c","expectedRevision":1}"#) else {
        panic!("saved")
    };
    assert_eq!((st(&saved, "content"), st(&saved, "lastEditor")), ("c", "user"));
    let conflict = save(&doc, r#"{"content":"d","expectedRevision":1}"#);
    assert_eq!(conflict, SaveOutcome::RevisionConflict(Json::Num(2.0), Some(saved)));
    assert!(matches!(save(&doc, "{}"), SaveOutcome::Invalid(_)));
    assert_eq!(save("missing", r#"{"title":"x"}"#), SaveOutcome::NotFound);

    let image = create(r#","type":"image","mimeType":"image/png""#);
    let read_only = "Image content is read-only; only the title can change";
    for input in [r#"{"content":"x"}"#, r#"{"edits":[]}"#] {
        assert_eq!(save(&image, input), SaveOutcome::Invalid(read_only.into()));
    }
    assert!(matches!(save(&image, r#"{"title":"New"}"#), SaveOutcome::Ok(_)));
    let extension = create(r#","type":"copilot-extension""#);
    assert_eq!(
        save(&extension, r#"{"title":"New"}"#),
        SaveOutcome::Invalid("Runtime canvas identity is read-only".into())
    );
}

#[test]
fn comments_are_trimmed_and_capped() {
    let w = World::new();
    let input = json(r#"{"workspaceId":"ws1","title":"T","content":"a"}"#);
    let id = st(&w.store.create_canvas(&input, NOW).unwrap(), "id").to_owned();
    let add = |id: &str, body: &str| add_comment(&w.store, "ws1", id, &json(body), NOW);

    let whole = add(&id, r#"{"comment":" summarise "}"#).unwrap();
    assert_eq!((st(&whole, "selectedText"), st(&whole, "comment")), ("", "summarise"));
    // Lengths count UTF-16 units, as the dashboard does.
    let long =
        format!(r#"{{"selectedText":"{}","comment":"{}"}}"#, "😀".repeat(400), "y".repeat(9000));
    let capped = add(&id, &long).unwrap();
    assert_eq!(js::utf16_len(st(&capped, "selectedText")), 500);
    assert_eq!(js::utf16_len(st(&capped, "comment")), 4000);
    assert_eq!(w.store.read_comments("ws1", &id).unwrap(), Some(vec![whole, capped]));

    let invalid = |body: &str| match add(&id, body) {
        Err(CommentError::Invalid(error)) => error,
        other => panic!("{other:?}"),
    };
    assert_eq!(invalid(r#"{"comment":"x","selectedText":4}"#), "selectedText must be a string");
    for body in [r#"{}"#, r#"{"comment":" "}"#, r#"{"comment":3}"#] {
        assert_eq!(invalid(body), "Missing required field: comment");
    }
    assert_eq!(add("missing", r#"{"comment":"x"}"#), Err(CommentError::NotFound));
}
