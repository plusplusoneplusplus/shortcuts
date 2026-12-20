//! Ports of `workitems-service.test.ts` and `ado-work-items-adapter.test.ts`
//! (the `getWorkItemTrackingApi` mocks become the fixture's WIT routes).

use serde_json::{json, Value};

use super::tests::*;
use super::AdoWorkItems;
use crate::providers::service::WorkItemsService;
use crate::providers::types::*;

fn service(f: &Fixture) -> AdoWorkItems {
    AdoWorkItems::new(&f.base, "tok".into()).unwrap()
}

fn mock_item() -> Value {
    json!({
        "id": 100,
        "fields": {
            "System.Title": "Fix memory leak", "System.WorkItemType": "Bug", "System.State": "Active",
            "System.CreatedBy": { "id": "user-1", "displayName": "Alice", "uniqueName": "alice@example.com" },
            "System.AssignedTo": { "id": "user-2", "displayName": "Bob", "uniqueName": "bob@example.com" },
            "System.Description": "<p>Memory leak description</p>",
            "Microsoft.VSTS.Common.Priority": 1,
            "System.CreatedDate": "2024-01-01T00:00:00Z", "System.ChangedDate": "2024-01-02T00:00:00Z",
            "System.TeamProject": "MyProject",
        },
        "_links": { "html": { "href": "https://dev.azure.com/org/proj/_workitems/100" } },
    })
}

fn comment_list() -> Value {
    json!({ "totalCount": 1, "comments": [{
        "id": 5, "createdBy": { "id": "user-1", "displayName": "Alice", "uniqueName": "alice@example.com" },
        "text": "This is a comment", "createdDate": "2024-01-01T10:00:00Z",
        "modifiedDate": "2024-01-01T11:00:00Z", "url": "https://comment.url",
    }] })
}

fn items(n: usize) -> Reply {
    ok(json!({ "count": n, "value": (0..n).map(|_| mock_item()).collect::<Vec<_>>() }))
}

#[tokio::test]
async fn get_work_item_maps_the_canonical_fields() {
    let f = fixture();
    f.route("wit.getWorkItem", vec![ok(mock_item())]);
    let wi = service(&f).get_work_item(&id(100), Some("MyProject")).await.unwrap();
    assert_eq!(wi.id, id(100));
    assert_eq!(
        (wi.title.as_str(), wi.kind.as_str(), wi.state.as_str()),
        ("Fix memory leak", "Bug", "Active")
    );
    assert_eq!(wi.author.id, "user-1");
    assert_eq!(wi.author.email.as_deref(), Some("alice@example.com"));
    assert_eq!(wi.assignees.len(), 1);
    assert_eq!(wi.assignees[0].id, "user-2");
    assert_eq!(wi.description, "<p>Memory leak description</p>");
    assert_eq!(wi.priority, Some(1));
    assert_eq!(wi.project_id.as_deref(), Some("MyProject"));
    assert_eq!(wi.url, "https://dev.azure.com/org/proj/_workitems/100");
    assert_eq!(wi.raw, Some(mock_item()));
    assert!(f.call("wit.getWorkItem").url.contains("MyProject"));
}

#[tokio::test]
async fn get_work_item_wraps_client_errors() {
    let f = fixture();
    f.route("wit.getWorkItem", vec![status(500, "boom")]);
    let err = service(&f).get_work_item(&id(99), Some("P")).await.unwrap_err();
    assert!(err.message().starts_with("Failed to get work item 99"), "{err:?}");
    // typed-rest-client yields null for a 404, which the mapper then dereferences.
    f.route("wit.getWorkItem", vec![status(404, "not found")]);
    assert!(service(&f).get_work_item(&id(99), Some("P")).await.is_err());
}

#[tokio::test]
async fn get_work_items_maps_and_requests_numeric_ids() {
    let f = fixture();
    f.route("wit.getWorkItems", vec![items(2)]);
    let got = service(&f).get_work_items(&[id(100), Id::Str("101".into())], None).await.unwrap();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].title, "Fix memory leak");
    assert_eq!(f.call("wit.getWorkItems").query("ids").as_deref(), Some("100,101"));
}

#[tokio::test]
async fn get_work_items_over_200_fails_without_a_request() {
    let f = fixture();
    let ids: Vec<Id> = (1..=201).map(id).collect();
    let err = service(&f).get_work_items(&ids, None).await.unwrap_err();
    assert!(err.message().contains("Cannot fetch more than 200"), "{err:?}");
    assert!(f.calls("wit.getWorkItems").is_empty());
}

#[tokio::test]
async fn create_work_item_builds_the_patch_document() {
    let f = fixture();
    f.route("wit.createWorkItem", vec![ok(mock_item())]);
    let input = CreateWorkItemInput {
        title: "Fix bug".into(),
        description: Some("desc".into()),
        priority: Some(2),
        ..Default::default()
    };
    let created = service(&f).create_work_item("MyProject", "Bug", &input).await.unwrap();
    assert_eq!(created.id, id(100));
    let call = f.call("wit.createWorkItem");
    assert_eq!(
        call.body,
        json!([
            { "op": "add", "path": "/fields/System.Title", "value": "Fix bug" },
            { "op": "add", "path": "/fields/System.Description", "value": "desc" },
            { "op": "add", "path": "/fields/Microsoft.VSTS.Common.Priority", "value": 2 },
        ])
    );
    assert!(call.url.contains("MyProject") && call.url.contains("Bug"), "{}", call.url);

    f.route("wit.createWorkItem", vec![status(403, "403")]);
    let err = service(&f).create_work_item("P", "Task", &input).await.unwrap_err();
    assert!(err.message().starts_with("Failed to create Task in P"), "{err:?}");
}

#[tokio::test]
async fn update_work_item_builds_the_patch_document() {
    let f = fixture();
    f.route("wit.updateWorkItem", vec![ok(mock_item())]);
    let update = UpdateWorkItemInput {
        title: Some("Updated".into()),
        state: Some("Resolved".into()),
        priority: Some(3),
        ..Default::default()
    };
    service(&f).update_work_item(&id(100), &update, Some("MyProject")).await.unwrap();
    let call = f.call("wit.updateWorkItem");
    assert_eq!(
        call.body,
        json!([
            { "op": "add", "path": "/fields/System.Title", "value": "Updated" },
            { "op": "add", "path": "/fields/System.State", "value": "Resolved" },
            { "op": "add", "path": "/fields/Microsoft.VSTS.Common.Priority", "value": 3 },
        ])
    );
    assert!(call.url.contains("/100"), "{}", call.url);

    f.route("wit.updateWorkItem", vec![status(409, "conflict")]);
    let err = service(&f).update_work_item(&id(42), &update, None).await.unwrap_err();
    assert!(err.message().starts_with("Failed to update work item 42"), "{err:?}");
}

#[tokio::test]
async fn search_returns_nothing_when_wiql_finds_no_work_items() {
    let f = fixture();
    f.route("wit.queryByWiql", vec![ok(json!({ "workItems": [] }))]);
    assert!(service(&f)
        .search_work_items("SELECT * FROM WorkItems", None, None)
        .await
        .unwrap()
        .is_empty());
    assert!(f.calls("wit.getWorkItems").is_empty());
}

#[tokio::test]
async fn search_fetches_the_ids_wiql_returned() {
    let f = fixture();
    f.route("wit.queryByWiql", vec![ok(json!({ "workItems": [{ "id": 100 }, { "id": 101 }] }))]);
    f.route("wit.getWorkItems", vec![items(2)]);
    let got = service(&f)
        .search_work_items("SELECT [System.Id] FROM WorkItems", Some("MyProject"), Some(10))
        .await
        .unwrap();
    assert_eq!(got.len(), 2);
    let wiql = f.call("wit.queryByWiql");
    assert_eq!(wiql.body, json!({ "query": "SELECT [System.Id] FROM WorkItems" }));
    assert_eq!(wiql.query("$top").as_deref(), Some("10"));
    assert!(wiql.url.contains("MyProject"), "{}", wiql.url);
    assert_eq!(f.call("wit.getWorkItems").query("ids").as_deref(), Some("100,101"));
}

#[tokio::test]
async fn search_without_a_project_sends_no_team_context() {
    let f = fixture();
    f.route("wit.queryByWiql", vec![ok(json!({ "workItems": [] }))]);
    service(&f).search_work_items("SELECT [System.Id] FROM WorkItems", None, None).await.unwrap();
    let wiql = f.call("wit.queryByWiql");
    assert_eq!(wiql.query("$top"), None);
    assert!(!wiql.url.contains("MyProject"));
}

#[tokio::test]
async fn search_chunks_ids_into_groups_of_200() {
    let f = fixture();
    let refs: Vec<Value> = (1..=250).map(|id| json!({ "id": id })).collect();
    f.route("wit.queryByWiql", vec![ok(json!({ "workItems": refs }))]);
    f.route("wit.getWorkItems", vec![ok(json!({ "count": 0, "value": [] }))]);
    service(&f).search_work_items("SELECT * FROM WorkItems", None, None).await.unwrap();
    let calls = f.calls("wit.getWorkItems");
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].query("ids").unwrap().split(',').count(), 200);
    assert_eq!(calls[1].query("ids").unwrap().split(',').count(), 50);
}

#[tokio::test]
async fn search_wraps_wiql_errors() {
    let f = fixture();
    f.route("wit.queryByWiql", vec![status(400, "syntax error")]);
    let err = service(&f).search_work_items("BAD QUERY", None, None).await.unwrap_err();
    assert!(err.message().starts_with("Failed to execute WIQL query"), "{err:?}");
}

#[tokio::test]
async fn get_comments_maps_canonical_comments() {
    let f = fixture();
    f.route("wit.getComments", vec![ok(comment_list())]);
    let comments = service(&f).get_comments(&id(100), Some("MyProject")).await.unwrap();
    assert_eq!(comments.len(), 1);
    let c = &comments[0];
    assert_eq!(c.id, id(5));
    assert_eq!(c.body, "This is a comment");
    assert_eq!(c.author.email.as_deref(), Some("alice@example.com"));
    assert_eq!(c.url.as_deref(), Some("https://comment.url"));
    assert!(f.call("wit.getComments").url.contains("MyProject"));

    f.route("wit.getComments", vec![status(403, "denied")]);
    let err = service(&f).get_comments(&id(42), Some("Proj")).await.unwrap_err();
    assert!(err.message().starts_with("Failed to get comments for work item 42"), "{err:?}");
}

#[tokio::test]
async fn add_comment_sends_text_and_maps_the_reply() {
    let f = fixture();
    f.route("wit.addComment", vec![ok(comment_list()["comments"][0].clone())]);
    let comment =
        service(&f).add_comment(&id(100), "New comment", Some("MyProject")).await.unwrap();
    assert_eq!((comment.id, comment.body.as_str()), (id(5), "This is a comment"));
    let call = f.call("wit.addComment");
    assert_eq!(call.body, json!({ "text": "New comment" }));
    assert!(call.url.contains("MyProject") && call.url.contains("/100"), "{}", call.url);

    f.route("wit.addComment", vec![status(429, "rate limited")]);
    let err = service(&f).add_comment(&id(42), "text", Some("Proj")).await.unwrap_err();
    assert!(err.message().starts_with("Failed to add comment to work item 42"), "{err:?}");
}

#[tokio::test]
async fn client_acquisition_failures_are_wrapped() {
    let service = AdoWorkItems::new("http://127.0.0.1:1", "tok".into()).unwrap();
    let err = service.get_work_item(&id(1), None).await.unwrap_err();
    assert!(err.message().contains("Failed to get WorkItemTracking API client"), "{err:?}");
}
