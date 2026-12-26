//! The connected accounts served by the front: the `accounts` store over the
//! internal channel, and the `SettingService` account methods through the
//! proxy. The answers are kept in the snapshots of coc's
//! `rust-front-accounts.conformance.test.ts`.

mod common;

use common::Front;
use serde_json::{json, Value};

fn account(login: &str) -> Value {
    json!({
        "id": login, "provider": "github", "host": "github.com", "login": login,
        "source": "pat", "scopes": ["repo"], "addedAt": "then",
    })
}

async fn start(dir: &tempfile::TempDir) -> Front {
    let front = Front::start("SETTING_SERVICE").await;
    let opened = front.store("accounts/open", json!({ "dataDir": dir.path() })).await;
    assert_eq!(opened, json!({ "result": null }));
    front
}

#[tokio::test]
async fn node_changes_the_accounts_over_the_internal_channel() {
    let dir = tempfile::tempdir().unwrap();
    let front = start(&dir).await;
    let change = |op: Value| json!({ "dataDir": dir.path(), "args": op.to_string() });
    let saved = front
        .store("accounts/change", change(json!({ "op": "save", "account": account("me") })))
        .await;
    assert!(saved["result"].as_str().unwrap().contains(r#""login":"me""#), "{saved}");
    let none =
        front.store("accounts/change", change(json!({ "op": "remove", "id": "none" }))).await;
    assert_eq!(none, json!({ "result": "false" }));

    let file = dir.path().join("accounts.json");
    assert!(std::fs::read_to_string(&file).unwrap().contains(r#""github.com": "me""#));
    for body in [json!({}), json!({ "dataDir": dir.path(), "args": "{" })] {
        assert_eq!(front.store("accounts/change", body).await["error"]["code"], "invalid_argument");
    }
    std::fs::write(&file, "{").unwrap();
    let refused =
        front.store("accounts/change", change(json!({ "op": "remove", "id": "me" }))).await;
    assert_eq!(refused["error"]["code"], "internal");
    assert!(refused["error"]["message"].as_str().unwrap().contains("is damaged"), "{refused}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn the_list_is_answered_here_and_node_hears_of_changes() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("accounts.json");
    let front = Front::start("SETTING_SERVICE").await;
    front.store("accounts/open", json!({ "dataDir": dir.path() })).await;
    front.node_got();
    assert_eq!(front.rpc("SettingService/ListAccounts", json!({})).await, json!({}));

    let stored = json!({
        "version": 1, "accounts": [account("me"), account("you")],
        "defaults": { "github.com": "me" },
    });
    std::fs::write(&file, stored.to_string()).unwrap();
    let listed = front.rpc("SettingService/ListAccounts", json!({})).await;
    assert_eq!(listed["accounts"][0]["isDefault"], true);
    assert_eq!(listed["accounts"][1]["login"], "you");
    assert!(front.node_got().is_empty());

    let update =
        |id: &str| json!({ "account": { "id": id, "isDefault": true }, "updateMask": "isDefault" });
    assert_eq!(
        front.rpc("SettingService/UpdateAccount", update("you")).await["account"]["isDefault"],
        true
    );
    let changed = ("/__coc_internal/v1/event/accounts-changed".to_owned(), "{}".to_owned());
    assert_eq!(front.node_got(), [changed]);
    let gone = front.rpc("SettingService/UpdateAccount", update("none")).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "Unknown account" }));
}

#[tokio::test]
async fn an_unknown_sign_in_is_an_error_here() {
    let dir = tempfile::tempdir().unwrap();
    let front = start(&dir).await;
    for method in ["GetAccountSignIn", "DeleteAccountSignIn"] {
        let refused = front.rpc(&format!("SettingService/{method}"), json!({ "id": "x" })).await;
        assert_eq!(refused, json!({ "code": "not_found", "message": "Unknown sign-in" }));
    }
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn a_damaged_file_is_an_error_here_and_node_hears_of_damage_and_repair() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("accounts.json");
    let front = start(&dir).await;
    let changed = ("/__coc_internal/v1/event/accounts-changed".to_owned(), "{}".to_owned());

    std::fs::write(&file, "{").unwrap();
    let requests = [
        ("ListAccounts", json!({})),
        ("ListAccounts", json!({ "verify": true })),
        (
            "UpdateAccount",
            json!({ "account": { "id": "me", "isDefault": true }, "updateMask": "isDefault" }),
        ),
        ("CreateAccount", json!({ "githubToken": { "token": "ghp_x" } })),
        ("DeleteAccount", json!({ "id": "me" })),
        ("CheckAccountAccess", json!({ "id": "me" })),
    ];
    for (method, request) in requests {
        let refused = front.rpc(&format!("SettingService/{method}"), request).await;
        assert_eq!(refused["code"], "internal", "{method}: {refused}");
        assert!(refused["message"].as_str().unwrap().contains("is damaged"), "{method}: {refused}");
    }
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
    // Told once, not for every refused call.
    assert_eq!(front.node_got(), std::slice::from_ref(&changed));

    std::fs::remove_file(&file).unwrap();
    for _ in 0..2 {
        assert_eq!(front.rpc("SettingService/ListAccounts", json!({})).await, json!({}));
    }
    assert_eq!(front.node_got(), [changed]);
}

#[tokio::test]
async fn an_entry_that_cannot_be_read_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let front = start(&dir).await;
    let file = json!({ "accounts": [], "rules": [{ "pattern": 5 }] });
    std::fs::write(dir.path().join("accounts.json"), file.to_string()).unwrap();
    let refused = front.rpc("SettingService/ListAccounts", json!({})).await;
    assert_eq!(refused["message"], "accounts.json has an entry that can't be read", "{refused}");
}

#[tokio::test]
async fn account_methods_say_when_the_store_is_not_open() {
    let front = Front::start("SETTING_SERVICE").await;
    for (method, request) in [
        ("ListAccounts", json!({})),
        ("CreateAccount", json!({ "githubToken": { "token": "ghp_x" } })),
        ("CreateAccount", json!({ "githubSignIn": {} })),
        ("CreateAccount", json!({ "githubCliImport": {} })),
        ("CheckAccountAccess", json!({ "id": "me" })),
        (
            "UpdateAccount",
            json!({ "account": { "id": "me", "isDefault": true }, "updateMask": "isDefault" }),
        ),
        ("DeleteAccount", json!({ "id": "me" })),
    ] {
        let answer = front.rpc(&format!("SettingService/{method}"), request).await;
        assert_eq!(answer["code"], "unavailable", "{method}: {answer}");
    }
}
