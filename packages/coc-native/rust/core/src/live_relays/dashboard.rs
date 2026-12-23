//! Read-only questions to one open dashboard: which workspaces it shows, and
//! which chats of one workspace match a title.
//!
//! A question goes to the most recently focused dashboard of the owning
//! workspace and fails when that dashboard closes, changes scope or takes more
//! than 10 seconds. An answer must match the question exactly.

use std::collections::HashSet;

use super::{client, count, only_keys, text, unknown, Effects, Ordered};
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::voice::js::trim as js_trim;

struct Dashboard {
    client: u32,
    workspace: String,
    revision: String,
    focused: u64,
}

struct Question {
    client: u32,
    kind: Kind,
}

enum Kind {
    Workspaces,
    Chats(Query),
}

impl Kind {
    fn name(&self) -> &'static str {
        match self {
            Kind::Workspaces => "workspaces",
            Kind::Chats(_) => "chats",
        }
    }

    fn subject(&self) -> &'static str {
        match self {
            Kind::Workspaces => "workspace",
            Kind::Chats(_) => "chat",
        }
    }
}

#[derive(Clone)]
struct Query {
    server: String,
    workspace: String,
    title: String,
    limit: f64,
    offset: f64,
}

impl Query {
    fn read(value: &Js) -> Option<Query> {
        let target = value.prop("target");
        Some(Query {
            server: label(&target, "serverIdentity")?.to_owned(),
            workspace: label(&target, "workspaceId")?.to_owned(),
            title: label(value, "title")?.to_owned(),
            limit: count(value.get("limit")).filter(|limit| (1.0..=100.0).contains(limit))?,
            offset: count(value.get("offset"))?,
        })
    }

    fn target(&self) -> Js {
        Js::obj(vec![
            ("serverIdentity", Js::str(&*self.server)),
            ("workspaceId", Js::str(&*self.workspace)),
        ])
    }

    fn to_js(&self) -> Js {
        Js::obj(vec![
            ("target", self.target()),
            ("title", Js::str(&*self.title)),
            ("limit", Js::Num(self.limit)),
            ("offset", Js::Num(self.offset)),
        ])
    }
}

#[derive(Default)]
pub struct DashboardRelay {
    sequence: u64,
    /// By the socket's own id.
    dashboards: Ordered<String, Dashboard>,
    pending: Ordered<String, Question>,
}

impl DashboardRelay {
    pub fn run(&mut self, op: &Js) -> Result<Js, String> {
        let mut out = Effects::default();
        let mut more = Vec::new();
        match text(op, "op").unwrap_or_default() {
            "advertise" => self.advertise(op, &mut out),
            "disconnect" => {
                self.disconnect(client(op), text(op, "clientId").unwrap_or_default(), &mut out);
            }
            "reply" => self.reply(op, &mut out),
            "ask" => {
                if let Err(why) = self.ask(op, &mut out) {
                    more.push(("refused", Js::str(why)));
                }
            }
            "timeout" => {
                let error = Js::str("Dashboard discovery timed out after 10s");
                self.stop(id(op), ("error", error), &mut out);
            }
            "abort" => self.stop(id(op), ("aborted", true.into()), &mut out),
            "failed" => self.unavailable(id(op), &mut out),
            _ => return Err(unknown(op)),
        }
        Ok(out.answer(more))
    }

    fn advertise(&mut self, op: &Js, out: &mut Effects) {
        let (Some(workspace), Some(revision), Some(Js::Bool(focused))) =
            (label(op, "workspaceId"), label(op, "revision"), op.get("focused"))
        else {
            return;
        };
        let key = text(op, "clientId").unwrap_or_default().to_owned();
        let client = client(op);
        let old = self.dashboards.get(&key);
        let before = old.map_or(0, |old| old.focused);
        let changed = old.filter(|old| {
            old.client != client || old.workspace != workspace || old.revision != revision
        });
        if let Some(old) = changed.map(|old| old.client) {
            self.disconnect(old, &key, out);
        }
        let focused = if *focused {
            self.sequence += 1;
            self.sequence
        } else {
            before
        };
        let (workspace, revision) = (workspace.to_owned(), revision.to_owned());
        self.dashboards.set(key, Dashboard { client, workspace, revision, focused });
    }

    fn disconnect(&mut self, client: u32, key: &str, out: &mut Effects) {
        self.dashboards.0.retain(|(id, dashboard)| id != key || dashboard.client != client);
        let asked = self.pending.0.iter().filter(|(_, question)| question.client == client);
        let ids: Vec<String> = asked.map(|(id, _)| id.clone()).collect();
        for id in ids {
            let error = Js::str("Dashboard discovery scope disconnected or changed");
            self.stop(&id, ("error", error), out);
        }
    }

    fn ask(&mut self, op: &Js, out: &mut Effects) -> Result<(), &'static str> {
        let kind = match op.get("query") {
            None | Some(Js::Undef) => Kind::Workspaces,
            Some(query) => Kind::Chats(Query::read(query).ok_or("Invalid dashboard chat query")?),
        };
        let workspace =
            label(op, "workspaceId").ok_or("Dashboard discovery requires an owning workspace")?;
        // The last of equals would win `max_by_key`; the first one is asked.
        let dashboard = self
            .dashboards
            .values()
            .rev()
            .filter(|dashboard| dashboard.workspace == workspace)
            .max_by_key(|dashboard| dashboard.focused)
            .ok_or("No dashboard is available for this workspace")?;
        let id = id(op);
        let query = match &kind {
            Kind::Workspaces => Js::Undef,
            Kind::Chats(query) => query.to_js(),
        };
        let request = Js::obj(vec![
            ("id", Js::str(id)),
            ("workspaceId", Js::str(workspace)),
            ("revision", Js::str(&*dashboard.revision)),
            ("query", query),
        ]);
        let message = Js::obj(vec![
            ("type", Js::str(format!("dashboard-{}-request", kind.name()))),
            ("request", request),
        ]);
        let failed = Js::obj(vec![("op", Js::str("failed")), ("id", Js::str(id))]);
        let client = dashboard.client;
        self.pending.set(id.to_owned(), Question { client, kind });
        out.send(client, &message, Some(failed));
        Ok(())
    }

    fn reply(&mut self, op: &Js, out: &mut Effects) {
        let reply = op.prop("reply");
        let Some(id) = text(&reply, "id") else { return };
        let kind = text(op, "kind").unwrap_or("workspaces");
        let Some(question) = self
            .pending
            .get(&id.to_owned())
            .filter(|asked| asked.client == client(op) && asked.kind.name() == kind)
        else {
            return;
        };
        let answer = match reply.get("ok") {
            Some(Js::Bool(false)) => return self.unavailable(id, out),
            Some(Js::Bool(true)) => match &question.kind {
                Kind::Workspaces => read_workspaces(&reply.prop("workspaces")),
                Kind::Chats(query) => read_chats(&reply.prop("result"), query),
            },
            _ => return,
        };
        let outcome = answer.map_or_else(
            || {
                let subject = question.kind.subject();
                ("error", Js::str(format!("Invalid dashboard {subject} discovery response")))
            },
            |answer| ("ok", answer),
        );
        self.pending.remove(&id.to_owned());
        out.finish(id, vec![outcome]);
    }

    fn unavailable(&mut self, id: &str, out: &mut Effects) {
        if let Some(question) = self.pending.remove(&id.to_owned()) {
            let subject = question.kind.subject();
            let error = format!("Dashboard {subject} discovery unavailable");
            out.finish(id, vec![("error", Js::str(error))]);
        }
    }

    /// Ends a question and tells its dashboard to forget it.
    fn stop(&mut self, id: &str, outcome: (&str, Js), out: &mut Effects) {
        if let Some(question) = self.pending.remove(&id.to_owned()) {
            out.finish(id, vec![outcome]);
            let cancel =
                Js::obj(vec![("type", Js::str("dashboard-discovery-cancel")), ("id", Js::str(id))]);
            out.send(question.client, &cancel, None);
        }
    }
}

fn id(op: &Js) -> &str {
    text(op, "id").unwrap_or_default()
}

/// Text that is not blank and at most 512 characters.
fn label<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    text(value, key).filter(|text| !js_trim(text).is_empty() && utf16_len(text) <= 512)
}

fn is_server_kind(value: &Js) -> bool {
    matches!(text(value, "serverKind"), Some("local" | "url" | "ssh" | "devtunnel"))
}

fn read_chats(value: &Js, query: &Query) -> Option<Js> {
    const KEYS: [&str; 7] = [
        "target",
        "serverLabel",
        "workspaceLabel",
        "serverKind",
        "verification",
        "total",
        "conversations",
    ];
    let Js::Obj(entries) = value else { return None };
    let target = value.prop("target");
    let Js::Obj(target_entries) = &target else { return None };
    let total = count(value.get("total"))?;
    let Some(Js::Arr(rows)) = value.get("conversations") else { return None };
    let fits = only_keys(entries, &KEYS)
        && only_keys(target_entries, &["serverIdentity", "workspaceId"])
        && text(&target, "serverIdentity") == Some(&*query.server)
        && text(&target, "workspaceId") == Some(&*query.workspace)
        && is_server_kind(value)
        && matches!(text(value, "verification"), Some("verified" | "unverified"))
        && rows.len() as f64 == query.limit.min((total - query.offset).max(0.0));
    if !fits {
        return None;
    }
    let wanted = js_trim(&query.title).to_lowercase();
    let mut ids = HashSet::new();
    let mut conversations = Vec::with_capacity(rows.len());
    for row in rows {
        let Js::Obj(entries) = row else { return None };
        let id = label(row, "processId")?;
        let title = text(row, "title")?;
        if !only_keys(entries, &["processId", "title"])
            || utf16_len(title) > 4096
            || !title.to_lowercase().contains(&wanted)
            || !ids.insert(id)
        {
            return None;
        }
        conversations.push(Js::obj(vec![("processId", Js::str(id)), ("title", Js::str(title))]));
    }
    Some(Js::obj(vec![
        ("target", query.target()),
        ("serverLabel", Js::str(label(value, "serverLabel")?)),
        ("workspaceLabel", Js::str(label(value, "workspaceLabel")?)),
        ("serverKind", value.prop("serverKind")),
        ("verification", value.prop("verification")),
        ("total", Js::Num(total)),
        ("conversations", Js::Arr(conversations)),
    ]))
}

fn read_workspaces(value: &Js) -> Option<Js> {
    const KEYS: [&str; 7] = [
        "serverIdentity",
        "serverLabel",
        "serverKind",
        "workspaceId",
        "workspaceLabel",
        "type",
        "online",
    ];
    let Js::Arr(rows) = value else { return None };
    if rows.len() > 2000 {
        return None;
    }
    let mut seen = HashSet::new();
    let mut workspaces = Vec::with_capacity(rows.len());
    for row in rows {
        let Js::Obj(entries) = row else { return None };
        let workspace = label(row, "workspaceId")?;
        let identity = match row.get("serverIdentity") {
            None => None,
            Some(_) => Some(label(row, "serverIdentity")?),
        };
        // Equal workspace ids on different servers are distinct; unknown owners stay unknown.
        if !only_keys(entries, &KEYS)
            || !matches!(text(row, "type"), Some("repo" | "group"))
            || !is_server_kind(row)
            || !matches!(row.get("online"), Some(Js::Bool(_)))
            || identity.is_some_and(|server| !seen.insert((server, workspace)))
        {
            return None;
        }
        workspaces.push(Js::obj(vec![
            ("serverLabel", Js::str(label(row, "serverLabel")?)),
            ("serverKind", row.prop("serverKind")),
            ("workspaceId", Js::str(workspace)),
            ("workspaceLabel", Js::str(label(row, "workspaceLabel")?)),
            ("type", row.prop("type")),
            ("online", row.prop("online")),
            ("serverIdentity", Js::opt_str(identity)),
        ]));
    }
    Some(Js::Arr(workspaces))
}
