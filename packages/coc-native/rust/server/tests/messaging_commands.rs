//! The commands typed in a chat app. coc's `messaging-commands-parity.test.ts`
//! gave every command of `fixtures/messaging-commands.json` to Node's
//! functions and wrote down the reply and what was chosen. No chat app and no
//! remote server is reached.
//!
//! The repo that isn't there has a drive in its path: without one, Windows takes
//! it for a folder in WSL.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard};

use crate::common;
use crate::common::{node_answering, NodeAnswer};
use async_trait::async_trait;
use coc_native_core::connector::commands::{parse_command, Platform};
use coc_native_core::messaging::status::{Compaction, ProviderQuota, QuotaWindow};
use coc_native_core::messaging::topics::{RemoteRepo, RemoteServer, Topic};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::agent_catalog::AgentCatalog;
use coc_server::chat_database::ChatDatabase;
use coc_server::messaging_commands::{
    Commands, CompactFailure, CompactTarget, OwnSources, RemoteFailure, Request, Selection,
    Sources, Style,
};
use coc_server::question_relay::{Origin, Place};
use coc_server::task_queues::TaskQueues;
use serde_json::json;

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn string(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

fn number(value: &Js) -> Option<f64> {
    match value {
        Js::Num(n) => Some(*n),
        _ => None,
    }
}

/// The made-up server the commands look at.
#[derive(Default)]
struct World {
    now: Js,
    values: BTreeMap<String, Js>,
    compacted: Js,
}

struct Shared(Mutex<World>);

impl Shared {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }

    fn value(&self, key: &str) -> Js {
        self.world().values.get(key).cloned().unwrap_or(Js::Null)
    }
}

/// The topic of a remote chat, by the names of its fields.
fn remote_topic(chat: &Js) -> Topic {
    let own = |key: &str| Some(string(&chat.prop(key))).filter(|text| !text.is_empty());
    let time =
        |key: &str| own(key).map(|text| coc_native_core::repos::pr_review_state::date_parse(&text));
    Topic {
        id: string(&chat.prop("id")),
        status: own("status"),
        title: own("title"),
        activity: time("lastEventAt"),
        created: time("startTime"),
        ..Topic::default()
    }
}

#[async_trait]
impl Sources for Shared {
    fn data_dir(&self) -> Option<PathBuf> {
        None
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        Ok(list(&self.value("workspaces")))
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        Ok(list(&self.value("chats")).into_iter().find(|chat| chat.prop("id") == Js::str(id)))
    }

    async fn recent_chats(&self, now: f64, offset: usize, limit: usize) -> Result<Vec<Js>, String> {
        assert_eq!(Js::Num(now), self.world().now);
        Ok(list(&self.value("chats")).into_iter().skip(offset).take(limit).collect())
    }

    fn tasks(&self) -> Vec<Js> {
        list(&self.value("tasks"))
    }

    async fn quota(&self) -> Result<Vec<ProviderQuota>, String> {
        let Js::Arr(providers) = self.value("quota") else { return Err("unreadable".into()) };
        let window = |window: &Js| QuotaWindow {
            kind: string(&window.prop("kind")),
            unlimited: window.prop("unlimited").truthy(),
            remaining: number(&window.prop("remaining")),
            reset_date: Some(string(&window.prop("resetDate"))).filter(|date| !date.is_empty()),
        };
        let provider = |provider: &Js| ProviderQuota {
            id: string(&provider.prop("id")),
            failed: provider.prop("failed").truthy(),
            windows: list(&provider.prop("windows")).iter().map(window).collect(),
        };
        Ok(providers.iter().map(provider).collect())
    }

    async fn remotes(&self) -> Result<(Vec<RemoteServer>, Vec<RemoteRepo>), String> {
        let remotes = self.value("remotes");
        if remotes == Js::Null {
            return Err("unreadable".into());
        }
        let server = |server: &Js| RemoteServer {
            id: string(&server.prop("id")),
            name: string(&server.prop("name")),
            kind: string(&server.prop("kind")),
            online: server.prop("online").truthy(),
        };
        let repo = |repo: &Js| RemoteRepo {
            server_id: string(&repo.prop("serverId")),
            workspace_id: string(&repo.prop("workspaceId")),
            name: string(&repo.prop("name")),
            online: repo.prop("online").truthy(),
            ..RemoteRepo::default()
        };
        let servers = list(&remotes.prop("servers")).iter().map(server).collect();
        Ok((servers, list(&remotes.prop("repos")).iter().map(repo).collect()))
    }

    async fn remote_topics(
        &self,
        server_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<Topic>, RemoteFailure> {
        match self.value("remoteChats").prop(&format!("{server_id}/{workspace_id}")) {
            Js::Arr(chats) => Ok(chats.iter().map(remote_topic).collect()),
            Js::Str(_) => Err(RemoteFailure::Offline),
            _ => Err(RemoteFailure::Failed("http://private".into())),
        }
    }

    async fn compact(
        &self,
        chat_id: &str,
        instructions: &str,
        origin: Option<&Origin>,
    ) -> Result<Compaction, CompactFailure> {
        let origin = origin.map_or(Js::Null, |origin| {
            Js::obj(vec![
                ("connector", Js::str(&*origin.platform)),
                ("chatKey", Js::str(&*origin.place.chat_key)),
                ("threadId", Js::opt_str(origin.place.thread_id.as_deref())),
            ])
        });
        self.world().compacted = Js::obj(vec![
            ("chat", Js::str(chat_id)),
            ("instructions", Js::str(instructions)),
            ("origin", origin),
        ]);
        let outcome = self.value("compact");
        match &*string(&outcome.prop("refused")) {
            "busy" => return Err(CompactFailure::Busy),
            "unsupported" => return Err(CompactFailure::Unsupported),
            "noSession" => return Err(CompactFailure::NoSession),
            "" => {}
            _ => return Err(CompactFailure::Failed("secret detail".into())),
        }
        let count = |key: &str| number(&outcome.prop(key));
        Ok(match &*string(&outcome.prop("queued")) {
            "" => Compaction::Done(count("before").zip(count("after"))),
            state => Compaction::Queued(state == "running"),
        })
    }
}

/// The repo, and the topic of each repo in the order they were first chosen.
type Choice = (Option<String>, Vec<(String, Option<String>)>);

#[derive(Default)]
struct Chosen(Mutex<Choice>);

impl Chosen {
    fn to_js(&self) -> Js {
        let (repo, topics) = &*self.0.lock().unwrap();
        let null = |id: &Option<String>| id.as_deref().map_or(Js::Null, Js::str);
        let topics = topics.iter().map(|(repo, topic)| (&**repo, null(topic))).collect();
        Js::obj(vec![("repo", null(repo)), ("topics", Js::obj(topics))])
    }
}

impl Selection for Chosen {
    fn repo(&self) -> Option<String> {
        self.0.lock().unwrap().0.clone()
    }

    fn select_repo(&self, workspace_id: &str) -> Result<(), String> {
        self.0.lock().unwrap().0 = Some(workspace_id.into());
        Ok(())
    }

    fn topic(&self, workspace_id: &str) -> Option<String> {
        let chosen = self.0.lock().unwrap();
        chosen.1.iter().find(|(repo, _)| repo == workspace_id)?.1.clone()
    }

    fn select_topic(&self, workspace_id: &str, chat_id: Option<&str>) -> Result<(), String> {
        let topics = &mut self.0.lock().unwrap().1;
        let chat_id = chat_id.map(str::to_owned);
        match topics.iter_mut().find(|(repo, _)| repo == workspace_id) {
            Some((_, topic)) => *topic = chat_id,
            None => topics.push((workspace_id.into(), chat_id)),
        }
        Ok(())
    }
}

#[tokio::test]
async fn replies_are_those_of_node() {
    let script = Js::parse(include_str!("fixtures/messaging-commands.json")).unwrap();
    let world = Arc::new(Shared(Mutex::new(World { now: script.prop("now"), ..World::default() })));
    // One per bridge.
    let bridges = [Commands::new(world.clone()), Commands::new(world.clone())];
    let chosen = Chosen::default();
    let steps = list(&script.prop("steps"));
    assert!(steps.len() > 150);
    for entry in steps {
        let step = entry.prop("step");
        if let Some(changes) = step.get("world") {
            for (key, value) in changes.js_entries() {
                world.world().values.insert(key.clone(), value.clone());
            }
            continue;
        }
        let say = string(&step.prop("say"));
        let (platform, style, commands) = match &*string(&step.prop("app")) {
            "teams" => (Platform::Teams, Style::TEAMS, &bridges[0]),
            _ => (Platform::WhatsApp, Style::WHATSAPP, &bridges[1]),
        };
        let optional = |value: Js| Some(string(&value)).filter(|text| !text.is_empty());
        let compact_target = step.get("target").map(|target| CompactTarget {
            chat_id: string(&target.prop("chat")),
            workspace_id: optional(target.prop("workspace")),
        });
        let origin = step.get("origin").map(|origin| Origin {
            platform: string(&origin.prop("connector")),
            place: Place {
                chat_key: string(&origin.prop("chatKey")),
                thread_id: optional(origin.prop("threadId")),
            },
        });
        world.world().compacted = Js::Null;
        let request = Request {
            style,
            chat_key: &string(&step.prop("chat")),
            selection: &chosen,
            compact_target,
            origin,
            now: number(&script.prop("now")).unwrap(),
        };
        let reply = commands.reply(&parse_command(&say, Some(platform), false), &request).await;
        let outcome = Js::obj(vec![
            ("reply", Js::Str(reply.unwrap())),
            ("chosen", chosen.to_js()),
            ("compacted", world.world().compacted.clone()),
        ]);
        assert_eq!(outcome.to_json(), entry.prop("outcome").to_json(), "{}", step.to_json());
    }
}

/// One server with a real chat database, and Node beside it.
struct Server {
    commands: Commands,
    chosen: Chosen,
    seen: common::Seen,
    data_dir: tempfile::TempDir,
}

const NOW: f64 = 1_780_000_000_000.0;

impl Server {
    async fn start(
        workspaces: &[serde_json::Value],
        chats: Vec<serde_json::Value>,
        answers: impl IntoIterator<Item = (&'static str, NodeAnswer)>,
    ) -> Server {
        let data_dir = tempfile::tempdir().unwrap();
        let database = ChatDatabase::default();
        database.open(data_dir.path().to_str().unwrap()).unwrap();
        let workspaces: Vec<String> = workspaces.iter().map(ToString::to_string).collect();
        let stored = database.transaction(move |database| {
            for workspace in &workspaces {
                register_workspace_json(database, workspace)?;
            }
            for chat in &chats {
                insert_process_json(database, &chat.to_string(), "[]")?;
            }
            Ok(())
        });
        stored.await.unwrap();
        let (node, seen) = node_answering(answers).await;
        let sources = OwnSources {
            queues: TaskQueues::new(database.clone()),
            chats: database,
            catalog: AgentCatalog::default(),
            node,
            remotes: None,
        };
        let commands = Commands::new(Arc::new(sources));
        Server { commands, chosen: Chosen::default(), seen, data_dir }
    }

    async fn say(&self, text: &str) -> String {
        let command = parse_command(text, Some(Platform::WhatsApp), false);
        let origin = Origin {
            platform: "whatsapp".into(),
            place: Place { chat_key: "1@g.us".into(), thread_id: None },
        };
        let request = Request {
            style: Style::WHATSAPP,
            chat_key: "1@g.us",
            selection: &self.chosen,
            compact_target: None,
            origin: Some(origin),
            now: NOW,
        };
        self.commands.reply(&command, &request).await.unwrap()
    }
}

fn chat(id: &str, minutes_ago: u32, more: serde_json::Value) -> serde_json::Value {
    let at = coc_native_core::schedules::iso_from_ms(NOW - f64::from(minutes_ago) * 60_000.0);
    let mut chat = json!({
        "id": id, "type": "chat", "status": "completed", "promptPreview": "", "title": id,
        "startTime": at.unwrap(), "metadata": { "workspaceId": "w1" },
    });
    chat.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    chat
}

#[tokio::test]
async fn a_pinned_topic_is_found_behind_many_newer_ones() {
    let mut chats: Vec<_> = (1..=230).map(|n| chat(&format!("t{n}"), n, json!({}))).collect();
    chats[219]["pinnedAt"] = json!("2026-01-01T00:00:00.000Z");
    let answers = [("messaging-compact", json!({ "outcome": "running" }).into())];
    let workspace = json!({ "id": "w1", "name": "Alpha", "rootPath": "/alpha" });
    let server = Server::start(&[workspace], chats, answers).await;
    let topics = server.say("list topics -v").await;
    let ids: Vec<_> =
        topics.lines().filter_map(|line| line.rsplit_once(" · w1/")).map(|(_, id)| id).collect();
    assert_eq!(ids, ["t220", "t1", "t2", "t3", "t4"], "{topics}");

    assert_eq!(server.say("select topic 1").await, "✅ Selected topic: t220");
    let reply = server.say("compact be brief").await;
    assert!(reply.starts_with("🗜️ Compaction already running for \"t220\""), "{reply}");
    let seen = server.seen.lock().unwrap();
    let [(path, body)] = &seen[..] else { panic!("{seen:?}") };
    assert!(path.ends_with("/query/messaging-compact"));
    let asked: serde_json::Value = serde_json::from_str(body).unwrap();
    let origin = json!({ "connector": "whatsapp", "chatKey": "1@g.us" });
    let expected = json!({ "chatId": "t220", "instructions": "be brief", "origin": origin });
    assert_eq!(asked, expected);
}

#[tokio::test]
async fn node_reads_the_remote_servers() {
    let chats = |body: &str| {
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(body, json!({ "serverId": "s", "workspaceId": "r", "limit": 10 }));
        json!({ "result": { "chats": [{ "id": "c", "title": "Far away" }] } }).to_string()
    };
    let answers = [
        ("messaging-remotes", server_list()),
        ("messaging-remote-chats", NodeAnswer::reply(chats)),
    ];
    let server = Server::start(&[], Vec::new(), answers).await;
    let listed = server.say("list remotes").await;
    assert_eq!(listed, "Remote servers\n1. devbox (ssh) — online\n   1.1 far");
    let topics = server.say("list topics 1.1").await;
    assert!(topics.contains("Far away"), "{topics}");

    let answers =
        [("messaging-remotes", server_list()), ("messaging-remote-chats", json!("offline").into())];
    let server = Server::start(&[], Vec::new(), answers).await;
    assert_eq!(server.say("list topics far@devbox").await, "devbox is offline.");
    // Node gives no answer to these.
    let server = Server::start(&[], Vec::new(), []).await;
    let reply = server.say("list remotes").await;
    assert_eq!(reply, "Could not list remote servers. Please try again later.");
    assert_eq!(server.say("quota").await, "Quota data is unavailable.");
}

fn server_list() -> NodeAnswer {
    json!({
        "servers": [{ "id": "s", "name": "devbox", "kind": "ssh", "online": true }],
        "repos": [{ "serverId": "s", "workspaceId": "r", "name": "far", "online": true }],
    })
    .into()
}

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"])
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[tokio::test]
async fn git_status_counts_the_changes_of_every_local_repo() {
    let folder = tempfile::tempdir().unwrap();
    let root = |name: &str| folder.path().join(name).to_str().unwrap().to_owned();
    for name in ["ahead", "clean", "plain", "conflict"] {
        fs::create_dir(root(name)).unwrap();
    }
    let ahead = folder.path().join("ahead");
    git(&ahead, &["init", "-q", "-b", "main"]);
    fs::write(ahead.join("tracked"), "one\n").unwrap();
    git(&ahead, &["add", "."]);
    git(&ahead, &["commit", "-qm", "one"]);
    git(&ahead, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(&ahead, &["config", "remote.origin.url", "https://example.invalid/repo.git"]);
    git(&ahead, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    git(&ahead, &["config", "branch.main.remote", "origin"]);
    git(&ahead, &["config", "branch.main.merge", "refs/heads/main"]);
    git(&ahead, &["commit", "-q", "--allow-empty", "-m", "two"]);
    fs::write(ahead.join("tracked"), "two\n").unwrap();
    git(&ahead, &["add", "."]);
    fs::write(ahead.join("tracked"), "three\n").unwrap();
    fs::create_dir(ahead.join("new")).unwrap();
    fs::write(ahead.join("new/a"), "").unwrap();
    fs::write(ahead.join("new/b"), "").unwrap();
    let index = fs::read(ahead.join(".git/index")).unwrap();
    // Without a commit there is nothing to be ahead of.
    git(&folder.path().join("clean"), &["init", "-q"]);
    let conflict = folder.path().join("conflict");
    git(&conflict, &["init", "-q", "-b", "main"]);
    git(&conflict, &["commit", "-q", "--allow-empty", "-m", "base"]);
    git(&conflict, &["checkout", "-q", "-b", "other"]);
    fs::write(conflict.join("file"), "theirs\n").unwrap();
    git(&conflict, &["add", "."]);
    git(&conflict, &["commit", "-qm", "theirs"]);
    git(&conflict, &["checkout", "-q", "main"]);
    fs::write(conflict.join("file"), "ours\n").unwrap();
    git(&conflict, &["add", "."]);
    git(&conflict, &["commit", "-qm", "ours"]);
    let merge = Command::new("git")
        .args(["-c", "user.name=F", "-c", "user.email=f@example.invalid", "merge", "-q", "other"])
        .current_dir(&conflict)
        .output();
    assert!(!merge.unwrap().status.success());

    let workspaces = [
        json!({ "id": "group-one", "name": "One", "rootPath": root("group"), "virtual": true }),
        json!({ "id": "group-lost", "name": "Lost", "rootPath": root("lost"), "virtual": true }),
        json!({ "id": "a", "name": "ahead", "rootPath": root("ahead") }),
        json!({ "id": "again", "name": "again", "rootPath": root("clean/../ahead") }),
        json!({ "id": "c", "name": "clean", "rootPath": root("clean") }),
        json!({ "id": "p", "name": "plain", "rootPath": root("plain") }),
        json!({ "id": "x", "name": "conflict", "rootPath": root("conflict") }),
        json!({ "id": "gone", "name": "gone", "rootPath": root("gone") }),
    ];
    let server = Server::start(&workspaces, Vec::new(), []).await;
    // It has a repo that is not in the list, which its name must not show.
    let group = server.data_dir.path().join("repos/group-one");
    fs::create_dir_all(&group).unwrap();
    let members = json!({ "name": "One", "members": ["x", "hidden"] });
    fs::write(group.join("group.json"), members.to_string()).unwrap();
    let reply = server.say("git status").await;
    let (title, lines) = reply.split_once("\n\n").unwrap();
    assert_eq!(title, "Git status - local repos (5)");
    let mut lines: Vec<&str> = lines.lines().collect();
    lines.sort_unstable();
    let expected = [
        "Lost: group membership unavailable",
        "ahead - 1 staged, 1 unstaged, 2 untracked, 1 ahead",
        "clean - clean",
        "conflict - 1 conflict",
        "gone: repository unavailable",
        "plain: not a Git repository",
    ];
    assert_eq!(lines, expected);
    assert_eq!(fs::read(ahead.join(".git/index")).unwrap(), index);
}
