//! A project's sandbox threads for `sandbox_service`, when this process owns
//! the sandboxes: `ListSandboxThreads` and `DeleteSandboxThread`. Was `list`
//! and `remove` of coc's `server/sandboxes/remote-project-chats.ts`, which
//! Node still uses for its own tools.
//!
//! The threads' links are in the chat database (`documents` collection
//! `remote-project-chats`). Node writes them too: it starts the threads and
//! hands back their results. Each process therefore reads and changes a link
//! in one write transaction, so neither undoes the other's change.
//!
//! This server's sandboxes are read here. Node is asked for
//! - the threads on other servers, which it reaches over its event channel,
//!   and how old a listing may be (`sandbox-threads`);
//! - what follows from a listing: notifications, and reading the state of pull
//!   requests that a sandbox no longer tracks (`sandbox-threads-listed`);
//! - what follows from a removal, with the chats of a deleted sandbox on
//!   another server (`sandbox-thread-removed`).

use coc_api::v1::{
    DeleteSandboxRequest, DeleteSandboxThreadRequest, DeleteSandboxThreadResponse,
    ListSandboxThreadsRequest, ListSandboxThreadsResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::sandboxes::run_ready;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::documents::Documents;
use serde_json::{json, Value};

use super::sandbox_messages::{items, text, thread_message, time};
use super::sandbox_reads::{unreadable, Reads};
use super::sandbox_results::THREADS;
use super::sandbox_service::{blocking, invalid, is_sandbox_id, Context, NoHost};
use super::sandbox_thread_asks::ThreadStarts;
use super::sandbox_writes::detached;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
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
        self.writable()?;
        // Runs to its end: links it stored are always followed up.
        detached(async move {
            let asked = self.listing(&project).await?;
            let local = self.own_sandboxes(&asked).await?;
            let database = self.store()?.database;
            let (of, shown) = (project.clone(), asked.clone());
            let listed =
                blocking(move || store_rows(&database, &of, &asked, local.as_deref())).await;
            let Listed { rows, mut next } = listed.map_err(|e| failed("listing the threads", e))?;
            if let Some(reports) = self.starts.as_ref().map(ThreadStarts::reports) {
                // This process numbers its listings, not Node.
                for row in &mut next {
                    let read = row.prop("read");
                    if let Js::Num(read) = read {
                        reports.listed(&text(&row.prop("id")), read as u64);
                    }
                    row.remove("read");
                }
            }
            if !next.is_empty() {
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

    /// What the other servers list of the project's threads: read here when
    /// this process starts the threads (`sandbox_thread_reports`), else by Node.
    async fn listing(&self, project: &str) -> Result<Js, Answer> {
        let Some(starts) = &self.starts else {
            let asked = self.ask_threads("sandbox-threads", json!({ "projectId": project })).await?;
            if asked["threads"] != Value::Bool(true) {
                return Err(ConnectError::new(Code::Unavailable, NO_THREADS).into());
            }
            // As text: the links are compared with the stored ones.
            return asked["listing"]
                .as_str()
                .and_then(Js::parse)
                .ok_or_else(|| failed("reading what Node lists", "the listing is not JSON"));
        };
        let host = self.ask_threads("sandbox-thread-host", json!({ "serverId": LOCAL })).await?;
        if host["threads"] != Value::Bool(true) {
            return Err(ConnectError::new(Code::Unavailable, NO_THREADS).into());
        }
        let machine = host["machine"].as_str().unwrap_or_default();
        let listing = starts.reports().front_listing(project).await;
        let listing = listing.map_err(|error| failed("listing the threads' sandboxes", error))?;
        Ok(listing.spread(vec![("machine", Js::str(machine))]))
    }

    /// The project's sandboxes on this server; `None` when it has no thread here
    /// or cannot make sandboxes. A failure to read them is an error.
    async fn own_sandboxes(&self, asked: &Js) -> Result<Option<Vec<Js>>, Answer> {
        let here = |link: &Js| link.prop("serverId") == Js::str(LOCAL);
        let server = asked.prop("servers").prop(LOCAL);
        if !server.truthy() || !items(&asked.prop("links")).iter().any(here) {
            return Ok(None);
        }
        let store = self.store()?;
        let context = Context::ask(&self.node, &Default::default()).await?;
        let origin = text(&asked.prop("origin"));
        let read = blocking(move || {
            let records = store.of_origin(&origin)?;
            records.iter().map(|record| store.with_chats(record, &context.last_output)).collect()
        });
        read.await.map(Some).map_err(unreadable)
    }

    pub async fn delete_thread(
        self,
        request: DeleteSandboxThreadRequest,
    ) -> Result<DeleteSandboxThreadResponse, Answer> {
        self.writable()?;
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
            let body = json!({
                "projectId": project, "id": id, "serverId": server, "sandboxId": sandbox,
                "purge": purge && server != LOCAL,
            });
            match self.starts.as_ref().map(ThreadStarts::reports) {
                Some(reports) => {
                    let purge = purge && server != LOCAL;
                    reports.removed(&project, &id, &server, &sandbox, purge).await;
                }
                None => {
                    self.ask_threads("sandbox-thread-removed", body).await?;
                }
            }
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
