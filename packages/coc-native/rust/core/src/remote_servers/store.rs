//! The saved remote servers: machine-wide records in the `remote-servers`
//! collection of the `documents` table.

use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap};
use std::sync::LazyLock;

use regex::Regex;
use url::Url;

use super::{filled, text, text_of};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;
use crate::repo_groups::values::date_parse;
use crate::sqlite::{self, Database, Parameters, Row, Value};
use crate::store::search_index::{THREAD_RESULT_PREFIX, THREAD_RESULT_RECEIPT_PREFIX};

const COLLECTION: &str = "remote-servers";

const CREATE_DOCUMENTS_TABLE: &str = "
    CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, workspace_id, id)
    )
";

/// Before this, an SSH forward that failed could be mistaken for an existing
/// connection (2026-12-22T06:39:51Z).
const FORWARD_FAILURE_REGRESSION_AT: f64 = 1_797_921_591_000.0;

/// Why a change was not made.
#[derive(Debug)]
pub enum StoreError {
    /// The message for the user.
    Invalid(String),
    Database(sqlite::Error),
}

impl From<sqlite::Error> for StoreError {
    fn from(error: sqlite::Error) -> Self {
        StoreError::Database(error)
    }
}

type Checked<T> = Result<T, String>;

fn string_field<'a>(value: &'a Js, name: &str) -> Checked<&'a str> {
    let Js::Str(text) = value else { return Err(format!("{name} must be a string")) };
    Some(js_trim(text)).filter(|text| !text.is_empty()).ok_or_else(|| format!("{name} is required"))
}

/// A host alias or `user@host` as `ssh` takes it, never one of its options.
fn normalize_ssh_host(value: &Js) -> Checked<Js> {
    let host = string_field(value, "host")?;
    if host.starts_with('-') {
        return Err("host must not start with \"-\"".into());
    }
    Ok(Js::str(host))
}

/// An absolute http(s) URL without trailing slashes.
pub fn normalize_url(value: &Js) -> Checked<String> {
    let Js::Str(text) = value else { return Err("url must be a string".into()) };
    let trimmed = js_trim(text).trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("url is required".into());
    }
    let url = Url::parse(trimmed).map_err(|_| "url must be a valid absolute URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("url must use http or https".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

pub fn normalize_tunnel_id(value: &Js) -> Checked<String> {
    static TUNNEL_ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").expect("a valid pattern")
    });
    let id = string_field(value, "tunnelId")?;
    if !TUNNEL_ID.is_match(id) {
        return Err(
            "tunnelId may contain only letters, numbers, dots, underscores, and hyphens".into()
        );
    }
    Ok(id.to_owned())
}

/// `parseInt(text, 10)` for a port: the leading digits.
fn leading_number(text: &str) -> Option<f64> {
    let text = js_trim(text);
    let digits = text.strip_prefix('+').unwrap_or(text);
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    digits[..end].parse().ok()
}

pub fn normalize_local_port(value: &Js) -> Checked<f64> {
    let port = match value {
        Js::Num(port) => Some(*port),
        Js::Str(text) => leading_number(text),
        _ => None,
    };
    port.filter(|port| port.fract() == 0.0 && (1.0..=65535.0).contains(port))
        .ok_or_else(|| "localPort must be an integer between 1 and 65535".into())
}

const KINDS: &str = "kind must be \"url\", \"devtunnel\", or \"ssh\"";

fn require_object(value: &Js) -> Checked<()> {
    match value {
        Js::Obj(_) => Ok(()),
        _ => Err("Request body must be a JSON object".into()),
    }
}

/// The checked fields of a new server: `kind`, `label` and its address.
pub fn create_input(value: &Js) -> Checked<Js> {
    require_object(value)?;
    let kind = value.prop("kind");
    let address = |label: Js, fields: Vec<(&str, Js)>| {
        Js::obj([vec![("kind", kind.clone()), ("label", label)], fields].concat())
    };
    let label = || string_field(&value.prop("label"), "label").map(Js::str);
    match text_of(&kind).as_deref() {
        Some("url") => {
            Ok(address(label()?, vec![("url", Js::Str(normalize_url(&value.prop("url"))?))]))
        }
        Some("devtunnel") => {
            let label = label()?;
            let id = normalize_tunnel_id(&value.prop("tunnelId"))?;
            Ok(address(label, vec![("tunnelId", Js::Str(id))]))
        }
        Some("ssh") => {
            let label = label()?;
            let host = normalize_ssh_host(&value.prop("host"))?;
            let port = Js::Num(normalize_local_port(&value.prop("localPort"))?);
            Ok(address(label, vec![("host", host), ("localPort", port)]))
        }
        _ => Err(KINDS.into()),
    }
}

/// The checked fields of a change; at least one.
fn update_input(value: &Js) -> Checked<Js> {
    require_object(value)?;
    let mut patch = Js::Obj(Vec::new());
    if let Some(label) = value.get("label") {
        patch.set("label", Js::str(string_field(label, "label")?));
    }
    if let Some(kind) = value.get("kind") {
        if !matches!(text_of(kind).as_deref(), Some("url" | "devtunnel" | "ssh")) {
            return Err(KINDS.into());
        }
        patch.set("kind", kind.clone());
    }
    if let Some(url) = value.get("url") {
        patch.set("url", Js::Str(normalize_url(url)?));
    }
    if let Some(id) = value.get("tunnelId") {
        patch.set("tunnelId", Js::Str(normalize_tunnel_id(id)?));
    }
    if let Some(host) = value.get("host") {
        patch.set("host", normalize_ssh_host(host)?);
    }
    if let Some(port) = value.get("localPort") {
        patch.set("localPort", Js::Num(normalize_local_port(port)?));
    }
    match &patch {
        Js::Obj(fields) if fields.is_empty() => {
            Err("Request body must contain at least one editable field".into())
        }
        _ => Ok(patch),
    }
}

/// `server` with a checked `patch`. A new kind needs its own address; a
/// changed address forgets the identities learned through the old one.
fn updated(server: &Js, patch: &Js, now: f64) -> Checked<Js> {
    let choose = |key: &str| patch.get(key).cloned().unwrap_or_else(|| server.prop(key));
    let kind = choose("kind");
    let kind_text = kind.js_string();
    let same_kind = server.prop("kind") == kind;
    let address = |key: &str| {
        let value = patch.get(key).cloned();
        let value = value.or_else(|| server.get(key).filter(|_| same_kind).cloned());
        value
            .filter(|value| value.truthy())
            .ok_or_else(|| format!("{key} is required when kind is \"{kind_text}\""))
    };
    let mut fields =
        vec![("id", server.prop("id")), ("kind", kind.clone()), ("label", choose("label"))];
    let same = match kind_text.as_str() {
        "url" => {
            let url = address("url")?;
            let same = same_kind && server.prop("url") == url;
            fields.push(("url", url));
            same
        }
        "devtunnel" => {
            let tunnel = address("tunnelId")?;
            let same = same_kind && server.prop("tunnelId") == tunnel;
            fields.push(("tunnelId", tunnel));
            same
        }
        _ => {
            let (host, port) = (address("host")?, address("localPort")?);
            let same = same_kind && server.prop("host") == host && server.prop("localPort") == port;
            let identity = if same { server.prop("expectedIdentity") } else { Js::Undef };
            fields.extend([("host", host), ("localPort", port), ("expectedIdentity", identity)]);
            same
        }
    };
    let known = if same { server.prop("knownIdentity") } else { Js::Undef };
    fields.extend([
        ("knownIdentity", known),
        ("addedAt", server.prop("addedAt")),
        ("updatedAt", Js::Num(now)),
    ]);
    Ok(Js::obj(fields))
}

fn values(texts: &[&str]) -> Parameters {
    Parameters::Positional(texts.iter().map(|text| Value::Text((*text).to_owned())).collect())
}

fn column(row: &Row, name: &str) -> String {
    match row.get(name) {
        Some(Value::Text(text)) => text.clone(),
        _ => String::new(),
    }
}

pub struct RemoteServerStore {
    database: Database,
}

impl RemoteServerStore {
    pub fn new(database: Database) -> sqlite::Result<Self> {
        database.exec(CREATE_DOCUMENTS_TABLE)?;
        Ok(RemoteServerStore { database })
    }

    /// Every saved server, oldest first.
    pub fn list(&self) -> Result<Vec<Js>, StoreError> {
        let rows = self
            .database
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = '' ORDER BY id",
            )
            .all(&values(&[COLLECTION]))?;
        let mut servers =
            rows.iter().map(|row| parse(&column(row, "json"))).collect::<Result<Vec<_>, _>>()?;
        servers.sort_by(|a, b| {
            let added = |server: &Js| server.prop("addedAt").to_number();
            added(a)
                .partial_cmp(&added(b))
                .unwrap_or(Ordering::Equal)
                .then_with(|| locale_compare(&text(a, "id"), &text(b, "id")))
        });
        Ok(servers)
    }

    fn get(&self, id: &str) -> Result<Option<Js>, StoreError> {
        self.database
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = '' AND id = ?",
            )
            .get(&values(&[COLLECTION, id]))?
            .map(|row| parse(&column(&row, "json")))
            .transpose()
    }

    fn put(&self, server: &Js, now: f64) -> Result<(), StoreError> {
        let json = server.stringify().unwrap_or_default();
        let texts = [COLLECTION, "", &text(server, "id"), &json];
        let mut parameters: Vec<Value> =
            texts.iter().map(|text| Value::Text((*text).to_owned())).collect();
        parameters.push(Value::Integer(now as i64));
        self.database
            .prepare(
                "INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            )
            .run(&Parameters::Positional(parameters))?;
        Ok(())
    }

    pub fn create(&self, input: &Js, id: &str, now: f64) -> Result<Js, StoreError> {
        let input = create_input(input).map_err(StoreError::Invalid)?;
        let mut fields = vec![("id".to_owned(), Js::str(id))];
        fields.extend(input.spread_entries());
        fields.extend([("addedAt".into(), Js::Num(now)), ("updatedAt".into(), Js::Num(now))]);
        let server = Js::Obj(fields);
        self.put(&server, now)?;
        Ok(server)
    }

    pub fn update(&self, id: &str, patch: &Js, now: f64) -> Result<Js, StoreError> {
        let patch = update_input(patch).map_err(StoreError::Invalid)?;
        self.database.transaction_with(|| {
            let server = self
                .get(id)?
                .ok_or_else(|| StoreError::Invalid(format!("Remote server not found: {id}")))?;
            let next = updated(&server, &patch, now).map_err(StoreError::Invalid)?;
            self.put(&next, now)?;
            Ok(next)
        })?
    }

    /// Keeps the identity seen through an SSH `server`'s own forward, unless
    /// its endpoint changed meanwhile. Answers whether anything was written.
    pub fn remember_identity(
        &self,
        server: &Js,
        identity: &str,
        now: f64,
    ) -> Result<bool, StoreError> {
        self.database.transaction_with(|| {
            let Some(mut current) = self.get(&text(server, "id"))? else { return Ok(false) };
            let same = |key: &str| current.prop(key) == server.prop(key);
            if current.prop("kind") != Js::str("ssh")
                || !same("host")
                || !same("localPort")
                || current.prop("expectedIdentity") == Js::str(identity)
            {
                return Ok(false);
            }
            current.set("expectedIdentity", Js::str(identity));
            self.put(&current, now)?;
            Ok(true)
        })?
    }

    /// Keeps the identity `server` last answered with, so it is still known
    /// while the server is offline, also after a restart; unless its address
    /// changed meanwhile. Answers whether anything was written.
    pub fn remember_known_identity(
        &self,
        server: &Js,
        identity: &str,
        now: f64,
    ) -> Result<bool, StoreError> {
        self.database.transaction_with(|| {
            let Some(mut current) = self.get(&text(server, "id"))? else { return Ok(false) };
            let same = |key: &str| current.prop(key) == server.prop(key);
            if !same("kind")
                || !same("url")
                || !same("tunnelId")
                || !same("host")
                || !same("localPort")
                || current.prop("knownIdentity") == Js::str(identity)
            {
                return Ok(false);
            }
            current.set("knownIdentity", Js::str(identity));
            self.put(&current, now)?;
            Ok(true)
        })?
    }

    /// Removes a server; answers its record.
    pub fn remove(&self, id: &str) -> Result<Option<Js>, StoreError> {
        self.database.transaction_with(|| {
            let removed = self.get(id)?;
            self.database
                .prepare(
                    "DELETE FROM documents WHERE collection = ? AND workspace_id = '' AND id = ?",
                )
                .run(&values(&[COLLECTION, id]))?;
            Ok(removed)
        })?
    }

    /// Fills in the identity of SSH servers saved before identities were, from
    /// the thread results they sent. Answers whether anything was written.
    pub fn recover_identities(&self, now: f64) -> Result<bool, StoreError> {
        let servers: Vec<Js> = self
            .list()?
            .into_iter()
            .filter(|s| s.prop("kind") == Js::str("ssh") && !s.prop("expectedIdentity").truthy())
            .collect();
        if servers.is_empty() {
            return Ok(false);
        }
        let identities = self.legacy_identities(&servers)?;
        self.database.transaction_with(|| {
            let mut wrote = false;
            for server in &servers {
                if let Some(identity) = identities.get(&text(server, "id")) {
                    wrote |= self.remember_identity(server, identity, now)?;
                }
            }
            Ok(wrote)
        })?
    }

    /// The identity of each of these servers that its threads' reports agree
    /// on. Only reports this server wrote, of a thread still linked to it,
    /// count; one must be from before forward failures could mislead.
    fn legacy_identities(&self, servers: &[Js]) -> Result<HashMap<String, String>, StoreError> {
        let wanted: HashMap<String, &Js> = servers.iter().map(|s| (text(s, "id"), s)).collect();
        let rows = self
            .database
            .prepare("SELECT json FROM documents WHERE collection = 'remote-project-chats'")
            .all(&Parameters::None)?;
        // (project, parent chat) -> thread id -> link
        let mut parents: HashMap<(String, String), HashMap<String, Js>> = HashMap::new();
        for row in &rows {
            let link = parse(&column(row, "json"))?;
            let Some(parent) = filled(&link, "parentProcessId") else { continue };
            if wanted.contains_key(&text(&link, "serverId")) {
                let threads = parents.entry((text(&link, "projectId"), parent)).or_default();
                threads.insert(text(&link, "id"), link);
            }
        }
        /// Every identity seen, and those seen in time.
        #[derive(Default)]
        struct Seen {
            all: BTreeSet<String>,
            trusted: BTreeSet<String>,
        }
        let mut seen: HashMap<String, Seen> = HashMap::new();
        let reports = self.database.prepare(
            "SELECT t.content, t.relay_request_id AS receipt, t.timestamp
             FROM conversation_turns t JOIN processes p ON p.id = t.process_id
             WHERE p.workspace_id = ? AND t.process_id = ? AND t.role = 'user'
               AND t.relay_request_id LIKE 'thread-report-%' AND t.content LIKE ?",
        );
        for ((project, parent), threads) in &parents {
            let like = format!("%{THREAD_RESULT_PREFIX}%");
            for row in reports.all(&values(&[project, parent, &like]))? {
                let at = date_parse(&column(&row, "timestamp"));
                if !is_receipt(&column(&row, "receipt")) || !at.is_finite() {
                    continue;
                }
                for thread in reported_threads(&column(&row, "content")) {
                    let (Some(id), Some(identity)) = (
                        text_of(&thread.prop("threadId")),
                        text_of(&thread.prop("serverIdentity")),
                    ) else {
                        continue;
                    };
                    let Some(link) = threads.get(&id) else { continue };
                    if js_trim(&identity).is_empty() {
                        continue;
                    }
                    let server = wanted[&text(link, "serverId")];
                    let found = seen.entry(text(server, "id")).or_default();
                    let in_time = at >= server.prop("updatedAt").to_number()
                        && at < FORWARD_FAILURE_REGRESSION_AT;
                    let exact = matches!(link.prop("processId"), Js::Str(_))
                        && thread.prop("workspaceId") == link.prop("workspaceId")
                        && thread.prop("processId") == link.prop("processId");
                    if in_time && exact {
                        found.trusted.insert(identity.clone());
                    }
                    found.all.insert(identity);
                }
            }
        }
        Ok(seen
            .into_iter()
            .filter(|(_, found)| found.all.len() == 1 && found.trusted.len() == 1)
            .filter_map(|(id, found)| found.all.into_iter().next().map(|identity| (id, identity)))
            .collect())
    }
}

fn parse(json: &str) -> Result<Js, StoreError> {
    Js::parse(json).ok_or_else(|| StoreError::Invalid("a saved record is not valid JSON".into()))
}

fn is_receipt(id: &str) -> bool {
    id.strip_prefix(THREAD_RESULT_RECEIPT_PREFIX).is_some_and(|hash| {
        hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// The threads a stored result message reports on.
fn reported_threads(content: &str) -> Vec<Js> {
    let Some((_, json)) = content.split_once(THREAD_RESULT_PREFIX) else { return Vec::new() };
    let Some(payload) = Js::parse(json) else { return Vec::new() };
    let results = match payload.prop("results") {
        Js::Arr(results) => results,
        _ => vec![payload],
    };
    results.iter().map(|result| result.prop("thread")).collect()
}
