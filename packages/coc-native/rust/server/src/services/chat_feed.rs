//! A project's chats and those of its repos in one list (`ListChats` with
//! `project_feed`), while this process owns the task queues: the chats still
//! in a queue are read from them. Was `rpc/project-chat-feed.ts` and
//! `workspaces/repo-group-chat-feed.ts` of coc's `server/`, which Node still
//! uses. What is listed, in which order, and the counts are
//! `project_activity::feed`'s; this reads the sources and builds the rows.
//!
//! A source that can't be read is listed as such, with the reason.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use coc_api::v1::{
    ListChatsRequest, ListChatsResponse, ProjectChatCounts, ProjectChatFeed, ProjectChatRow,
    ProjectChatSnippet, ProjectChatSource, ProjectFeedQuery,
};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::project_activity;
use coc_native_core::project_activity::chats::ProjectChats;
use coc_native_core::project_activity::feed::{ChatFeed, FeedError};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::get_seen_map;
use coc_native_core::store::process_index::heads_json;
use futures_util::future::try_join_all;

use super::chat_queue::{head, refuse, repo_rows, ChatQueue, Context};
use super::chat_reads::{blocking, Store};
use super::project_service::Known;
use super::queue_rows::{bot_control, QUEUE_PREFIX};
use super::{failed, Answer, Code};
use crate::chat_messages::values::{date_if_set, number, string, text, Read};
use crate::chats::{is_task_group, Entry};
use crate::json::json_struct;
use crate::task_queues::TaskQueues;

const LISTED: [&str; 5] = ["running", "queued", "completed", "failed", "cancelled"];
const FINISHED: [&str; 2] = ["completed", "failed"];
const INVALID_CURSOR: &str = "Invalid \"cursor\" parameter";
const STALE_CURSOR: &str = "The chat list changed; reload from the first page.";

/// The request's filters as the feed takes them.
fn query_of(req: &ListChatsRequest, asked: &ProjectFeedQuery) -> Read<Js> {
    let size = Some(req.page_size).filter(|size| *size > 0).map(|size| size.to_string());
    let given = |text: &str| Some(text.to_owned()).filter(|text| !text.is_empty());
    let params = [
        ("limit", size),
        ("cursor", given(&req.page_token)),
        ("owners", given(&asked.owners.join(","))),
        ("statuses", given(&asked.statuses.join(","))),
        ("archived", given(&asked.archived)),
        ("type", given(&asked.r#type)),
        ("q", given(&asked.query).filter(|q| !js_trim(q).is_empty())),
    ];
    let params = params.into_iter().filter_map(|(name, value)| {
        value.map(|value| Js::Arr(vec![Js::str(name), Js::Str(value)]))
    });
    let op = Js::obj(vec![
        ("op", Js::str("parseFeedQuery")),
        ("params", Js::Arr(params.collect())),
    ]);
    let parsed = project_activity::run(&op).map_err(|error| failed("reading the filters", error))?;
    match string(&parsed, "invalid") {
        Some(message) => Err(refuse(Code::InvalidArgument, message)),
        None => Ok(parsed.prop("query")),
    }
}

/// The project itself, then its repos.
fn sources(project: &str, members: &Js) -> Vec<ProjectChatSource> {
    let own = ProjectChatSource {
        repo_id: project.to_owned(),
        role: "group".to_owned(),
        available: true,
        ..Default::default()
    };
    let Js::Arr(members) = members else { return vec![own] };
    let member = |member: &Js| ProjectChatSource {
        repo_id: text(member, "workspaceId").to_owned(),
        role: "member".to_owned(),
        name: text(member, "name").to_owned(),
        stale: member.prop("stale").truthy(),
        stale_reason: text(member, "staleReason").to_owned(),
        available: true,
        error: String::new(),
    };
    let members = members.iter().map(member).filter(|source| source.repo_id != project);
    std::iter::once(own).chain(members).collect()
}

/// A stored chat as a row, as coc's `toProcessHistoryItem` makes it.
fn row_of(chat: &Js, seen: Option<&str>, shows_bot: bool) -> Read<Js> {
    let entry = Entry::whole(chat)?;
    let metadata = chat.prop("metadata");
    let time = |key: &str| -> Read<Js> { Ok(date_if_set(chat, key)?.map_or(Js::Undef, Js::Num)) };
    let (ended, active) = (time("endTime")?, time("lastEventAt")?);
    let title = [text(chat, "title"), text(chat, "promptPreview"), entry.id];
    let bot = if shows_bot { bot_control(&entry) } else { None };
    let mut row = Js::obj(vec![("id", Js::str(entry.id))]);
    if let Some(bot) = bot {
        row.set("botControl", bot);
    }
    for (key, value) in [
        ("type", chat.prop("type")),
        ("status", chat.prop("status")),
        ("title", Js::str(title.into_iter().find(|title| !title.is_empty()).unwrap_or_default())),
        ("promptPreview", chat.prop("promptPreview")),
        ("customTitle", chat.prop("customTitle")),
        ("lastMessagePreview", chat.prop("lastMessagePreview")),
        ("startTime", time("startTime")?),
        ("endTime", ended.clone()),
        ("error", chat.prop("error")),
        ("mode", metadata.prop("mode")),
        ("model", metadata.prop("model")),
        ("workspaceId", Js::str(entry.workspace)),
        ("planFilePath", metadata.prop("planFilePath")),
        ("workItemId", metadata.prop("workItemId")),
        // The turns are not read for a list.
        ("turnCount", Js::Num(0.0)),
        ("lastActivityAt", if active == Js::Undef { ended } else { active }),
        ("parentProcessId", chat.prop("parentProcessId")),
        ("seenAt", Js::opt_str(seen)),
        ("pinnedAt", chat.prop("pinnedAt")),
        ("archived", if entry.archived() { Js::Bool(true) } else { Js::Undef }),
        ("ralph", metadata.prop("ralph")),
        ("taskGroup", Some(metadata.prop("taskGroup")).filter(is_task_group).unwrap_or(Js::Undef)),
    ] {
        row.set(key, value);
    }
    Ok(row)
}

/// The chat a queue's row runs.
fn chat_of(row: &Js) -> Js {
    match (string(row, "processId"), string(row, "id")) {
        (Some(chat), _) => Js::str(chat),
        (None, Some(id)) => Js::Str(format!("{QUEUE_PREFIX}{id}")),
        (None, None) => Js::Undef,
    }
}

/// A queue's row as the feed reads it. `searched`: with the text a search matches.
fn queue_record(row: &Js, searched: bool) -> Js {
    let times = ["completedAt", "startedAt", "createdAt"];
    let payload = row.prop("payload");
    let found = [
        string(row, "title"),
        string(&payload, "prompt"),
        string(&payload, "promptContent"),
    ];
    let found: Vec<&str> = found.into_iter().flatten().collect();
    Js::obj(vec![
        ("id", chat_of(row)),
        ("type", row.prop("type")),
        ("ms", Js::Num(times.into_iter().find_map(|key| number(row, key)).unwrap_or(0.0))),
        ("text", Js::Str(if searched { found.join("\n") } else { String::new() })),
    ])
}

/// A row of the answer and whose it is.
struct Row {
    source: usize,
    chat: String,
    /// The queue's task it was read from.
    task: String,
    item: Js,
}

/// What was read of one source.
#[derive(Default)]
struct Loaded {
    /// The rows of its running and waiting chats, by the number the feed names them with.
    active: Vec<Row>,
    /// Chats without their turns.
    chats: HashMap<String, Option<Js>>,
    seen: Option<HashMap<String, String>>,
    /// Where the search matched, by chat.
    snippets: Vec<(String, String)>,
}

struct Reader<'a> {
    database: &'a Database,
    projects: ProjectChats,
    feed: ChatFeed,
    sources: Vec<ProjectChatSource>,
    loaded: Vec<Loaded>,
    /// The words searched for; empty without a search.
    words: String,
    shows_bot: bool,
}

impl Reader<'_> {
    /// `read` a source; one that fails is left out, and says why.
    fn attempt(&mut self, at: usize, read: impl FnOnce(&mut Self) -> Read<()>) -> Read<()> {
        if !self.sources[at].available {
            return Ok(());
        }
        match read(self) {
            Err(Answer::Error(error)) => {
                self.sources[at].available = false;
                self.sources[at].error = error.message;
                self.feed.fail(at);
                Ok(())
            }
            other => other,
        }
    }

    fn id(&self, at: usize) -> &str {
        &self.sources[at].repo_id
    }

    /// The stored chat, read once; `None` when it was deleted meanwhile.
    fn chat(&mut self, at: usize, id: &str) -> Read<Option<&Js>> {
        let chats = &mut self.loaded[at].chats;
        if !chats.contains_key(id) {
            chats.insert(id.to_owned(), head(self.database, id)?);
        }
        Ok(chats[id].as_ref())
    }

    fn seen(&mut self, at: usize) -> Read<&HashMap<String, String>> {
        if self.loaded[at].seen.is_none() {
            let seen = get_seen_map(self.database, self.id(at))
                .map_err(|error| failed("reading the chats seen", error))?;
            self.loaded[at].seen = Some(seen.into_iter().collect());
        }
        Ok(self.loaded[at].seen.get_or_insert_default())
    }

    fn heads(&self, at: usize, statuses: &[&str]) -> Read<Js> {
        let statuses: Vec<String> = statuses.iter().map(|status| (*status).to_owned()).collect();
        let heads = heads_json(self.database, self.id(at), &statuses)
            .map_err(|error| failed("reading the chat heads", error))?;
        Js::parse(&heads).ok_or_else(|| failed("reading the chat heads", "not JSON"))
    }

    fn add_queue(&mut self, at: usize, queues: &TaskQueues, context: &Context) -> Read<()> {
        let (running, queued) = repo_rows(self.database, queues, context)?;
        let searched = !self.words.is_empty();
        let records = |rows: &[Js]| rows.iter().map(|row| queue_record(row, searched)).collect();
        let queue = Js::obj(vec![
            ("running", Js::Arr(records(&running))),
            ("queued", Js::Arr(records(&queued))),
        ]);
        let rows = running.into_iter().chain(queued).map(|item| Row {
            source: at,
            chat: text_or_nothing(chat_of(&item)),
            task: text(&item, "id").to_owned(),
            item,
        });
        self.loaded[at].active = rows.collect();
        self.feed.add_queue(at, &queue);
        Ok(())
    }

    fn add_chats(&mut self, at: usize) -> Read<()> {
        let heads = self.heads(at, &LISTED)?;
        let mut unqueued = Vec::new();
        let Js::Arr(wanted) = self.feed.add_chats(at, &heads) else { return Ok(()) };
        for wanted in &wanted {
            let Js::Arr(pair) = wanted else { continue };
            let [Js::Str(id), known] = pair.as_slice() else { continue };
            let shows_bot = self.shows_bot;
            let stored = self.chat(at, id)?;
            let item = stored.map(|chat| row_of(chat, None, shows_bot)).transpose()?;
            let active = &mut self.loaded[at].active;
            match (known, item) {
                // A follow-up can still have the finished status of the turn
                // before; the queue says what the chat is doing.
                (Js::Num(record), Some(item)) => {
                    let row = &mut active[*record as usize].item;
                    let last = ["lastActivityAt", "startTime"].map(|key| item.prop(key));
                    if let Some(last) = last.into_iter().find(|at| *at != Js::Undef) {
                        row.set("lastActivityAt", last);
                    }
                    for key in ["parentProcessId", "ralph", "taskGroup"] {
                        if let Some(value) = item.get(key).filter(|value| **value != Js::Undef) {
                            row.set(key, value.clone());
                        }
                    }
                }
                (Js::Num(_), None) | (_, None) => {}
                (_, Some(mut item)) => {
                    let found = [string(&item, "title"), string(&item, "promptPreview")];
                    let found: Vec<&str> = found.into_iter().flatten().collect();
                    unqueued.push(Js::obj(vec![
                        ("id", Js::str(id)),
                        ("at", Js::Num(active.len() as f64)),
                        ("text", Js::Str(found.join("\n"))),
                    ]));
                    item.set("processId", Js::str(id));
                    active.push(Row { source: at, chat: id.clone(), task: String::new(), item });
                }
            }
        }
        self.feed.add_active(at, &Js::Arr(unqueued));
        if self.words.is_empty() {
            self.feed.finish(at, None);
            return Ok(());
        }
        let found = self
            .projects
            .search(self.id(at), &self.words)
            .map_err(|error| failed("searching the chats", error))?;
        let hits: HashSet<String> = found.iter().map(|(chat, _)| chat.clone()).collect();
        self.loaded[at].snippets = found;
        self.feed.finish(at, Some(&hits));
        Ok(())
    }

    /// The page's finished chats, `[source, chat id]` each.
    fn finished(&mut self, listed: &Js, rows: &mut Vec<Row>) -> Read<()> {
        for (source, chat) in references(listed) {
            let id = text_or_nothing(chat);
            let seen = self.seen(source)?.get(&id).cloned();
            let shows_bot = self.shows_bot;
            if let Some(stored) = self.chat(source, &id)? {
                let item = row_of(stored, seen.as_deref(), shows_bot)?;
                rows.push(Row { source, chat: id, task: String::new(), item });
            }
        }
        Ok(())
    }

    /// The page's running or waiting chats, `[source, row number]` each.
    fn active(&mut self, listed: &Js, rows: &mut Vec<Row>) {
        for (source, record) in references(listed) {
            let row = &mut self.loaded[source].active[record.to_number() as usize];
            let item = std::mem::replace(&mut row.item, Js::Undef);
            let (chat, task) = (row.chat.clone(), row.task.clone());
            rows.push(Row { source, chat, task, item });
        }
    }

    /// Unread chats of every source, whatever the filters.
    fn unread(&mut self) -> Read<usize> {
        let mut unread = 0;
        for at in 0..self.sources.len() {
            self.attempt(at, |reader| {
                let heads = match reader.feed.is_selected(at) {
                    true => None,
                    false => Some(reader.heads(at, &FINISHED)?),
                };
                let seen = reader.seen(at)?.iter();
                let seen = seen.map(|(chat, at)| (chat.clone(), Js::str(at))).collect();
                unread += reader.feed.unread(at, &Js::Obj(seen), heads.as_ref());
                Ok(())
            })?;
        }
        Ok(unread)
    }

    fn answer(mut self, project: &str) -> Read<ListChatsResponse> {
        for at in 0..self.sources.len() {
            if self.feed.is_selected(at) {
                self.attempt(at, |reader| reader.add_chats(at))?;
            }
        }
        let page = self.feed.page().map_err(|error| match error {
            FeedError::Stale => refuse(Code::FailedPrecondition, STALE_CURSOR),
            FeedError::InvalidCursor => refuse(Code::InvalidArgument, INVALID_CURSOR),
        })?;
        let mut rows = Vec::new();
        self.finished(&page.prop("pinned"), &mut rows)?;
        self.finished(&page.prop("history"), &mut rows)?;
        let finished = rows.len();
        self.active(&page.prop("running"), &mut rows);
        let running = rows.len();
        self.active(&page.prop("queued"), &mut rows);

        // A parent can be another source's chat: say whose.
        let parents = rows.iter().map(|row| Js::str(text(&row.item, "parentProcessId")));
        if let Js::Arr(owners) = self.feed.owners_of(&Js::Arr(parents.collect())) {
            for (row, owner) in rows.iter_mut().zip(owners) {
                if owner.truthy() {
                    row.item.set("parentOwnerWorkspaceId", owner);
                    row.item.set("groupWorkspaceId", Js::str(project));
                }
            }
        }
        let mut snippets = Vec::new();
        for at in 0..self.sources.len() {
            if !self.feed.is_selected(at) {
                continue;
            }
            let folders = self
                .projects
                .folders(self.id(at))
                .map_err(|error| failed("reading the chat folders", error))?;
            let folders: HashMap<_, _> =
                folders.into_iter().map(|[chat, id, name]| (chat, (id, name))).collect();
            let mut shown = HashSet::new();
            for row in rows.iter_mut().filter(|row| row.source == at) {
                shown.insert(row.chat.clone());
                if let Some((id, name)) = folders.get(&row.chat) {
                    row.item.set("folderId", Js::str(id));
                    row.item.set("folderName", Js::str(name));
                }
            }
            let found = std::mem::take(&mut self.loaded[at].snippets).into_iter();
            let found = found.filter(|(chat, _)| shown.contains(chat));
            snippets.extend(found.map(|(chat_id, text)| ProjectChatSnippet {
                owner_id: self.id(at).to_owned(),
                chat_id,
                text,
            }));
        }
        let unread = self.unread()?;
        let counts = self.feed.counts(Js::Num(unread as f64));
        let row = |row: Row| ProjectChatRow {
            owner_id: self.id(row.source).to_owned(),
            queue_task_id: row.task,
            item: Some(json_struct(&row.item)),
        };
        let mut rows: Vec<ProjectChatRow> = rows.into_iter().map(row).collect();
        let queued = rows.split_off(running);
        let running = rows.split_off(finished);
        let feed = ProjectChatFeed {
            membership_key: text(&page, "membershipKey").to_owned(),
            running,
            queued,
            history: rows,
            snippets,
            counts: Some(counts_of(&counts)),
            has_more: page.prop("hasMore").truthy(),
            sources: self.sources,
        };
        Ok(ListChatsResponse {
            next_page_token: text(&page, "nextCursor").to_owned(),
            project_feed: Some(feed),
            ..Default::default()
        })
    }
}

fn text_or_nothing(value: Js) -> String {
    if let Js::Str(text) = value { text } else { String::new() }
}

/// `[source, what]` pairs.
fn references(listed: &Js) -> Vec<(usize, Js)> {
    let Js::Arr(listed) = listed else { return Vec::new() };
    let pair = |pair: &Js| match pair {
        Js::Arr(pair) => match pair.as_slice() {
            [source, what] => Some((source.to_number() as usize, what.clone())),
            _ => None,
        },
        _ => None,
    };
    listed.iter().filter_map(pair).collect()
}

fn counts_of(counts: &Js) -> ProjectChatCounts {
    let count = |value: &Js| value.to_number() as i32;
    let of = |key: &str| count(&counts.prop(key));
    let by_owner = counts.prop("byOwner").spread_entries().into_iter();
    ProjectChatCounts {
        total: of("total"),
        running: of("running"),
        queued: of("queued"),
        history: of("history"),
        unread: Some(of("unread")),
        by_owner: by_owner.map(|(owner, chats)| (owner, count(&chats))).collect(),
        partial: counts.prop("partial").truthy(),
    }
}

impl ChatQueue {
    /// `ListChats` with `project_feed`.
    pub async fn feed(
        self: Arc<Self>,
        req: ListChatsRequest,
        asked: ProjectFeedQuery,
    ) -> Result<ListChatsResponse, Answer> {
        if js_trim(&req.project_id).is_empty() {
            let message = "project_id is required with project_feed";
            return Err(refuse(Code::InvalidArgument, message));
        }
        let Store { database, data_dir } = self.reads.store()?;
        let (project, database, query, sources) = blocking(move || {
            let project = req.project_id.clone();
            let known = Known::read(&database, data_dir)?;
            if known.group(&project).is_none() {
                return Err(refuse(Code::NotFound, format!("Project not found: {project}")));
            }
            let query = query_of(&req, &asked)?;
            let sources = sources(&project, &known.run("resolveMembers", &project, vec![])?);
            Ok((project, database, query, sources))
        })
        .await?;
        let contexts = sources.iter().map(|source| self.context(&source.repo_id, false));
        let contexts = try_join_all(contexts).await?;
        blocking(move || {
            let ids = sources.iter().map(|source| source.repo_id.clone()).collect();
            let mut reader = Reader {
                database: &database,
                projects: ProjectChats::new(database.clone()),
                words: text(&query, "q").to_owned(),
                feed: ChatFeed::new(ids, query),
                loaded: sources.iter().map(|_| Loaded::default()).collect(),
                sources,
                shows_bot: contexts.iter().any(|context| context.bot_control),
            };
            // Read even when only finished chats are wanted, so that a chat
            // with a follow-up in the queue isn't listed as finished too.
            for (at, context) in contexts.iter().enumerate() {
                reader.attempt(at, |reader| reader.add_queue(at, &self.queues, context))?;
            }
            reader.answer(&project)
        })
        .await
    }
}
