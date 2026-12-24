//! What a person sees in the browser. The sign-in and the storage itself are
//! tested by what uses the mock (`core`'s `cloud_storage` and the server's
//! `tests/share_service.rs`).

use mock_onedrive::{MockOneDrive, Person, PERSONAL, WORK};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};

/// Stores a file as `who` and answers the address of a link to it.
async fn share(mock: &MockOneDrive, who: &'static Person, kind: &str, scope: &str) -> String {
    let token = mock.state().access_token(who);
    let drive = format!("{}/v1.0/me/drive", mock.address());
    let upload = Client::new()
        .put(format!("{drive}/special/approot:/a%20%26%20b.txt:/content?@microsoft.graph.conflictBehavior=rename"))
        .header("content-type", kind)
        .bearer_auth(&token)
        .body("<b>text</b>");
    let item: Value = upload.send().await.unwrap().json().await.unwrap();
    let link = Client::new()
        .post(format!("{drive}/items/{}/createLink", item["id"].as_str().unwrap()))
        .bearer_auth(&token)
        .json(&json!({ "type": "view", "scope": scope }));
    let link: Value = link.send().await.unwrap().json().await.unwrap();
    link["link"]["webUrl"].as_str().unwrap().to_owned()
}

async fn get(url: &str) -> (StatusCode, String) {
    let answer = reqwest::get(url).await.unwrap();
    (answer.status(), answer.text().await.unwrap())
}

#[tokio::test]
async fn a_link_for_anyone_shows_the_file() {
    let mock = MockOneDrive::start(0).await.unwrap();
    let link = share(&mock, &PERSONAL, "text/plain", "anonymous").await;
    let (status, page) = get(&link).await;
    assert_eq!(status, 200);
    assert!(page.contains("a &amp; b.txt") && page.contains("/file"), "{page}");
    assert_eq!(get(&format!("{link}/file")).await.1, "<b>text</b>");
    let (_, home) = get(mock.address()).await;
    assert!(home.contains("a &amp; b.txt") && home.contains("anonymous link"), "{home}");
    assert_eq!(get(&format!("{link}x")).await.0, 404);
}

#[tokio::test]
async fn a_link_for_an_organization_asks_who_opens_it() {
    let mock = MockOneDrive::start(0).await.unwrap();
    let link = share(&mock, &WORK, "text/plain", "organization").await;
    assert_eq!(get(&link).await.0, 401);
    assert_eq!(get(&format!("{link}?as=personal")).await.0, 403);
    assert_eq!(get(&format!("{link}?as=work")).await.0, 200);
    assert_eq!(get(&format!("{link}/file")).await.0, 401);
    assert_eq!(get(&format!("{link}/file?as=work")).await.1, "<b>text</b>");
}

#[tokio::test]
async fn a_web_page_is_only_handed_over_as_a_file() {
    let mock = MockOneDrive::start(0).await.unwrap();
    let link = share(&mock, &PERSONAL, "text/html", "anonymous").await;
    assert!(!get(&link).await.1.contains("<iframe"));
    let file = reqwest::get(format!("{link}/file")).await.unwrap();
    let how = file.headers()["content-disposition"].to_str().unwrap();
    assert!(how.starts_with("attachment"), "{how}");
}

#[tokio::test]
async fn a_code_nobody_was_given_does_not_work() {
    let mock = MockOneDrive::start(0).await.unwrap();
    let page = format!("{}/common/oauth2/deviceauth", mock.address());
    assert_eq!(get(&page).await.0, 200);
    let typed = Client::new().post(&page).form(&[("code", "NONE"), ("as", "work")]);
    assert_eq!(typed.send().await.unwrap().status(), 400);
}
