//! `ExportProject` and `ImportProject` through the proxy, with the projects
//! here and the accounts, plugins and remote servers in a fake Node server.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::sync::{Arc, Mutex};

use common::{Front, NodeAnswer};
use serde_json::{json, Value};

const EXPORT: &str = "ProjectService/ExportProject";
const IMPORT: &str = "ProjectService/ImportProject";
const APP: &str = "https://github.com/acme/app";
const LIB: &str = "https://github.com/acme/lib";

/// What the fake Node server keeps for each project.
#[derive(Default)]
struct Kept {
    logins: BTreeMap<String, String>,
    plugins: BTreeMap<String, String>,
    /// Refuses to save accounts.
    broken: bool,
}

struct Server {
    front: Front,
    data: tempfile::TempDir,
    kept: Arc<Mutex<Kept>>,
}

impl Server {
    /// With the repo `app` checked out, and the account `octo`, the plugin
    /// `lint@tools` and the remote server `Mini` unless it is `bare`.
    async fn start(bare: bool) -> Server {
        let kept = Arc::<Mutex<Kept>>::default();
        let reply = |answer: fn(&mut Kept, Value) -> Value| {
            let kept = Arc::clone(&kept);
            NodeAnswer::reply(move |body| {
                answer(&mut kept.lock().unwrap(), serde_json::from_str(body).unwrap()).to_string()
            })
        };
        let list = move |name: &str, items: Value| {
            let answer = json!({ name: if bare { json!([]) } else { items } }).to_string();
            NodeAnswer::reply(move |_| answer.clone())
        };
        let mini = json!([{ "id": "s1", "label": "Mini", "serverIdentity": "mini-identity" }]);
        let accounts = reply(|kept, _| {
            let bindings = kept.logins.iter().map(|(project, login)| {
                json!({
                    "scope": "ACCOUNT_BINDING_SCOPE_PROJECT", "key": project,
                    "host": "github.com", "login": login,
                })
            });
            let accounts = json!([{ "id": "1", "host": "github.com", "login": "octo" }]);
            json!({ "accounts": accounts, "bindings": bindings.collect::<Vec<_>>() })
        });
        let plugins = reply(|kept, body| {
            let project = body["projectId"].as_str().unwrap_or_default();
            let setting = kept.plugins.get(project).cloned();
            let setting = setting.unwrap_or("EXTENSION_SETTING_UNSPECIFIED".into());
            json!({ "extensions": [{ "id": "plugin:lint@tools", "projectSetting": setting }] })
        });
        let bind = reply(|kept, body| {
            if kept.broken {
                return json!("broken");
            }
            let project = body["scope"]["id"].as_str().unwrap().to_owned();
            assert_eq!(body["scope"]["kind"], "SETTING_SCOPE_KIND_PROJECT");
            match body["values"]["accounts.bindings.github.com"].as_str() {
                Some(login) => kept.logins.insert(project, login.to_owned()),
                None => kept.logins.remove(&project),
            };
            json!({})
        });
        let switch = reply(|kept, body| {
            assert_eq!(body["updateMask"], "projectSetting");
            let project = body["projectId"].as_str().unwrap().to_owned();
            match body["extension"]["projectSetting"].as_str() {
                Some(setting) => kept.plugins.insert(project, setting.to_owned()),
                None => kept.plugins.remove(&project),
            };
            json!({})
        });
        let front = Front::start_answering(
            "PROJECT_SERVICE",
            [
                ("project-rules", json!({ "exclusiveWriter": false, "serverIds": ["s1"] }).into()),
                ("project-clones", json!({ "hostname": "here", "clones": {} }).into()),
                ("ServerService/ListRemoteServers", list("servers", mini)),
                (
                    "SettingService/ListAccounts",
                    if bare { list("accounts", json!([])) } else { accounts },
                ),
                (
                    "ExtensionService/ListExtensions",
                    if bare { list("extensions", json!([])) } else { plugins },
                ),
                ("SettingService/UpdateSettings", bind),
                ("ExtensionService/UpdateExtension", switch),
            ],
        )
        .await;
        let data = tempfile::tempdir().unwrap();
        fs::create_dir(data.path().join("coc")).unwrap();
        front.store("sqlite/open", json!({ "dataDir": data.path().join("coc") })).await;
        let server = Server { front, data, kept };
        fs::create_dir_all(server.data.path().join("app/docs")).unwrap();
        fs::write(server.data.path().join("app/docs/plan.md"), "plan").unwrap();
        fs::create_dir_all(server.data.path().join("notes")).unwrap();
        if !bare {
            let app = json!({ "rootPath": server.path("app"), "name": "app", "remoteUrl": APP });
            server.done("ProjectService/CreateRepo", app).await;
        }
        server
    }

    fn path(&self, name: &str) -> String {
        self.data.path().join(name).to_str().unwrap().to_owned()
    }

    async fn done(&self, method: &str, body: Value) -> Value {
        let answer = self.front.rpc(method, body).await;
        assert!(answer.is_object() && answer.get("code").is_none(), "{method}: {answer}");
        answer
    }

    async fn export(&self, project: &str) -> Value {
        self.done(EXPORT, json!({ "projectId": project })).await
    }

    /// The projects and environments that exist.
    async fn made(&self) -> (Vec<String>, usize) {
        let repos = self.done("ProjectService/ListRepos", json!({ "all": true })).await;
        let ids = repos["repos"].as_array().unwrap().iter().map(|repo| repo["id"].as_str());
        let groups = ids.flatten().filter(|id| id.starts_with("group-")).map(str::to_owned);
        let saved = self.done("ProjectService/ListSavedEnvironments", json!({})).await;
        (groups.collect(), saved["environments"].as_array().map_or(0, Vec::len))
    }
}

fn settings_file() -> Value {
    json!({
        "version": 1,
        "name": "Shop",
        "icon": "rocket",
        "instructions": "Be brief.\nÜse tabs.",
        "threadModel": { "provider": "claude", "model": "m" },
        "usageLimitAutoRetry": false,
        "memberChatsInRepos": true,
        "notifications": { "threads": true },
        "repos": [
            {
                "url": APP, "branch": "dev", "note": "Main", "pinnedFiles": ["docs/plan.md"],
                "sandboxSetup": { "command": "npm ci", "copy": [".env*"] },
            },
            { "url": LIB, "readOnly": true, "sandboxSetup": { "command": "make" } },
            { "name": "Notes", "note": "Ideas" },
        ],
        "environment": {
            "name": "Node",
            "repos": [{ "repoUrl": "github.com/acme/app", "command": "npm test" }],
            "variables": { "B": "2", "A": "1" },
            "secretNames": ["TOKEN"],
        },
        "runPlace": { "server": { "name": "Mini", "identity": "mini-identity" } },
        "accounts": [{ "host": "github.com", "login": "octo" }],
        "plugins": { "lint@tools": false },
    })
}

fn kinds(answer: &Value) -> Vec<(String, String)> {
    let text = |note: &Value, key: &str| note[key].as_str().unwrap_or_default().to_owned();
    let notes = answer["notes"].as_array().into_iter().flatten();
    notes
        .map(|note| {
            let kind = text(note, "kind").replace("PROJECT_CONFIG_NOTE_KIND_", "");
            (kind, text(note, "name"))
        })
        .collect()
}

fn owned(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect()
}

#[tokio::test]
async fn a_file_makes_a_project_whose_export_is_that_file() {
    let server = Server::start(false).await;
    let file = settings_file().to_string();
    let folders = json!({ "Notes": server.path("notes") });

    let ask = json!({ "json": file, "folders": folders, "validateOnly": true });
    let preview = server.done(IMPORT, ask).await;
    assert_eq!(server.made().await, (vec![], 0), "a preview saves nothing");
    assert!(preview.get("project").is_none());
    assert_eq!(kinds(&preview), owned(&[("SECRET", "TOKEN")]));
    let commands: Vec<_> = preview["setupCommands"].as_array().unwrap().iter().collect();
    let commands: Vec<_> = commands.iter().map(|setup| &setup["command"]).collect();
    assert_eq!(commands, ["npm ci", "make", "npm test"]);
    let changed: Vec<_> = preview["changes"].as_array().unwrap().iter().collect();
    let changed: Vec<_> = changed
        .iter()
        .map(|change| change["item"].as_str().or(change["setting"].as_str()).unwrap())
        .collect();
    let plain = [
        "name",
        "icon",
        "instructions",
        "threadModel",
        "usageLimitAutoRetry",
        "memberChatsInRepos",
        "notifications",
        "environment",
        "runPlace",
        APP,
        LIB,
        "Notes",
        "github.com",
        "lint@tools",
    ];
    assert_eq!(changed, plain);

    let made = server.done(IMPORT, json!({ "json": file, "folders": folders })).await;
    assert_eq!(made["changes"], preview["changes"]);
    let project = made["project"]["id"].as_str().unwrap();
    assert_eq!(made["project"]["runServerId"], "s1");
    let environment = made["project"]["savedEnvironmentId"].clone();
    let secret = json!({ "environment": { "id": environment }, "setSecrets": { "TOKEN": "hush" } });
    server.done("ProjectService/UpdateSavedEnvironment", secret).await;

    let exported = server.export(project).await;
    assert_eq!(exported["fileName"], "Shop.project.json");
    assert_eq!(kinds(&exported), owned(&[("FOLDER", "Notes"), ("SECRET", "TOKEN")]));
    let text = exported["json"].as_str().unwrap();
    assert!(!text.contains("hush") && !text.contains(server.data.path().to_str().unwrap()));
    let mut saved: Value = serde_json::from_str(text).unwrap();
    let schema = saved.as_object_mut().unwrap().remove("$schema").unwrap();
    assert!(schema.as_str().unwrap().ends_with("/packages/coc-api/schema/project-config.v1.json"));
    assert_eq!(saved, settings_file());

    // The file changes nothing in the project it came from.
    let again = json!({ "json": text, "projectId": project });
    let again = server.done(IMPORT, again).await;
    assert_eq!((again.get("changes"), again.get("notes")), (None, None), "{again}");
    assert_eq!(server.export(project).await["json"], text);
    assert_eq!(server.made().await, (vec![project.to_owned()], 1));

    // A project like it shares its environment.
    let second = server.done(IMPORT, json!({ "json": text, "folders": folders })).await;
    assert_eq!(second["project"]["savedEnvironmentId"], environment);
    let second = second["project"]["id"].as_str().unwrap();
    assert_eq!(server.export(second).await["json"], text);
}

#[tokio::test]
async fn an_import_into_a_project_keeps_only_the_repos_the_file_leaves_out() {
    let server = Server::start(false).await;
    let folders = json!({ "Notes": server.path("notes") });
    let made = json!({ "json": settings_file().to_string(), "folders": folders });
    let made = server.done(IMPORT, made).await;
    let project = made["project"]["id"].as_str().unwrap();

    let file =
        json!({ "version": 1, "name": "Shop 2", "repos": [{ "url": format!("{LIB}.git") }] });
    let changed = json!({ "json": file.to_string(), "projectId": project });
    let changed = server.done(IMPORT, changed).await;
    let library = &changed["changes"].as_array().unwrap()[9];
    assert_eq!(
        (&library["item"], &library["after"]),
        (&json!(LIB), &json!(json!({ "url": LIB }).to_string()))
    );
    let text = server.export(project).await["json"].as_str().unwrap().to_owned();
    let mut saved: Value = serde_json::from_str(&text).unwrap();
    saved.as_object_mut().unwrap().remove("$schema");
    let mut repos = settings_file()["repos"].take();
    repos[1] = json!({ "url": LIB });
    assert_eq!(saved, json!({ "version": 1, "name": "Shop 2", "repos": repos }));
    let kept = server.kept.lock().unwrap();
    assert!(kept.logins.is_empty() && kept.plugins.is_empty());
}

#[tokio::test]
async fn what_this_computer_lacks_is_said_and_left_out() {
    let server = Server::start(true).await;
    // A checkout without the pinned file.
    let app = json!({ "rootPath": server.path("notes"), "name": "app", "remoteUrl": APP });
    server.done("ProjectService/CreateRepo", app).await;
    let made = server.done(IMPORT, json!({ "json": settings_file().to_string() })).await;
    let lacks = [
        ("PINNED_FILE", "docs/plan.md"),
        ("FOLDER", "Notes"),
        ("SECRET", "TOKEN"),
        ("SERVER", "Mini"),
        ("ACCOUNT", "octo"),
        ("PLUGIN", "lint@tools"),
    ];
    assert_eq!(kinds(&made), owned(&lacks));
    let text = server.export(made["project"]["id"].as_str().unwrap()).await;
    let saved: Value = serde_json::from_str(text["json"].as_str().unwrap()).unwrap();
    for gone in ["runPlace", "accounts", "plugins"] {
        assert!(saved.get(gone).is_none(), "{gone}");
    }
    assert_eq!(saved["repos"].as_array().unwrap().len(), 2);
    // The repo with no checkout here keeps its setup for the sandboxes.
    assert_eq!(saved["repos"][1]["sandboxSetup"]["command"], "make");
}

#[tokio::test]
async fn nothing_stays_of_a_new_project_that_cannot_be_saved() {
    let server = Server::start(false).await;
    let file = settings_file();
    for (body, code) in [
        (json!({ "json": "{" }), "invalid_argument"),
        (json!({ "json": file.to_string(), "projectId": "group-none" }), "not_found"),
        (
            json!({ "json": file.to_string(), "folders": { "Notes": server.path("gone") } }),
            "invalid_argument",
        ),
        (json!({ "json": file.to_string(), "folders": { "Other": "/" } }), "invalid_argument"),
    ] {
        assert_eq!(server.front.rpc(IMPORT, body).await["code"], code);
    }
    assert_eq!(server.front.rpc(EXPORT, json!({})).await["code"], "invalid_argument");
    // The last step but one fails.
    server.kept.lock().unwrap().broken = true;
    let failed = server.front.rpc(IMPORT, json!({ "json": file.to_string() })).await;
    assert_eq!(failed["code"], "internal", "{failed}");
    assert_eq!(server.made().await, (vec![], 0));
}
