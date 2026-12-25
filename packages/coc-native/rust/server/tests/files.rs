//! With `COC_SERVICE_OWNER_FILE_SERVICE=server` the front writes and searches
//! repo files and keeps the notes roots itself; Node only names the repo
//! folder, the data folder, and hears what changed. That the answers equal
//! Node's is checked by coc's
//! `test/conformance/rust-front-files.conformance.test.ts`.

use std::convert::Infallible;
use std::path::Path;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_api::v1::{ListReposRequest, ListReposResponse, Repo};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::transcripts::json::Json;
use coc_server::chat_database::ChatDatabase;
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Code, Registry, Route};
use coc_server::stores::Stores;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// The internal calls the fake Node server got: name and body.
type Seen = Arc<Mutex<Vec<(String, Value)>>>;

/// A Node server that knows repo `r` at `repo` and the virtual workspace `v`;
/// `broken` makes its `ListRepos` fail.
async fn front(data_dir: &Path, repo: &Path, settings: bool, broken: bool) -> (Registry, Seen) {
    front_with(
        data_dir,
        repo,
        Stores { settings: settings.then(Default::default), ..Stores::default() },
        broken,
    )
    .await
}

/// [`front`], owning the chat database too.
async fn front_with_chats(dirs: &Dirs) -> (Registry, Seen) {
    let chats = ChatDatabase::default();
    chats.open(dirs.data.path().to_str().unwrap()).unwrap();
    let stores =
        Stores { settings: Some(Default::default()), chats: Some(chats), ..Stores::default() };
    front_with(dirs.data.path(), dirs.repo.path(), stores, false).await
}

async fn front_with(
    data_dir: &Path,
    repo: &Path,
    stores: Stores,
    broken: bool,
) -> (Registry, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Seen::default();
    let record = seen.clone();
    let data_dir = data_dir.to_str().unwrap().to_owned();
    let repo_root = repo.to_str().unwrap().to_owned();
    let repos = vec![
        Repo {
            id: "r".into(),
            name: "Repo".into(),
            root_path: repo.to_str().unwrap().into(),
            ..Default::default()
        },
        Repo {
            id: "v".into(),
            root_path: repo.to_str().unwrap().into(),
            r#virtual: true,
            ..Default::default()
        },
    ];
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (record, data_dir, repos) = (record.clone(), data_dir.clone(), repos.clone());
            let repo_root = repo_root.clone();
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let (record, data_dir, repos) = (record.clone(), data_dir.clone(), repos.clone());
                let repo_root = repo_root.clone();
                async move {
                    let path = req.uri().path().to_owned();
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    if path.ends_with("/ListRepos") {
                        if broken {
                            let mut res = Response::new(Full::new(Bytes::from("{}")));
                            *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                            return Ok::<_, Infallible>(res);
                        }
                        let ask = ListReposRequest::decode(body).unwrap();
                        let repos = repos
                            .into_iter()
                            .filter(|repo| ask.ids.is_empty() || ask.ids.contains(&repo.id))
                            // Only `all` says which ones are virtual.
                            .map(|repo| Repo { r#virtual: repo.r#virtual && ask.all, ..repo })
                            .collect();
                        let answer = ListReposResponse { repos, ..Default::default() };
                        return Ok(Response::new(Full::new(Bytes::from(answer.encode_to_vec()))));
                    }
                    let name = path.rsplit('/').next().unwrap().to_owned();
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    record.lock().unwrap().push((name.clone(), body.clone()));
                    let result = if name == "data-dir" {
                        json!({ "dataDir": data_dir })
                    } else if name == "kusto-settings" {
                        json!({ "enabled": true })
                    } else if name == "kusto-run" {
                        // The chat `leaves` is gone once its query has run.
                        let asked = record.lock().unwrap();
                        let asked = asked.iter().filter(|(name, _)| name == "kusto-run").count();
                        let gone = body["chatId"] == "leaves" && asked > 1;
                        json!({
                            "enabled": body["chatId"] != "off",
                            "refused": gone.then_some("the chat is gone"),
                            "denied": (body["chatId"] == "denied").then_some("not this tool"),
                        })
                    } else if name == "settings-context" {
                        let known = ["r", "sandbox-s1"].iter().any(|id| body["repoId"] == *id);
                        json!({
                            "dataDir": data_dir, "configPath": "", "revision": 1, "address": null,
                            "repoRoot": known.then_some(repo_root), "trustedDirs": [],
                        })
                    } else {
                        Value::Null
                    };
                    let answer = json!({ "result": result }).to_string();
                    Ok(Response::new(Full::new(Bytes::from(answer))))
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
    let owners = [("COC_SERVICE_OWNER_FILE_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let node = Upstream { addr, secret: HeaderValue::from_static("s") };
    (Registry::for_owners(&owners, &node, &stores), seen)
}

async fn call(registry: &Registry, method: &str, body: Value) -> Result<Value, Answer> {
    let body = body.to_string();
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(body.len()));
    let uri = format!("/rpc/coc.v1.FileService/{method}").parse().unwrap();
    let peer = "127.0.0.1:5000".parse().unwrap();
    let caller = coc_server::services::Caller { peer, gated: false };
    let route = registry.route(&Method::POST, &uri, &headers, caller);
    let Some(Route::Call(handler, codec)) = route else { panic!("not answered here") };
    match handler(codec, Bytes::from(body)).await {
        Answer::Message(bytes) => Ok(serde_json::from_slice(&bytes).unwrap()),
        other => Err(other),
    }
}

/// The error a call answers, as (code, message).
async fn refused(registry: &Registry, method: &str, body: Value) -> (Code, String) {
    match call(registry, method, body.clone()).await {
        Err(Answer::Error(error)) => (error.code, error.message),
        other => panic!("{method} {body}: {other:?}"),
    }
}

fn events(seen: &Seen) -> Vec<(String, Value)> {
    std::mem::take(&mut *seen.lock().unwrap())
}

fn changed() -> (String, Value) {
    ("repo-files-changed".to_owned(), json!({ "repoId": "r" }))
}

const REPO: &str = "ROOT_KIND_REPO";

struct Dirs {
    data: tempfile::TempDir,
    repo: tempfile::TempDir,
}

fn dirs() -> Dirs {
    let repo = tempfile::tempdir().unwrap();
    std::fs::write(repo.path().join("a.txt"), "one\nfoo bar foo\n").unwrap();
    std::fs::create_dir(repo.path().join("src")).unwrap();
    std::fs::write(repo.path().join("src/b.ts"), "const foo = 1;\n").unwrap();
    Dirs { data: tempfile::tempdir().unwrap(), repo }
}

#[tokio::test]
async fn by_default_node_answers_every_method() {
    let owners =
        ServiceOwners::from_vars(services::SERVED, Vec::<(String, String)>::new()).unwrap();
    let node =
        Upstream { addr: "127.0.0.1:1".parse().unwrap(), secret: HeaderValue::from_static("s") };
    // These two exist only here, so no switch turns them on.
    let only_here = ["coc.v1.ProjectService/ExportProject", "coc.v1.ProjectService/ImportProject"];
    assert_eq!(Registry::for_owners(&owners, &node, &Stores::default()).methods(), only_here);
}

#[tokio::test]
async fn creates_updates_and_deletes_repo_files() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let file = dirs.repo.path().join("new/c.md");

    let created = call(
        &registry,
        "CreateFile",
        json!({ "root": root, "path": "/new/c.md/", "content": "é" }),
    );
    assert_eq!(
        created.await.unwrap(),
        json!({ "file": { "path": "new/c.md", "name": "c.md", "size": "2", "revision": "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c" } })
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "é");
    assert_eq!(events(&seen), [changed()]);

    let update =
        json!({ "root": root, "path": "new/c.md", "updateMask": "content", "content": "two" });
    let updated = call(&registry, "UpdateFile", update).await.unwrap();
    assert_eq!(
        updated,
        json!({ "file": { "path": "new/c.md", "name": "c.md", "size": "3", "revision": "3fc4ccfe745870e2c0d99f71f30ff0656c8dedd41cc1d7d3d376b0dbe685e2f3" } })
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
    assert_eq!(events(&seen), [changed()]);

    // A move is refused after the content is written, as in Node.
    let both = json!({ "root": root, "path": "new/c.md", "updateMask": "content,path", "content": "3", "file": { "path": "d.md" } });
    let refusal = refused(&registry, "UpdateFile", both).await;
    assert_eq!(
        refusal,
        (Code::InvalidArgument, "repo files can't be moved here; use GitService".into())
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "3");
    assert_eq!(events(&seen), [changed()]);

    assert_eq!(
        call(&registry, "DeleteFile", json!({ "root": root, "path": "new" })).await.unwrap(),
        json!({})
    );
    assert!(!dirs.repo.path().join("new").exists());
    assert_eq!(events(&seen), [changed()]);
    let missing = refused(&registry, "DeleteFile", json!({ "root": root, "path": "new" })).await;
    assert_eq!(missing.0, Code::NotFound);
    assert_eq!(events(&seen), []);
}

#[tokio::test]
async fn refuses_stale_or_uncheckable_revisions_without_writing() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let file = dirs.repo.path().join("a.txt");
    let read = json!({ "root": root, "path": "a.txt" });
    std::fs::write(&file, "one").unwrap();
    let first = call(&registry, "GetFile", read.clone()).await.unwrap();
    assert_eq!(
        first["file"]["revision"],
        "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed"
    );
    std::fs::write(&file, "newer").unwrap();
    let newer = call(&registry, "GetFile", read.clone()).await.unwrap();
    assert_ne!(newer["file"]["revision"], first["file"]["revision"]);
    for revision in [first["file"]["revision"].clone(), json!("stale")] {
        let req = json!({ "root": root, "path": "a.txt", "content": "mine", "baseRevision": revision, "updateMask": "content" });
        assert_eq!(refused(&registry, "UpdateFile", req).await.0, Code::Aborted);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "newer");
        assert!(events(&seen).is_empty());
    }
    let req = json!({ "root": root, "path": "a.txt", "content": "two", "baseRevision": newer["file"]["revision"], "updateMask": "content" });
    let second = call(&registry, "UpdateFile", req).await.unwrap();
    assert_eq!(events(&seen), [changed()]);
    assert_eq!(
        second["file"]["revision"],
        call(&registry, "GetFile", read.clone()).await.unwrap()["file"]["revision"]
    );
    let req = json!({ "root": root, "path": "a.txt", "content": "three", "baseRevision": second["file"]["revision"], "updateMask": "content" });
    let third = call(&registry, "UpdateFile", req).await.unwrap();
    assert_ne!(third["file"]["revision"], second["file"]["revision"]);
    assert_eq!(
        third["file"]["revision"],
        call(&registry, "GetFile", read).await.unwrap()["file"]["revision"]
    );
    assert_eq!(events(&seen), [changed()]);
    let left = json!({ "root": root, "path": "a.txt", "content": "left", "baseRevision": third["file"]["revision"], "updateMask": "content" });
    let right = json!({ "root": root, "path": "a.txt", "content": "right", "baseRevision": third["file"]["revision"], "updateMask": "content" });
    let (left, right) =
        tokio::join!(call(&registry, "UpdateFile", left), call(&registry, "UpdateFile", right));
    let results = [left, right];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(results
        .iter()
        .any(|result| matches!(result, Err(Answer::Error(error)) if error.code == Code::Aborted)));
    assert_eq!(events(&seen), [changed()]);
    std::fs::remove_file(&file).unwrap();
    let req = json!({ "root": root, "path": "a.txt", "content": "mine", "baseRevision": third["file"]["revision"], "updateMask": "content" });
    assert_eq!(refused(&registry, "UpdateFile", req).await.0, Code::Aborted);
    assert!(!file.exists());
    assert!(events(&seen).is_empty());
    let req = json!({ "root": root, "path": "a.txt", "content": "forced", "baseRevision": "", "updateMask": "content" });
    let forced = call(&registry, "UpdateFile", req).await.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "forced");
    assert_eq!(events(&seen), [changed()]);
    let req = json!({ "root": root, "path": "a.txt", "content": "with\0nul", "baseRevision": forced["file"]["revision"], "updateMask": "content" });
    let saved = call(&registry, "UpdateFile", req).await.unwrap();
    let read = call(&registry, "GetFile", json!({ "root": root, "path": "a.txt" })).await.unwrap();
    assert_eq!(read["binary"], true);
    assert_eq!(saved["file"]["revision"], read["file"]["revision"]);
}

#[tokio::test]
async fn update_and_replace_text_cannot_overwrite_each_other() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let path = dirs.repo.path().join("a.txt");
    std::fs::write(&path, "one\n").unwrap();
    let read = call(&registry, "GetFile", json!({ "root": root, "path": "a.txt" })).await.unwrap();
    let update = json!({
        "root": root, "path": "a.txt", "updateMask": "content",
        "content": "newer\n", "baseRevision": read["file"]["revision"]
    });
    let replace = json!({
        "root": root, "query": "one", "replacement": "mine",
        "files": [{ "path": "a.txt", "targets": [{
            "line": 1, "text": "one", "startColumn": 0, "endColumn": 3
        }]}]
    });

    let (updated, replaced) = tokio::join!(
        call(&registry, "UpdateFile", update),
        call(&registry, "ReplaceText", replace)
    );
    let updated = match updated {
        Ok(_) => true,
        Err(Answer::Error(error)) if error.code == Code::Aborted => false,
        other => panic!("unexpected UpdateFile result: {other:?}"),
    };
    let replaced = replaced.unwrap();
    let replaced = replaced["replacedFiles"] == 1;
    assert_ne!(updated, replaced, "exactly one write must win");
    let content = std::fs::read_to_string(path).unwrap();
    assert_eq!(content, if updated { "newer\n" } else { "mine\n" });
    assert_eq!(events(&seen), [changed()]);
}

#[tokio::test]
async fn refuses_writes_in_nodes_words() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let invalid = |message: &str| (Code::InvalidArgument, message.to_owned());
    for (method, body, expected) in [
        (
            "CreateFile",
            json!({ "root": root, "path": "a.txt" }),
            (Code::AlreadyExists, "a.txt already exists".to_owned()),
        ),
        (
            "CreateFile",
            json!({ "root": root, "path": "src" }),
            (Code::AlreadyExists, "src already exists".to_owned()),
        ),
        // Node's `exists` takes a refused path for a taken one.
        (
            "CreateFile",
            json!({ "root": root, "path": "../x" }),
            (Code::AlreadyExists, "../x already exists".to_owned()),
        ),
        (
            "CreateFile",
            json!({ "root": root, "path": "x", "isDir": true }),
            invalid("folders can't be created in a repo root"),
        ),
        (
            "CreateFile",
            json!({ "root": root, "path": "x", "binary": true }),
            invalid("repo files are written as text"),
        ),
        ("CreateFile", json!({ "root": root, "path": "/" }), invalid("path is required")),
        (
            "CreateFile",
            json!({ "root": { "kind": REPO, "id": "nope" }, "path": "x" }),
            (Code::NotFound, "Unknown repo: nope".to_owned()),
        ),
        (
            "CreateFile",
            json!({ "root": { "kind": REPO }, "path": "x" }),
            invalid("root.id is required"),
        ),
        ("CreateFile", json!({ "path": "x" }), invalid("root.id is required")),
        (
            "CreateFile",
            json!({ "root": { "id": "r" }, "path": "x" }),
            invalid("root.kind is required"),
        ),
        (
            "CreateFile",
            json!({ "root": { "kind": "ROOT_KIND_SERVER" }, "path": "x" }),
            invalid("the server root is read-only: ListFiles and GetFile only"),
        ),
        (
            "CreateFile",
            json!({ "root": { "kind": "ROOT_KIND_PROJECT", "id": "p" }, "path": "x" }),
            invalid("project roots are searched only (SearchFiles)"),
        ),
        ("UpdateFile", json!({ "root": root }), invalid("path is required")),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt" }),
            invalid("update_mask is required"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "updateMask": "order" }),
            invalid("order is for notes folders"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt", "updateMask": "name,x" }),
            invalid("can't update name, x"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt", "updateMask": "noteChat" }),
            invalid("note chats are on notes roots"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt", "updateMask": "noteChat,content" }),
            invalid("note_chat is updated on its own"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt", "updateMask": "pinned" }),
            invalid("only project files can be pinned"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "a.txt", "updateMask": "path" }),
            invalid("file.path is required"),
        ),
        (
            "UpdateFile",
            json!({ "root": root, "path": "../a.txt", "updateMask": "content" }),
            invalid("Invalid path: directory traversal not allowed"),
        ),
        ("DeleteFile", json!({ "root": root }), invalid("path is required")),
        (
            "DeleteFile",
            json!({ "root": { "kind": REPO, "id": "v" }, "path": "a.txt" }),
            (Code::NotFound, "Unknown or non-physical workspace".to_owned()),
        ),
        (
            "DeleteFile",
            json!({ "root": root, "path": "../a.txt" }),
            invalid("Deletion requires a workspace-relative path without traversal"),
        ),
    ] {
        assert_eq!(refused(&registry, method, body.clone()).await, expected, "{method} {body}");
    }
    assert_eq!(events(&seen), []);
    assert_eq!(
        std::fs::read_to_string(dirs.repo.path().join("a.txt")).unwrap(),
        "one\nfoo bar foo\n"
    );

    // An I/O error: a file where a folder should be.
    let blocked =
        json!({ "root": root, "path": "a.txt/x", "updateMask": "content", "content": "x" });
    assert_eq!(refused(&registry, "UpdateFile", blocked).await.0, Code::Internal);
    assert_eq!(events(&seen), []);
}

#[tokio::test]
async fn leaves_other_roots_and_shapes_to_node() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), true, false).await;
    let notes = json!({ "kind": "ROOT_KIND_NOTES", "id": "r" });
    let chat = json!({ "kind": "ROOT_KIND_ARTIFACTS", "name": "c1" });
    let artifacts = json!({ "kind": "ROOT_KIND_ARTIFACTS", "id": "r" });
    for (method, body) in [
        // So are the chats that wrote artifacts.
        ("ListFiles", json!({ "root": chat })),
        ("GetFile", json!({ "root": chat, "path": "note-1" })),
        // Copilot extensions start in Node.
        ("RunCanvas", json!({ "root": artifacts, "openExtension": {} })),
        // The chats of notes are in the chat database, which Node owns here.
        ("ListFiles", json!({ "root": notes, "noteChats": true })),
        ("DeleteFile", json!({ "root": notes, "path": "x" })),
        ("UpdateFile", json!({ "root": notes, "path": "x", "updateMask": "noteChat" })),
        (
            "UpdateFile",
            json!({ "root": notes, "path": "x.md", "updateMask": "content,path", "content": "x", "file": { "path": "y" } }),
        ),
        // A sandbox's checkouts are in the chat database too.
        (
            "GetFile",
            json!({ "root": { "kind": REPO, "id": "sandbox-s1" }, "path": "x", "view": "FILE_VIEW_STAT" }),
        ),
    ] {
        assert_eq!(
            call(&registry, method, body.clone()).await,
            Err(Answer::Decline),
            "{method} {body}"
        );
    }
    let asked = ["data-dir", "settings-context"];
    let changes = events(&seen).into_iter().filter(|(name, _)| !asked.contains(&name.as_str()));
    assert_eq!(changes.collect::<Vec<_>>(), []);
}

#[tokio::test]
async fn searches_and_replaces_text() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let found =
        call(&registry, "SearchFiles", json!({ "root": root, "query": "foo", "content": true }))
            .await
            .unwrap();
    assert_eq!(
        found,
        json!({ "results": [
            { "path": "a.txt", "line": 2, "text": "foo bar foo", "highlights": [{ "length": 3 }], "before": ["one"] },
            { "path": "src/b.ts", "line": 1, "text": "const foo = 1;", "highlights": [{ "start": 6, "length": 3 }] },
        ] })
    );
    let scoped =
        json!({ "root": root, "query": "foo", "content": true, "path": "src", "limit": 1 });
    assert_eq!(
        call(&registry, "SearchFiles", scoped).await.unwrap()["results"].as_array().unwrap().len(),
        1
    );
    for (body, expected) in [
        (
            json!({ "root": root, "content": true }),
            (Code::InvalidArgument, "query is required".to_owned()),
        ),
        (
            json!({ "root": root, "query": "x", "content": true, "path": "../x" }),
            (Code::InvalidArgument, "Invalid path: directory traversal not allowed".to_owned()),
        ),
        (
            json!({ "root": { "kind": REPO, "id": "nope" }, "query": "x", "content": true }),
            (Code::NotFound, "Unknown repo: nope".to_owned()),
        ),
        (
            json!({ "root": root, "query": "(", "regex": true, "content": true }),
            (Code::InvalidArgument, String::new()),
        ),
    ] {
        let (code, message) = refused(&registry, "SearchFiles", body.clone()).await;
        assert_eq!(code, expected.0, "{body}");
        if !expected.1.is_empty() {
            assert_eq!(message, expected.1, "{body}");
        }
    }

    let target = |line: i32, text: &str, start: i32| json!({ "line": line, "text": text, "startColumn": start, "endColumn": start + 3 });
    let replace = json!({
        "root": root, "query": "foo", "replacement": "baz",
        "files": [
            { "path": "a.txt", "targets": [target(2, "foo bar foo", 0), target(2, "foo bar foo", 8)] },
            { "path": "src/b.ts", "targets": [target(1, "changed", 6)] },
            { "path": "gone.txt", "targets": [target(1, "foo", 0)] },
        ],
    });
    let answer = call(&registry, "ReplaceText", replace).await.unwrap();
    assert_eq!(answer["replacedMatches"], 2);
    assert_eq!(answer["replacedFiles"], 1);
    let reasons: Vec<_> = answer["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["path"].clone(), s["reason"].clone()))
        .collect();
    assert_eq!(
        reasons,
        [(json!("src/b.ts"), json!("stale")), (json!("gone.txt"), json!("missing"))]
    );
    assert_eq!(
        std::fs::read_to_string(dirs.repo.path().join("a.txt")).unwrap(),
        "one\nbaz bar baz\n"
    );
    assert_eq!(events(&seen), [changed()]);

    // Nothing written, nothing to tell.
    let stale = json!({ "root": root, "query": "foo", "files": [{ "path": "a.txt", "targets": [target(2, "foo", 0)] }] });
    assert_eq!(call(&registry, "ReplaceText", stale).await.unwrap()["replacedFiles"], Value::Null);
    assert_eq!(events(&seen), []);
    for (body, expected) in [
        (
            json!({ "root": { "kind": "ROOT_KIND_NOTES", "id": "r" }, "query": "a" }),
            (Code::InvalidArgument, "text is replaced in repo roots"),
        ),
        (
            json!({ "root": { "kind": REPO }, "query": "a" }),
            (Code::InvalidArgument, "root.id is required"),
        ),
        (
            json!({ "root": root, "query": "" }),
            (Code::InvalidArgument, "Missing required field: query"),
        ),
        (
            json!({ "root": root, "query": "a", "files": [{ "path": "../a", "targets": [target(1, "a", 0)] }] }),
            (Code::InvalidArgument, "Invalid path: directory traversal not allowed"),
        ),
        (
            json!({ "root": { "kind": REPO, "id": "nope" }, "query": "a" }),
            (Code::NotFound, "Unknown repo: nope"),
        ),
        (
            json!({ "root": root, "query": "a\nb" }),
            (Code::InvalidArgument, "Replace does not support multi-line queries"),
        ),
    ] {
        assert_eq!(
            refused(&registry, "ReplaceText", body.clone()).await,
            (expected.0, expected.1.to_owned()),
            "{body}"
        );
    }
}

#[tokio::test]
async fn a_failed_question_to_node_is_an_error_not_a_fallback() {
    let dirs = dirs();
    let (registry, _) = front(dirs.data.path(), dirs.repo.path(), true, true).await;
    let root = json!({ "kind": REPO, "id": "r" });
    for (method, body) in [
        ("CreateFile", json!({ "root": root, "path": "x" })),
        ("UpdateFile", json!({ "root": root, "path": "x", "updateMask": "content" })),
        ("DeleteFile", json!({ "root": root, "path": "x" })),
        ("SearchFiles", json!({ "root": root, "query": "x", "content": true })),
        ("SearchFiles", json!({ "root": root, "query": "x" })),
        ("RevealFile", json!({ "root": root, "path": "a.txt" })),
        ("ReplaceText", json!({ "root": root, "query": "x" })),
        ("ListFiles", json!({ "root": root })),
        ("GetFile", json!({ "root": root, "path": "a.txt" })),
        ("GetFile", json!({ "root": root, "path": "a.txt", "view": "FILE_VIEW_IDENTITY" })),
        ("ListRoots", json!({ "kind": "ROOT_KIND_NOTES", "id": "r" })),
    ] {
        let (code, message) = refused(&registry, method, body).await;
        assert_eq!(code, Code::Internal, "{method}");
        assert!(message.starts_with("asking Node for the"), "{method}: {message}");
    }
    assert!(!dirs.repo.path().join("x").exists());
}

#[tokio::test]
async fn finds_files_by_name_as_they_change() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let find = |query: &str| json!({ "root": root, "query": query });
    let found = call(&registry, "SearchFiles", find("b.ts")).await.unwrap();
    let row = &found["results"][0];
    assert_eq!((&row["path"], &row["text"]), (&json!("src/b.ts"), &json!("b.ts")));
    assert_eq!(row["highlights"], json!([{ "start": 4, "length": 4 }]));
    assert!(row["score"].as_f64().unwrap() > 0.0);

    let paths = async || {
        let all = json!({ "root": root, "path": "/.", "recursive": true });
        let listed = call(&registry, "ListFiles", all).await.unwrap();
        let mut paths: Vec<_> = listed["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_owned())
            .collect();
        paths.sort();
        paths
    };
    assert_eq!(paths().await, ["a.txt", "src/b.ts"]);
    // Every write shows in the very next search and list.
    let made = json!({ "root": root, "path": "fresh.md", "content": "x" });
    call(&registry, "CreateFile", made).await.unwrap();
    assert_eq!(paths().await, ["a.txt", "fresh.md", "src/b.ts"]);
    let found = call(&registry, "SearchFiles", find("fresh")).await.unwrap();
    assert_eq!(found["results"][0]["path"], "fresh.md");
    call(&registry, "DeleteFile", json!({ "root": root, "path": "fresh.md" })).await.unwrap();
    assert_eq!(call(&registry, "SearchFiles", find("fresh")).await.unwrap(), json!({}));
    assert_eq!(events(&seen), [changed(), changed()]);
}

#[tokio::test]
async fn searches_every_repo_of_a_project() {
    let dirs = dirs();
    let id = "group-pair";
    let folder = dirs.data.path().join("repos").join(id);
    std::fs::create_dir_all(&folder).unwrap();
    let saved = json!({ "name": "Pair", "members": ["r", "gone"] });
    std::fs::write(folder.join("group.json"), saved.to_string()).unwrap();
    let (registry, _) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": "ROOT_KIND_PROJECT", "id": id });

    let names = call(&registry, "SearchFiles", json!({ "root": root, "query": "b.ts" })).await;
    let names = names.unwrap();
    let row = &names["results"][0];
    assert_eq!(
        (&row["path"], &row["repoId"], &row["repoName"]),
        (&json!("src/b.ts"), &json!("r"), &json!("Repo"))
    );
    let counts = |project: &Value| {
        ["memberCount", "searchableMemberCount", "searchedMemberCount"]
            .map(|key| project[key].as_i64().unwrap_or(0))
    };
    assert_eq!(counts(&names["project"]), [2, 1, 1]);

    let text = json!({ "root": root, "query": "foo", "content": true });
    let text = call(&registry, "SearchFiles", text).await.unwrap();
    assert_eq!(text["results"].as_array().unwrap().len(), 2, "one row per line");
    assert_eq!(text["results"][0]["repoId"], "r");
    let project = &text["project"];
    assert_eq!((counts(project), &project["totalMatches"]), ([2, 1, 1], &json!(2)));

    for (body, expected) in [
        (json!({ "root": root }), (Code::InvalidArgument, "query is required")),
        (
            json!({ "root": { "kind": "ROOT_KIND_PROJECT" }, "query": "x" }),
            (Code::InvalidArgument, "root.id is required"),
        ),
        (
            json!({ "root": { "kind": "ROOT_KIND_PROJECT", "id": "group-none" }, "query": "x" }),
            (Code::NotFound, "Project not found: group-none"),
        ),
    ] {
        let refusal = refused(&registry, "SearchFiles", body).await;
        assert_eq!(refusal, (expected.0, expected.1.to_owned()));
    }
}

#[tokio::test]
async fn previews_files_and_reads_them_by_their_server_path() {
    let dirs = dirs();
    let (registry, _) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let root = json!({ "kind": REPO, "id": "r" });
    let view = |path: &str, view: &str| json!({ "root": root, "path": path, "view": format!("FILE_VIEW_{view}") });
    let shown = call(&registry, "GetFile", view("a.txt", "PREVIEW")).await.unwrap();
    let shown = &shown["preview"];
    assert_eq!(shown["lines"], json!(["one", "foo bar foo"]));
    assert_eq!((&shown["language"], &shown["resolvedRepoId"]), (&json!("txt"), &json!("r")));
    let folder = call(&registry, "GetFile", view(".", "PREVIEW")).await.unwrap();
    assert_eq!(folder["preview"]["entries"][0], json!({ "name": "src", "isDir": true }));
    let named = call(&registry, "GetFile", view("src", "STAT")).await.unwrap();
    assert_eq!(named["preview"]["kind"], "PREVIEW_KIND_DIRECTORY");
    let own = call(&registry, "GetFile", view("src/b.ts", "IDENTITY")).await.unwrap();
    assert_eq!(own, json!({ "preview": { "path": "src/b.ts" } }));

    let file = dirs.repo.path().join("a.txt");
    let server = |path: &str| json!({ "root": { "kind": "ROOT_KIND_SERVER" }, "path": path });
    let read = call(&registry, "GetFile", server(file.to_str().unwrap())).await.unwrap();
    assert_eq!(
        (&read["content"], &read["file"]["name"]),
        (&json!("one\nfoo bar foo\n"), &json!("a.txt"))
    );

    let nowhere =
        json!({ "root": { "kind": REPO, "id": "nope" }, "path": "x", "view": "FILE_VIEW_STAT" });
    let notes = json!({ "root": { "kind": "ROOT_KIND_NOTES", "id": "r" }, "path": "x", "view": "FILE_VIEW_STAT" });
    let outside = if cfg!(windows) { "C:\\Windows\\win.ini" } else { "/etc/passwd" };
    for (body, code, message) in [
        (view("", "PREVIEW"), Code::InvalidArgument, "path is required"),
        (view("none.txt", "PREVIEW"), Code::NotFound, "File not found"),
        (view("a.txt", "HTML"), Code::InvalidArgument, "Unsupported HTML type"),
        (nowhere, Code::NotFound, "Workspace not found"),
        (notes, Code::InvalidArgument, "file views take a repo root"),
        (view(outside, "STAT"), Code::PermissionDenied, "Access denied: path is outside workspace"),
        (server(outside), Code::PermissionDenied, "Path is outside trusted directories"),
        (server(" "), Code::NotFound, "File not found"),
    ] {
        let refusal = refused(&registry, "GetFile", body.clone()).await;
        assert_eq!(refusal, (code, message.to_owned()), "{body}");
    }
}

/// What opens is checked by the conformance test, with a made-up file manager.
#[tokio::test]
async fn refuses_to_reveal_files_outside_a_repo() {
    let dirs = dirs();
    let (registry, _) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let repo = |id: &str| json!({ "kind": REPO, "id": id });
    for (root, path, expected) in [
        (
            json!({ "kind": "ROOT_KIND_NOTES", "id": "r" }),
            "a.txt",
            (Code::InvalidArgument, "files are revealed from repo roots"),
        ),
        (repo(""), "a.txt", (Code::InvalidArgument, "root.id is required")),
        (repo("r"), "", (Code::InvalidArgument, "path is required")),
        (repo("nope"), "a.txt", (Code::NotFound, "Unknown repo: nope")),
        (
            repo("r"),
            "../x",
            (Code::InvalidArgument, "Invalid path: directory traversal not allowed"),
        ),
        (
            repo("r"),
            "/etc/passwd",
            (Code::InvalidArgument, "Invalid path: directory traversal not allowed"),
        ),
    ] {
        let refusal = refused(&registry, "RevealFile", json!({ "root": root, "path": path })).await;
        assert_eq!(refusal, (expected.0, expected.1.to_owned()), "{root} {path}");
    }
}

#[tokio::test]
async fn keeps_the_notes_roots() {
    let dirs = dirs();
    std::fs::create_dir(dirs.repo.path().join("docs")).unwrap();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), true, false).await;
    let list = json!({ "kind": "ROOT_KIND_NOTES", "id": "r" });
    let default = json!({ "root": { "kind": "ROOT_KIND_NOTES", "id": "r" }, "label": "Notes", "isDefault": true });
    assert_eq!(
        call(&registry, "ListRoots", list.clone()).await.unwrap(),
        json!({ "roots": [default], "maxAdditional": 10 })
    );

    let create = json!({ "kind": "ROOT_KIND_NOTES", "id": "r", "path": "docs/" });
    let added = json!({ "root": { "kind": "ROOT_KIND_NOTES", "id": "r", "name": "docs" }, "label": "docs" });
    assert_eq!(
        call(&registry, "CreateRoot", create.clone()).await.unwrap(),
        json!({ "root": added })
    );
    let preferences = dirs.data.path().join("repos/r/preferences.json");
    let saved: Value =
        serde_json::from_str(&std::fs::read_to_string(&preferences).unwrap()).unwrap();
    assert_eq!(saved["additionalNotesRoots"], json!(["docs"]));
    let told = ("repo-preferences-changed".to_owned(), json!({ "workspaceId": "r" }));
    assert_eq!(events(&seen), [("data-dir".to_owned(), json!({})), told.clone()]);
    assert_eq!(
        call(&registry, "ListRoots", list.clone()).await.unwrap()["roots"],
        json!([default, added])
    );

    let notes = |kind: &str, id: &str, name: &str| json!({ "root": { "kind": kind, "id": id, "name": name } });
    for (method, body, expected) in [
        ("CreateRoot", create.clone(), (Code::AlreadyExists, "Root 'docs' is already configured.")),
        (
            "CreateRoot",
            json!({ "kind": "ROOT_KIND_REPO", "id": "r", "path": "x" }),
            (Code::InvalidArgument, "only notes roots are named"),
        ),
        (
            "CreateRoot",
            json!({ "kind": "ROOT_KIND_NOTES", "path": "x" }),
            (Code::InvalidArgument, "id is required"),
        ),
        (
            "CreateRoot",
            json!({ "kind": "ROOT_KIND_NOTES", "id": "r" }),
            (Code::InvalidArgument, "path is required"),
        ),
        (
            "CreateRoot",
            json!({ "kind": "ROOT_KIND_NOTES", "id": "nope", "path": "x" }),
            (Code::NotFound, "Workspace not found"),
        ),
        (
            "ListRoots",
            json!({ "kind": "ROOT_KIND_NOTES" }),
            (Code::InvalidArgument, "id is required"),
        ),
        ("ListRoots", json!({ "id": "r" }), (Code::InvalidArgument, "only notes roots are named")),
        (
            "DeleteRoot",
            notes("ROOT_KIND_NOTES", "r", ""),
            (Code::InvalidArgument, "Cannot remove the default managed root."),
        ),
        (
            "DeleteRoot",
            notes("ROOT_KIND_NOTES", "r", "default"),
            (Code::InvalidArgument, "Cannot remove the default managed root."),
        ),
        (
            "DeleteRoot",
            notes("ROOT_KIND_NOTES", "", "docs"),
            (Code::InvalidArgument, "root.id is required"),
        ),
        (
            "DeleteRoot",
            notes("ROOT_KIND_REPO", "r", "docs"),
            (Code::InvalidArgument, "only notes roots are named"),
        ),
        (
            "DeleteRoot",
            notes("ROOT_KIND_NOTES", "r", "other"),
            (Code::NotFound, "Root 'other' is not configured."),
        ),
    ] {
        assert_eq!(
            refused(&registry, method, body.clone()).await,
            (expected.0, expected.1.to_owned()),
            "{method} {body}"
        );
    }
    assert!(!events(&seen).iter().any(|(name, _)| name != "data-dir"), "a refusal is not a change");

    assert_eq!(
        call(&registry, "DeleteRoot", notes("ROOT_KIND_NOTES", "r", "docs")).await.unwrap(),
        json!({})
    );
    assert_eq!(events(&seen), [told]);
    assert_eq!(
        call(&registry, "ListRoots", list.clone()).await.unwrap()["roots"],
        json!([default])
    );

    // A damaged preferences file reads as none, as in Node.
    std::fs::write(&preferences, "{ not json").unwrap();
    assert_eq!(call(&registry, "ListRoots", list).await.unwrap()["roots"], json!([default]));

    // While Node owns the settings files, it adds and removes roots.
    let (registry, _) = front(dirs.data.path(), dirs.repo.path(), false, false).await;
    let methods = registry.methods();
    assert!(methods.contains(&"coc.v1.FileService/ListRoots"));
    assert!(!methods.contains(&"coc.v1.FileService/CreateRoot"));
    assert!(!methods.contains(&"coc.v1.FileService/DeleteRoot"));
}

#[tokio::test]
async fn keeps_notes_and_their_chats() {
    let dirs = dirs();
    let (registry, _) = front_with_chats(&dirs).await;
    let root = json!({ "kind": "ROOT_KIND_NOTES", "id": "r" });
    let on = |more: Value| {
        let mut body = json!({ "root": root });
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        body
    };
    let made = call(&registry, "CreateFile", on(json!({ "path": "Book", "isDir": true }))).await;
    assert_eq!(made.unwrap()["file"]["path"], "Book");
    let made = on(json!({ "path": "Book/page.md", "content": "a needle\n" }));
    let made = call(&registry, "CreateFile", made).await.unwrap()["file"].clone();
    let read = call(&registry, "GetFile", on(json!({ "path": "Book/page.md" }))).await.unwrap();
    assert_eq!(read["content"], "a needle\n");
    assert_eq!(read["file"]["revision"], made["revision"]);

    let stale = on(
        json!({ "path": "Book/page.md", "updateMask": "content", "content": "x", "baseRevision": "1" }),
    );
    let stale = refused(&registry, "UpdateFile", stale).await;
    assert_eq!(stale, (Code::Aborted, "the note changed since it was read".to_owned()));

    let found = on(json!({ "query": "needle", "content": true }));
    let found = call(&registry, "SearchFiles", found).await.unwrap();
    assert_eq!(found["results"][0]["path"], "Book/page.md");
    assert_eq!(found["results"][0]["line"], 1);

    let update = on(json!({
        "path": "Book/page.md", "updateMask": "content",
        "content": "updated note\n", "baseRevision": read["file"]["revision"]
    }));
    call(&registry, "UpdateFile", update).await.unwrap();
    let updated = call(&registry, "GetFile", on(json!({ "path": "Book/page.md" }))).await.unwrap();
    assert_eq!(updated["content"], "updated note\n");

    let bind = on(
        json!({ "path": "Book/page.md", "updateMask": "noteChat", "file": { "noteChat": { "chatId": "c1" } } }),
    );
    call(&registry, "UpdateFile", bind).await.unwrap();
    // Renaming the folder takes the chat along; deleting it forgets it.
    let rename = on(json!({ "path": "Book", "updateMask": "path", "file": { "path": "Shelf" } }));
    call(&registry, "UpdateFile", rename).await.unwrap();
    let bound = call(&registry, "ListFiles", on(json!({ "noteChats": true }))).await.unwrap();
    assert_eq!(bound["files"][0]["path"], "Shelf/page.md");
    assert_eq!(bound["files"][0]["noteChat"]["chatId"], "c1");
    call(&registry, "DeleteFile", on(json!({ "path": "Shelf" }))).await.unwrap();
    let bound = call(&registry, "ListFiles", on(json!({ "noteChats": true }))).await.unwrap();
    assert_eq!(bound, json!({}));
}

#[tokio::test]
async fn keeps_project_files_and_their_pins() {
    let dirs = dirs();
    let folder = dirs.data.path().join("repos/group-p1");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("group.json"), r#"{"name":"P","members":[]}"#).unwrap();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), true, false).await;
    let root = json!({ "kind": "ROOT_KIND_PROJECT_FILES", "id": "group-p1" });
    let create = json!({ "root": root, "path": "a.md", "content": "one" });
    let made = call(&registry, "CreateFile", create.clone()).await.unwrap();
    assert_eq!(made["file"]["size"], "3");
    assert_eq!(refused(&registry, "CreateFile", create).await.0, Code::AlreadyExists);
    events(&seen);

    let told =
        ("project-changed".to_owned(), json!({ "projectId": "group-p1", "action": "updated" }));
    let write = |base: Value| {
        json!({
            "root": root, "path": "a.md", "updateMask": "content",
            "content": "two", "baseRevision": base
        })
    };
    assert_eq!(refused(&registry, "UpdateFile", write(json!("stale"))).await.0, Code::Aborted);
    let current =
        call(&registry, "GetFile", json!({ "root": root, "path": "a.md" })).await.unwrap();
    assert_eq!(current["content"], "one");
    call(&registry, "UpdateFile", write(current["file"]["revision"].clone())).await.unwrap();
    let written =
        call(&registry, "GetFile", json!({ "root": root, "path": "a.md" })).await.unwrap();
    assert_eq!(written["content"], "two");
    events(&seen);

    let update = |path: &str, mask: &str, file: Value| json!({ "root": root, "path": path, "updateMask": mask, "file": file });
    let pinned = update("a.md", "pinned", json!({ "pinned": true }));
    let pinned = call(&registry, "UpdateFile", pinned).await.unwrap();
    assert_eq!(pinned["file"]["pinned"], true);
    assert_eq!(events(&seen), std::slice::from_ref(&told));
    // A pin follows a move, and goes with the file.
    let moved = update("a.md", "path", json!({ "path": "docs/b.md" }));
    let moved = call(&registry, "UpdateFile", moved).await.unwrap();
    assert_eq!(
        (&moved["file"]["path"], &moved["file"]["pinned"]),
        (&json!("docs/b.md"), &json!(true))
    );
    assert_eq!(events(&seen), std::slice::from_ref(&told));
    let gone = json!({ "root": root, "path": "docs/b.md" });
    call(&registry, "DeleteFile", gone.clone()).await.unwrap();
    assert_eq!(events(&seen), [told]);
    assert_eq!(refused(&registry, "GetFile", gone).await.0, Code::NotFound);
    let none = json!({ "root": { "kind": "ROOT_KIND_PROJECT_FILES", "id": "group-no" } });
    let none = refused(&registry, "ListFiles", none).await;
    assert_eq!(none, (Code::NotFound, "Project not found: group-no".to_owned()));
}

#[tokio::test]
async fn keeps_task_folders() {
    let dirs = dirs();
    let (registry, seen) = front(dirs.data.path(), dirs.repo.path(), true, false).await;
    let root = json!({ "kind": "ROOT_KIND_TASKS", "id": "r" });
    let told = ("tasks-changed".to_owned(), json!({ "repoId": "r" }));
    let changes = |seen: &Seen| {
        events(seen).into_iter().filter(|event| event.0 != "settings-context").collect::<Vec<_>>()
    };
    let create = json!({ "root": root, "path": "one.plan.md" });
    let made = call(&registry, "CreateFile", create).await.unwrap();
    assert_eq!(made["file"]["path"], "one.plan.md");
    assert_eq!(changes(&seen), std::slice::from_ref(&told));
    let status = json!({
        "root": root, "path": "one.plan.md", "updateMask": "task.status", "file": { "task": { "status": "done" } },
    });
    call(&registry, "UpdateFile", status).await.unwrap();
    assert_eq!(changes(&seen), std::slice::from_ref(&told));
    let list = call(&registry, "ListFiles", json!({ "root": root })).await.unwrap();
    let task = &list["files"][1]["task"];
    assert_eq!((&task["docType"], &task["status"]), (&json!("plan"), &json!("done")));
    let gone = json!({ "root": root, "path": "one.plan.md" });
    call(&registry, "DeleteFile", gone.clone()).await.unwrap();
    assert_eq!(changes(&seen), [told]);
    assert_eq!(refused(&registry, "DeleteFile", gone).await.0, Code::NotFound);
    assert_eq!(changes(&seen), [], "a refusal is not a change");
    let search = json!({ "root": root, "query": "x" });
    assert_eq!(refused(&registry, "SearchFiles", search).await.0, Code::Unimplemented);
    let none = json!({ "root": { "kind": "ROOT_KIND_TASKS", "id": "nope" } });
    let none = refused(&registry, "ListFiles", none).await;
    assert_eq!(none, (Code::NotFound, "Workspace not found".to_owned()));
}

#[tokio::test]
async fn keeps_artifacts() {
    let dirs = dirs();
    let (registry, seen) = front_with_chats(&dirs).await;
    let root = json!({ "kind": "ROOT_KIND_ARTIFACTS", "id": "r" });
    let create = json!({ "root": root, "name": "My note", "content": "one" });
    let made = call(&registry, "CreateFile", create).await.unwrap()["file"].clone();
    assert_eq!((&made["name"], &made["document"]["repoId"]), (&json!("My note"), &json!("r")));
    let told = events(&seen).pop().unwrap();
    assert_eq!((told.0.as_str(), &told.1["repoId"]), ("artifact-saved", &json!("r")));
    let update = |base: &str| json!({ "root": root, "path": made["path"], "updateMask": "content", "content": "two", "baseRevision": base });
    let saved = call(&registry, "UpdateFile", update("1")).await.unwrap();
    assert_eq!(saved["file"]["revision"], "2");
    assert_eq!(events(&seen), [told]);
    let stale = refused(&registry, "UpdateFile", update("1")).await;
    assert_eq!(stale, (Code::Aborted, "document changed: now at revision 2".to_owned()));
    assert_eq!(events(&seen), [], "a refusal is not a change");
    let first = json!({ "root": root, "path": made["path"], "revision": "1" });
    assert_eq!(call(&registry, "GetFile", first).await.unwrap()["content"], "one");
    // No chat has this record here, but the chat may be on another server.
    let bare = json!({ "root": { "kind": "ROOT_KIND_ARTIFACTS", "name": "c1" }, "path": "note-1" });
    assert_eq!(call(&registry, "GetFile", bare).await, Err(Answer::Decline));
}

#[tokio::test]
async fn runs_kusto_canvases_while_their_chat_may() {
    let dirs = dirs();
    let (registry, seen) = front_with_chats(&dirs).await;
    let root = json!({ "kind": "ROOT_KIND_ARTIFACTS", "id": "r" });
    let canvas = |chat: &str| {
        let text = |text: &str| Json::Str(text.to_owned());
        let content = json!({ "query": "mock: big 2", "clusterUrl": "https://c.kusto.windows.net", "database": "D" });
        let input = [
            ("workspaceId", text("r")),
            ("processId", text(chat)),
            ("type", text("kusto")),
            ("id", text(&format!("of-{chat}"))),
            ("title", text(chat)),
            ("content", text(&content.to_string())),
            ("editor", text("user")),
        ];
        let input = Json::Obj(input.map(|(key, value)| (key.to_owned(), value)).to_vec());
        let store = CanvasStore::new(dirs.data.path().to_str().unwrap());
        store.create_canvas(&input, "2026-01-01T00:00:00.000Z").unwrap();
    };
    for chat in ["c1", "denied", "off", "leaves"] {
        canvas(chat);
    }
    let listed =
        call(&registry, "ListFiles", json!({ "root": root, "canvases": true })).await.unwrap();
    let path_of = |chat: &str| {
        let files = listed["files"].as_array().unwrap();
        files.iter().find(|file| file["name"] == chat).unwrap()["path"].as_str().unwrap().to_owned()
    };
    let run = |path: &str, kusto: Value| json!({ "root": root, "path": path, "kusto": kusto });
    let last = |answer: &Value| {
        let content: Value = serde_json::from_str(answer["content"].as_str().unwrap()).unwrap();
        (content["lastRun"]["status"].clone(), content["lastRun"]["error"].clone())
    };

    let path = path_of("c1");
    let ran = call(&registry, "RunCanvas", run(&path, json!({}))).await.unwrap();
    assert_eq!((&ran["file"]["revision"], last(&ran).0), (&json!("2"), json!("success")));
    let told = events(&seen).pop().unwrap();
    assert_eq!(
        told,
        ("artifact-saved".to_owned(), json!({ "repoId": "r", "artifactId": "of-c1" }))
    );
    let failed = run(&path, json!({ "query": "mock: error: no luck" }));
    let failed = call(&registry, "RunCanvas", failed).await.unwrap();
    assert_eq!(last(&failed), (json!("error"), json!("no luck")));

    let denied = call(&registry, "RunCanvas", run(&path_of("denied"), json!({}))).await.unwrap();
    assert_eq!(last(&denied), (json!("error"), json!("not this tool")));
    let off = refused(&registry, "RunCanvas", run(&path_of("off"), json!({}))).await;
    assert_eq!(off, (Code::FailedPrecondition, "Kusto is turned off".to_owned()));

    events(&seen);
    let left = refused(&registry, "RunCanvas", run(&path_of("leaves"), json!({}))).await;
    assert_eq!(left, (Code::Internal, "Failed to persist run: the chat is gone".to_owned()));
    let store = CanvasStore::new(dirs.data.path().to_str().unwrap());
    let kept = store.get_canvas("r", "of-leaves").unwrap().unwrap();
    assert_eq!(js::get(&kept, "revision"), Some(&Json::Num(1.0)));
    assert!(events(&seen).iter().all(|(name, _)| name != "artifact-saved"));
}
