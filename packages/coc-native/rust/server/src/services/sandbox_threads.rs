//! A project's sandbox threads for `sandbox_service`:
//! `ListSandboxThreads` and `DeleteSandboxThread`. Was `list`
//! and `remove` of coc's `server/sandboxes/remote-project-chats.ts`, which
//! Node still uses for its own tools.
//!
//! The threads' links are in the chat database (`documents` collection
//! `remote-project-chats`). Node writes them too, for its own tools. Each
//! process therefore reads and changes a link in one write transaction, so
//! neither undoes the other's change.
//!
//! `sandbox_thread_reports` lists the threads on other servers and follows a
//! removal up. Node is asked for what follows from a listing: notifications,
//! and reading the state of pull requests that a sandbox no longer tracks
//! (`sandbox-threads-listed`).

use std::collections::HashMap;

use coc_api::v1::{
    DeleteSandboxRequest, DeleteSandboxThreadRequest, DeleteSandboxThreadResponse,
    ListSandboxThreadsRequest, ListSandboxThreadsResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::sandboxes::run_ready;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::documents::Documents;
use serde_json::{json, Value};

use super::sandbox_messages::{items, text, thread_message, time};
use super::sandbox_reads::{rule, rule_at, unreadable, Reads, Store};
use super::sandbox_results::THREADS;
use super::sandbox_service::{blocking, invalid, is_sandbox_id, Context, NoHost};
use super::sandbox_thread_asks::ThreadStarts;
use super::sandbox_writes::detached;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::rpc::query_and_wait;

/// The server id of the sandboxes on this server.
pub const LOCAL: &str = "local";
pub const NO_THREADS: &str = "Sandbox threads are unavailable on this server";

/// What storing a project's rows gave.
struct Listed {
    rows: Vec<Js>,
    /// Per thread, what Node does next (`FrontThreadListed`).
    next: Vec<Js>,
}

impl Reads {
    pub async fn list_threads(
        self,
        request: ListSandboxThreadsRequest,
    ) -> Result<ListSandboxThreadsResponse, Answer> {
        let project = request.project_id;
        if project.is_empty() {
            return Err(invalid("a project id is required"));
        }
            // Runs to its end: links it stored are always followed up.
        detached(async move {
            let database = self.store()?.database;
            let asked = self.listing(&project).await?;
            let local = self.own_sandboxes(&asked).await?;
            let (of, shown) = (project.clone(), asked.clone());
            let listed =
                blocking(move || store_rows(&database, &of, &asked, local.as_deref())).await;
            let Listed { rows, mut next } = listed.map_err(|e| failed("listing the threads", e))?;
            // This process numbers its listings.
            let reports = self.starts()?.reports();
            for row in &next {
                if let Js::Num(read) = row.prop("read") {
                    reports.listed(&text(&row.prop("id")), read as u64);
                }
            }
            if !next.is_empty() {
                next.iter_mut().for_each(|row| row.remove("read"));
                let next = Js::Arr(next).stringify().unwrap_or_default();
                let body = json!({ "projectId": project, "rows": next });
                self.ask_threads("sandbox-threads-listed", body).await?;
            }
            let data_dir = self.chats.data_dir().unwrap_or_default();
            let machine = text(&shown.prop("machine"));
            let threads = blocking(move || {
                let group = read_group(&data_dir.to_string_lossy(), &project, false);
                let pins = group.map_or(Js::Undef, |group| group.prop("pinnedThreads"));
                rows.iter()
                    .map(|row| {
                        let mut thread = thread_message(row, &machine)?;
                        let key = format!("sandbox:{}", thread.id);
                        thread.pinned_at = time(&pins.prop(&key));
                        for chat in &mut thread.sandbox_chats {
                            chat.pinned_at = time(&pins.prop(&format!("{key}:{}", chat.chat_id)));
                        }
                        Ok(thread)
                    })
                    .collect::<Result<_, String>>()
            });
            Ok(ListSandboxThreadsResponse { threads: threads.await.map_err(unreadable)? })
        })
        .await
    }

    /// What the other servers list of the project's threads (`sandbox_thread_reports`).
    async fn listing(&self, project: &str) -> Result<Js, Answer> {
        let host = self.ask_threads("sandbox-thread-host", json!({ "serverId": LOCAL })).await?;
        if host["threads"] != Value::Bool(true) {
            return Err(ConnectError::new(Code::Unavailable, NO_THREADS).into());
        }
        let machine = host["machine"].as_str().unwrap_or_default();
        let listing = self.starts()?.reports().front_listing(project).await;
        let listing = listing.map_err(|error| failed("listing the threads' sandboxes", error))?;
        Ok(listing.spread(vec![("machine", Js::str(machine))]))
    }

    /// The project's sandboxes on this server; `None` when it has no thread here
    /// or cannot make sandboxes. A failure to read them is an error.
    async fn own_sandboxes(&self, asked: &Js) -> Result<Option<Vec<Js>>, Answer> {
        let server = asked.prop("servers").prop(LOCAL);
        if !server.truthy() || !any_here(asked) {
            return Ok(None);
        }
        let store = self.store()?;
        let context = Context::ask(&self.node, &Default::default()).await?;
        let origin = text(&asked.prop("origin"));
        let read = blocking(move || made_for(&store, &origin, &context.last_output));
        read.await.map(Some).map_err(unreadable)
    }

    pub async fn delete_thread(
        self,
        request: DeleteSandboxThreadRequest,
    ) -> Result<DeleteSandboxThreadResponse, Answer> {
            let (project, id) = (request.project_id, request.id);
        if project.is_empty() {
            return Err(invalid("a project id is required"));
        }
        if !is_sandbox_id(&id) {
            return Err(invalid("a sandbox id is required"));
        }
        detached(async move {
            let database = self.store()?.database;
            let (of, thread) = (project.clone(), id.clone());
            let removed = blocking(move || remove(&database, &of, &thread)).await;
            let removed = removed.map_err(|error| failed("removing the thread", error))?;
            let Some(Removed { link, last }) = removed else {
                return Err(ConnectError::new(Code::NotFound, "Remote chat not found").into());
            };
            let (server, sandbox) = (text(&link.prop("serverId")), text(&link.prop("sandboxId")));
            let purge = last && !sandbox.is_empty();
            let elsewhere = purge && server != LOCAL;
            let reports = self.starts()?.reports();
            reports.removed(&project, &id, &server, &sandbox, elsewhere).await;
            if purge && server == LOCAL {
                // Refused while the sandbox still exists: a live or closed one keeps
                // its chats. The thread is gone either way, as in Node.
                let request =
                    DeleteSandboxRequest { id: sandbox, purge: true, ..Default::default() };
                let _ = self.delete(request).await;
            }
            Ok(DeleteSandboxThreadResponse {})
        })
        .await
    }

    pub async fn ask_threads(&self, name: &str, body: Value) -> Result<Value, Answer> {
        let answer = query_and_wait(&self.node, name, &body).await;
        answer.map_err(|error| node_query_failed("asking Node about the project's threads", error))
    }
}

/// Whether one of the listing's threads is in a sandbox on this server.
fn any_here(asked: &Js) -> bool {
    items(&asked.prop("links")).iter().any(|link| link.prop("serverId") == Js::str(LOCAL))
}

/// This server's sandboxes for `origin`, with their chats.
fn made_for(
    store: &Store,
    origin: &str,
    last_output: &HashMap<String, String>,
) -> Result<Vec<Js>, String> {
    let records = store.of_origin(origin)?;
    records.iter().map(|record| store.with_chats(record, last_output)).collect()
}

/// The project's threads when no Node server runs, newest first, and whether
/// one of them moved on. Nobody is notified of what is listed here, and the
/// state of a pull request that a sandbox no longer tracks is not read.
pub async fn own_threads(
    chats: &ChatDatabase,
    starts: &ThreadStarts,
    project: &str,
) -> Result<(Vec<Js>, bool), String> {
    let store = Store::open(chats).ok_or("the chat database is not open yet")?;
    let data_dir = chats.data_dir().unwrap_or_default();
    let reports = starts.reports();
    let asked = reports.front_listing(project).await?;
    let project = project.to_owned();
    let Listed { rows, next } = blocking(move || {
        // A wrong name would find no sandbox, and every thread would look lost.
        let own = identity::get_or_create(&data_dir.to_string_lossy())?;
        let origin = format!("{own}:{project}");
        let local = match any_here(&asked) {
            true => Some(made_for(&store, &origin, &HashMap::new())?),
            false => None,
        };
        store_rows(&store.database, &project, &asked, local.as_deref())
    })
    .await?;
    for row in &next {
        if let Js::Num(read) = row.prop("read") {
            reports.listed(&text(&row.prop("id")), read as u64);
        }
    }
    Ok((rows, next.iter().any(|row| row.prop("changed").truthy())))
}

/// The project's threads as they were stored last.
fn links(threads: &Documents, project: &str) -> Result<Vec<Js>, Failure> {
    threads.list(project)?.iter().map(|(id, link)| parse_link(id, link)).collect()
}

/// Where the thread of `project` with the chat `target.processId` runs on
/// another server; `target` may name the server and the workspace too.
pub fn thread_elsewhere(database: &Database, project: &str, target: &Js) -> Result<Js, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    let links = links(&threads, project).map_err(|Failure(message)| message)?;
    let fits = |link: &&Js| {
        let same = |key| target.prop(key).is_nullish() || link.prop(key) == target.prop(key);
        link.prop("processId") == target.prop("processId")
            && link.prop("serverId") != Js::str(LOCAL)
            && same("serverId")
            && same("workspaceId")
    };
    let place = ["serverId", "workspaceId", "processId"];
    let found = links.iter().find(fits).filter(|link| link.prop("workspaceId").truthy());
    Ok(found.map_or(Js::Undef, |link| Js::obj(place.map(|key| (key, link.prop(key))).to_vec())))
}

/// The threads on other servers that `chat` names, by their chat's id there or
/// by the link's own: each server's id and the chat's id on it.
pub fn chat_elsewhere(database: &Database, chat: &str) -> Result<Vec<(String, String)>, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    let mut found = Vec::new();
    for project in threads.list_workspace_ids().map_err(|error| error.to_string())? {
        let links = links(&threads, &project).map_err(|Failure(message)| message)?;
        let named = |link: &&Js| ["processId", "id"].iter().any(|key| link.prop(key) == Js::str(chat));
        let link = links.iter().find(named).filter(|link| link.prop("processId").truthy());
        if let Some(link) = link.filter(|link| link.prop("serverId") != Js::str(LOCAL)) {
            found.push((text(&link.prop("serverId")), text(&link.prop("processId"))));
        }
    }
    Ok(found)
}

/// A chat sends `target` a message. The thread's id when that is a thread of
/// `project` which reports its runs back to the chat, and whether it was
/// resolved and now reports again.
pub fn reporting_thread(
    database: &Database,
    project: &str,
    target: &Js,
) -> Result<Option<(String, bool)>, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    write(&threads, || {
        let keys = ["serverId", "workspaceId", "processId", "parentProcessId"];
        let links = links(&threads, project)?;
        let link = links.iter().find(|link| keys.iter().all(|key| link.prop(key) == target.prop(key)));
        let Some(link) = link else { return Ok(None) };
        let (id, now) = (text(&link.prop("id")), now_millis());
        let ctx = Js::obj(vec![("nowMs", Js::Num(now as f64))]);
        let reopened = rule_at("threads.reopen", Js::obj(vec![("link", link.clone())]), &ctx)?;
        let put = reopened.prop("put");
        if put.truthy() {
            threads.put(project, &id, &put.stringify().unwrap_or_default(), now)?;
        }
        Ok(reopened.prop("reporting").truthy().then_some((id, put.truthy())))
    })
}

/// The pull request `url` of a thread is `state` now, as its provider says.
/// Whether that is news.
pub fn pull_request_read(
    database: &Database,
    (project, id): (&str, &str),
    url: &str,
    state: &str,
) -> Result<bool, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    write(&threads, || {
        let Some(link) = threads.get(project, id)? else { return Ok(false) };
        let args = vec![
            ("link", parse_link(id, &link)?),
            ("url", Js::str(url)),
            ("state", Js::str(state)),
        ];
        let put = rule("threads.pullRequestRead", Js::obj(args))?;
        if put.truthy() {
            threads.put(project, id, &put.stringify().unwrap_or_default(), now_millis())?;
        }
        Ok(put.truthy())
    })
}

/// Reads and writes in one transaction; its text errors undo it.
pub(super) fn write<T>(threads: &Documents, change: impl FnOnce() -> Result<T, Failure>) -> Result<T, String> {
    let done = threads.transaction_with(change).map_err(|error| error.to_string())?;
    done.map_err(|Failure(message)| message)
}

pub(super) struct Failure(pub(super) String);

impl From<SqliteError> for Failure {
    fn from(error: SqliteError) -> Self {
        Self(error.to_string())
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self(message)
    }
}

pub(super) fn parse_link(id: &str, json: &str) -> Result<Js, Failure> {
    Js::parse(json).ok_or_else(|| Failure(format!("the thread {id} is not JSON")))
}

struct Removed {
    link: Js,
    /// No other thread uses its sandbox.
    last: bool,
}

fn remove(database: &Database, project: &str, id: &str) -> Result<Option<Removed>, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    write(&threads, || {
        let Some(link) = threads.get(project, id)? else { return Ok(None) };
        let link = parse_link(id, &link)?;
        threads.delete(project, id)?;
        let mut last = true;
        for project in threads.list_workspace_ids()? {
            for (id, other) in threads.list(&project)? {
                let other = parse_link(&id, &other)?;
                let same = |key: &str| other.prop(key) == link.prop(key);
                last &= !(same("serverId") && same("sandboxId"));
            }
        }
        Ok(Some(Removed { link, last }))
    })
}

/// The rows of the project's threads, newest first, with the links the
/// listings changed stored.
fn store_rows(
    database: &Database,
    project: &str,
    asked: &Js,
    local: Option<&[Js]>,
) -> Result<Listed, String> {
    let threads = Documents::new(database.clone(), THREADS).map_err(|error| error.to_string())?;
    // By server, in the order the links name them: it decides ties below.
    let mut servers: Vec<(String, Vec<Js>)> = vec![];
    for link in items(&asked.prop("links")) {
        let id = text(&link.prop("serverId"));
        match servers.iter_mut().find(|(server, _)| *server == id) {
            Some((_, links)) => links.push(link.clone()),
            None => servers.push((id, vec![link.clone()])),
        }
    }
    let now = now_millis();
    let mut listed = write(&threads, || {
        let mut listed = Listed { rows: vec![], next: vec![] };
        for (id, links) in &servers {
            let host = asked.prop("servers").prop(id);
            let remote = host.prop("sandboxes");
            let sandboxes = match (id.as_str(), &remote) {
                (LOCAL, _) => local,
                (_, Js::Arr(sandboxes)) => Some(sandboxes.as_slice()),
                _ => None,
            };
            let mut given = Vec::with_capacity(links.len());
            for link in links {
                given.push(thread(&threads, project, asked, link, sandboxes)?);
            }
            let read = if sandboxes.is_some() { host.prop("read") } else { Js::Undef };
            let args = Js::obj(vec![
                ("threads", Js::Arr(given.clone())),
                ("live", Js::Bool(sandboxes.is_some())),
                ("read", read.clone()),
                ("pending", Js::Bool(host.prop("pending").truthy())),
                ("host", host),
            ]);
            for (thread, row) in given.iter().zip(items(&rows(&args, now)?)) {
                let link = thread.prop("link");
                let id = text(&link.prop("id"));
                let put = row.prop("put");
                if put.truthy() {
                    let json = put.stringify().unwrap_or_default();
                    threads.put(project, &id, &json, now)?;
                }
                listed.next.extend(follow_up(thread, row, &read));
                listed.rows.push(row.prop("row"));
            }
        }
        Ok(listed)
    })?;
    listed.rows.sort_by_key(|row| std::cmp::Reverse(text(&row.prop("createdAt"))));
    Ok(listed)
}

/// One thread for the `rows` rule, as it is stored now.
fn thread(
    threads: &Documents,
    project: &str,
    asked: &Js,
    before: &Js,
    sandboxes: Option<&[Js]>,
) -> Result<Js, Failure> {
    let id = text(&before.prop("id"));
    let current = threads.get(project, &id)?.map(|json| parse_link(&id, &json)).transpose()?;
    // Changed since Node said how old its listing may be: read again next time.
    let changed = current.as_ref().is_some_and(|current| current != before);
    let floor = if changed { Js::Num(f64::MAX) } else { asked.prop("floors").prop(&id) };
    let sandbox = sandboxes.and_then(|sandboxes| {
        sandboxes.iter().find(|sandbox| sandbox.prop("id") == before.prop("sandboxId"))
    });
    let lost = items(&asked.prop("lost")).contains(&Js::str(&*id));
    Ok(Js::obj(vec![
        ("stored", Js::Bool(current.is_some())),
        ("link", current.unwrap_or_else(|| before.clone())),
        ("sandbox", sandbox.cloned().unwrap_or(Js::Undef)),
        ("lost", Js::Bool(lost)),
        ("floor", floor),
    ]))
}

fn rows(args: &Js, now: i64) -> Result<Js, String> {
    let args = args.stringify().and_then(|text| Js::parse(&text)).unwrap_or(Js::Null);
    let ctx = Js::obj(vec![("nowMs", Js::Num(now as f64))]);
    let rows = run_ready("threads.rows", &args, &ctx, &NoHost);
    rows.ok_or("the thread rows had to wait")?.map_err(|error| error.message)
}

/// What Node does after this row; `None` when nothing is left to do.
fn follow_up(thread: &Js, row: &Js, read: &Js) -> Option<Js> {
    let (used, unread) = (row.prop("used").truthy(), row.prop("unread"));
    let changed = row.prop("changed").truthy();
    if !thread.prop("stored").truthy() || !(used || changed || !items(&unread).is_empty()) {
        return None;
    }
    let link = thread.prop("link");
    let mut next = vec![("id", link.prop("id")), ("unread", unread)];
    if changed {
        next.push(("changed", Js::Bool(true)));
    }
    if used {
        next.push(("read", read.clone()));
        let chats = thread.prop("sandbox").prop("chats");
        let process = link.prop("processId");
        // Only a remote thread's chat is announced.
        let chat = items(&chats).iter().find(|chat| chat.prop("processId") == process);
        if let Some(chat) = chat.filter(|_| link.prop("serverId") != Js::str(LOCAL)) {
            next.push(("chat", chat.clone()));
        }
    }
    Some(Js::obj(next))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(second: u32) -> String {
        format!("2026-01-01T00:00:{second:02}.000Z")
    }

    fn link(id: &str, server: &str, sandbox: &str, over: Value) -> Value {
        let mut link = json!({
            "id": id, "projectId": "p", "serverId": server, "sandboxId": sandbox, "title": id,
            "workspaceId": format!("sandbox-{sandbox}"), "state": "started",
            "processId": format!("chat-{id}"), "createdAt": at(1), "updatedAt": at(1),
        });
        for (key, value) in over.as_object().unwrap() {
            link[key] = value.clone();
        }
        link
    }

    fn away(id: &str, chat: &str) -> Value {
        json!({
            "id": id, "status": "ready", "branch": "coc/away", "workspaceId": format!("sandbox-{id}"),
            "repos": [], "chats": [{ "processId": chat, "status": "running", "title": "Away" }],
        })
    }

    /// The chat database with the links of `listing` stored.
    fn stored(listing: &Value) -> (tempfile::TempDir, Database, Documents) {
        let data = tempfile::tempdir().unwrap();
        let chats = ChatDatabase::default();
        chats.open(data.path().to_str().unwrap()).unwrap();
        let database = chats.get().unwrap();
        let threads = Documents::new(database.clone(), THREADS).unwrap();
        for link in listing["links"].as_array().unwrap() {
            threads.put("p", link["id"].as_str().unwrap(), &link.to_string(), 0).unwrap();
        }
        (data, database, threads)
    }

    fn json_of(value: &Js) -> Value {
        serde_json::from_str(&value.stringify().unwrap()).unwrap()
    }

    #[test]
    fn a_thread_shows_what_the_listing_of_its_server_says() {
        let listing = json!({
            "lost": [],
            "links": [
                link("rc2", "far", "sb7", json!({ "createdAt": at(2) })),
                // Its listing began before the thread last changed.
                link("rc3", "far", "sb8", json!({ "createdAt": at(3), "branch": "coc/kept" })),
                link("rc4", "slow", "sb9", json!({ "createdAt": at(4) })),
            ],
            "floors": { "rc2": 4, "rc3": 6, "rc4": 0 },
            "servers": {
                "far": {
                    "label": "Laptop", "baseUrl": "http://far", "pending": false, "read": 5,
                    "sandboxes": [away("sb7", "chat-rc2")],
                },
                "slow": { "label": "Slow", "baseUrl": "http://slow", "pending": true },
            },
        });
        let (_data, database, threads) = stored(&listing);
        let listed = store_rows(&database, "p", &Js::from_value(&listing), None);
        let Ok(Listed { rows, next }) = listed else { panic!("not listed") };
        let rows: Vec<Value> = rows.iter().map(json_of).collect();
        let [slow, old, far] = &rows[..] else { panic!("{rows:?}") };
        assert_eq!((&slow["id"], &slow["online"]), (&json!("rc4"), &json!(true)));
        assert_eq!((&old["id"], &old["branch"]), (&json!("rc3"), &json!("coc/kept")));
        assert_eq!((&far["id"], &far["baseUrl"]), (&json!("rc2"), &json!("http://far")));

        // It is kept on the link, and Node hears which one it used.
        let kept: Value = serde_json::from_str(&threads.get("p", "rc2").unwrap().unwrap()).unwrap();
        assert_eq!(kept["chatStatus"], "running");
        let next: Vec<Value> = next.iter().map(json_of).collect();
        assert_eq!(next.len(), 1, "{next:?}");
        assert_eq!((&next[0]["id"], &next[0]["read"]), (&json!("rc2"), &json!(5)));
        assert_eq!(next[0]["chat"]["status"], "running");
    }

    #[test]
    fn a_thread_changed_or_removed_meanwhile_is_not_overwritten() {
        let listing = json!({
            "lost": [], "floors": { "rc1": 0, "rc2": 0 },
            "links": [link("rc1", "far", "sb7", json!({})), link("rc2", "far", "sb8", json!({}))],
            "servers": { "far": {
                "label": "Laptop", "pending": false, "read": 5,
                "sandboxes": [away("sb7", "chat-rc1"), away("sb8", "chat-rc2")],
            } },
        });
        let (_data, database, threads) = stored(&listing);
        let newer = json!({ "updatedAt": at(9), "error": "newer" });
        let newer = link("rc1", "far", "sb7", newer).to_string();
        threads.put("p", "rc1", &newer, 0).unwrap();
        threads.delete("p", "rc2").unwrap();
        let listed = store_rows(&database, "p", &Js::from_value(&listing), None);
        let Ok(Listed { rows, .. }) = listed else { panic!("not listed") };
        let rows: Vec<Value> = rows.iter().map(json_of).collect();
        let changed = rows.iter().find(|row| row["id"] == "rc1").unwrap();
        assert_eq!((&changed["error"], changed.get("chatStatus")), (&json!("newer"), None));
        assert_eq!(threads.get("p", "rc1").unwrap().unwrap(), newer);
        assert_eq!(threads.get("p", "rc2").unwrap(), None);
    }
}
