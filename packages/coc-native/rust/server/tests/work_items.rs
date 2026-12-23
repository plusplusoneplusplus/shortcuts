//! `WorkItemService` through the proxy with a fake Node server. The
//! answers' bytes are compared with Node's in coc's
//! `rust-front-services.conformance.test.ts`.

mod common;

use serde_json::json;

use common::{Front, NodeAnswer};

const DATA_DIR: &str = "/__coc_internal/v1/query/data-dir";
const LIST: &str = "WorkItemService/ListWorkItems";

/// A front whose Node server keeps its data in `data_dir`.
async fn front(data_dir: &str) -> Front {
    let answer = NodeAnswer::from(json!({ "dataDir": data_dir }));
    Front::start_answering("WORK_ITEM_SERVICE", [("data-dir", answer)]).await
}

#[tokio::test]
async fn lists_and_gets_the_lines_as_they_are_now() {
    let dir = tempfile::tempdir().unwrap();
    let front = front(dir.path().to_str().unwrap()).await;
    let mine = json!({ "repoId": "my_work" });
    // No notes yet.
    assert_eq!(front.rpc(LIST, mine.clone()).await, json!({}));

    let notes = dir.path().join("repos").join("my_work").join("notes");
    std::fs::create_dir_all(&notes).unwrap();
    let text = "## Synced 2026-08-12\n- [ ] Ship it @due(2026-08-19) #a\n- [x] Done one\n";
    std::fs::write(notes.join("Action Items.md"), text).unwrap();
    let listed = front.rpc(LIST, mine).await;
    assert_eq!(listed["total"], 2);
    let first = &listed["workItems"][0];
    assert_eq!((&first["title"], &first["due"]), (&json!("Ship it"), &json!("2026-08-19")));
    assert_eq!(first["createdAt"], "2026-08-12T00:00:00Z");
    assert_eq!(listed["workItems"][1]["status"], "WORK_ITEM_STATUS_DONE");

    let one = json!({ "repoId": "my_work", "id": first["id"] });
    assert_eq!(&front.rpc("WorkItemService/GetWorkItem", one).await["workItem"], first);
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, [DATA_DIR], "asked once, and nothing was proxied");
}

#[tokio::test]
async fn writes_the_lines_itself() {
    let dir = tempfile::tempdir().unwrap();
    let front = front(dir.path().to_str().unwrap()).await;
    let create = json!({ "repoId": "my_work", "title": " Ship it " });
    let made = front.rpc("WorkItemService/CreateWorkItem", create).await;
    assert_eq!(made["workItem"]["title"], "Ship it");
    let update = |item: serde_json::Value, mask: &str| {
        let request = json!({ "repoId": "my_work", "workItem": item, "updateMask": mask });
        front.rpc("WorkItemService/UpdateWorkItem", request)
    };
    let done = json!({
        "id": made["workItem"]["id"], "status": "WORK_ITEM_STATUS_DONE", "due": "2026-08-19",
    });
    assert_eq!(update(done, "status,due").await, json!({}));
    let file = dir.path().join("repos/my_work/notes/Action Items.md");
    let text = std::fs::read_to_string(&file).unwrap();
    assert!(text.contains("- [x] Ship it @due(2026-08-19)"), "{text}");
    assert_eq!(update(json!({ "archived": true }), "archived").await["archivedCount"], 1);
    assert!(std::fs::read_to_string(&file).unwrap().contains("## Archive"));
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, [DATA_DIR], "nothing was proxied");
}

#[tokio::test]
async fn node_answers_what_has_no_data_directory() {
    let front = front("").await;
    assert_eq!(front.rpc(LIST, json!({ "repoId": "my_work" })).await, "node");
    front.node_got();
    let create = json!({ "repoId": "my_work", "title": "x" });
    assert_eq!(front.rpc("WorkItemService/CreateWorkItem", create).await, "node");
    let paths: Vec<_> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert_eq!(paths, [DATA_DIR, "/rpc/coc.v1.WorkItemService/CreateWorkItem"]);
}
