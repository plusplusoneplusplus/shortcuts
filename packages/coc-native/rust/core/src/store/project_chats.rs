//! What a project reads and moves in the process database: chat ownership,
//! message search, chat folders and pull request bindings.
//!
//! A chat in a repo that belongs to exactly one project is owned by that
//! project. Moving it changes only its owning workspace: it keeps its id,
//! transcript, provider session and working directory, and the repo it came
//! from is kept in `metadata.migratedFromWorkspaceId`, so it moves back when
//! that no longer holds.

use std::collections::{HashMap, HashSet};

use super::documents;
use crate::postgres::snippet::{snippet, Marks};
use crate::ralph::json::Js;
use crate::sqlite::process_search::sanitize_fts_query;
use crate::sqlite::{Database, Parameters, Result, Row, Value};

/// Most ids in one `IN` list, under SQLite's parameter limit.
const BATCH: usize = 500;

/// Chats that are not running, queued, stopping or bot-controlled.
const IDLE: &str = "status NOT IN ('running', 'queued', 'cancelling') \
                    AND json_extract(metadata, '$.botControl') IS NULL";

fn values(texts: &[&str]) -> Parameters {
    Parameters::Positional(texts.iter().map(|text| Value::Text((*text).to_owned())).collect())
}

fn text(row: &Row, column: &str) -> String {
    match row.get(column) {
        Some(Value::Text(text)) => text.clone(),
        _ => String::new(),
    }
}

/// A chat moved between a repo and its project.
#[derive(Clone, Debug, PartialEq)]
pub struct Move {
    pub id: String,
    pub from: String,
    pub to: String,
    /// The repo, for a chat moved into its project; `None` for one moved back.
    pub origin: Option<String>,
}

pub struct ProjectChats {
    database: Database,
}

impl ProjectChats {
    pub fn new(database: Database) -> Self {
        ProjectChats { database }
    }

    fn all(&self, sql: impl Into<String>, parameters: &[&str]) -> Result<Vec<Row>> {
        self.database.prepare(sql).all(&values(parameters))
    }

    /// The chats of a workspace whose messages hold every word of `query`,
    /// with a snippet of the latest whole-word match, or else a prefix match.
    pub fn search(&self, workspace: &str, query: &str) -> Result<Vec<(String, String)>> {
        let query = sanitize_fts_query(query);
        if query.is_empty() {
            return Ok(Vec::new());
        }
        if self.database.is_postgres() {
            return self.search_postgres(workspace, &query);
        }
        let exact = query.strip_suffix('*');
        let order = if exact.is_some() {
            "conversation_search.rowid NOT IN (SELECT rowid FROM conversation_search WHERE conversation_search MATCH ?), t.turn_index DESC"
        } else {
            "t.turn_index DESC"
        };
        let sql = format!(
            "SELECT t.process_id AS \"processId\",
                 snippet(conversation_search, 0, '', '', '...', 32) AS snippet
             FROM conversation_search
             JOIN conversation_turns t ON t.id = conversation_search.rowid
             JOIN processes p ON p.id = t.process_id
             WHERE conversation_search MATCH ? AND p.workspace_id = ?
                 AND t.interrupted = 0 AND t.deleted_at IS NULL
             ORDER BY {order}"
        );
        let mut parameters = vec![query.as_str(), workspace];
        parameters.extend(exact);
        let rows = self.all(sql, &parameters)?;
        let mut seen = HashSet::new();
        Ok(rows
            .iter()
            .map(|row| (text(row, "processId"), text(row, "snippet")))
            .filter(|(id, _)| seen.insert(id.clone()))
            .collect())
    }

    fn search_postgres(&self, workspace: &str, query: &str) -> Result<Vec<(String, String)>> {
        let exact = query.strip_suffix('*');
        let priority =
            if exact.is_some() { "NOT (cs.words @@ coc_search_query(?))" } else { "false" };
        let sql = format!(
            "SELECT * FROM (
                 SELECT DISTINCT ON (t.process_id) t.process_id, t.turn_index, cs.content, {priority} AS prefix_only
                 FROM coc_search_query(?) AS asked
                 JOIN conversation_search cs ON cs.words @@ asked
                 JOIN conversation_turns t ON t.id = cs.rowid
                 JOIN processes p ON p.id = t.process_id
                 WHERE p.workspace_id = ? AND t.interrupted = 0 AND t.deleted_at IS NULL
                 ORDER BY t.process_id, prefix_only, t.turn_index DESC
             ) AS latest ORDER BY prefix_only, turn_index DESC"
        );
        let mut parameters = Vec::new();
        parameters.extend(exact);
        parameters.extend([query, workspace]);
        let rows = self.all(sql, &parameters)?;
        let marks = Marks { open: "", close: "", cut: "...", words: 32 };
        let shown = |row| (text(row, "process_id"), snippet(&text(row, "content"), query, &marks));
        Ok(rows.iter().map(shown).collect())
    }

    /// The shown chat folder each chat of a workspace is in, as `[chat,
    /// folder id, folder name]`.
    pub fn folders(&self, workspace: &str) -> Result<Vec<[String; 3]>> {
        let rows = self.all(
            "SELECT m.process_id AS chat, g.group_id AS folder, g.title AS name
             FROM task_groups g JOIN task_group_members m
                 ON m.workspace_id = g.workspace_id AND m.group_id = g.group_id
             WHERE g.workspace_id = ? AND g.type = 'chat-folder' AND g.hidden = 0",
            &[workspace],
        )?;
        Ok(rows.iter().map(|row| ["chat", "folder", "name"].map(|c| text(row, c))).collect())
    }

    /// How many pull requests (of any repo) each of these tasks is bound to;
    /// tasks without one are left out.
    pub fn pull_request_counts(&self, tasks: &[String]) -> Result<Vec<(String, i64)>> {
        let mut out = Vec::new();
        for batch in tasks.chunks(BATCH) {
            let marks = vec!["?"; batch.len()].join(",");
            let sql = format!(
                "SELECT task_id, COUNT(DISTINCT pr_id) AS n FROM pull_request_chat_bindings
                 WHERE task_id IN ({marks}) GROUP BY task_id"
            );
            let batch: Vec<&str> = batch.iter().map(String::as_str).collect();
            for row in self.all(sql, &batch)? {
                let n = match row.get("n") {
                    Some(Value::Integer(n)) => *n,
                    _ => 0,
                };
                out.push((text(&row, "task_id"), n));
            }
        }
        Ok(out)
    }

    /// The pull requests a task is bound to, newest first, as `(origin id,
    /// number)`.
    pub fn pull_requests_of(&self, task: &str) -> Result<Vec<(String, String)>> {
        let rows = self.all(
            "SELECT workspace_id AS origin, pr_id AS number FROM pull_request_chat_bindings
             WHERE task_id = ? ORDER BY created_at DESC",
            &[task],
        )?;
        Ok(rows.iter().map(|row| (text(row, "origin"), text(row, "number"))).collect())
    }

    /// Brings chat ownership in line with the projects: moves the idle chats
    /// of each repo in `owners` (repo → project) into its project, and moves
    /// chats back to a registered repo whose reason to move went away. Each
    /// chat's wake-ups and its record in the `pads` collection go with it.
    pub fn reconcile(
        &self,
        owners: &[(String, String)],
        registered: &HashSet<String>,
        pads: &str,
    ) -> Result<Vec<Move>> {
        documents::create_table(&self.database)?;
        let owner: HashMap<&str, &str> =
            owners.iter().map(|(repo, project)| (repo.as_str(), project.as_str())).collect();
        let mut moves = Vec::new();
        // Moved chats only ever live in project (`group-…`) workspaces. The
        // range (`.` follows `-`) keeps this on the workspace index: reading
        // the metadata of every process takes seconds on a large database.
        let migrated = self.all(
            format!(
                "SELECT id, workspace_id,
                     json_extract(metadata, '$.migratedFromWorkspaceId') AS origin
                 FROM processes WHERE workspace_id >= 'group-' AND workspace_id < 'group.'
                     AND json_extract(metadata, '$.migratedFromWorkspaceId') IS NOT NULL
                     AND {IDLE}"
            ),
            &[],
        )?;
        for row in &migrated {
            let (project, origin) = (text(row, "workspace_id"), text(row, "origin"));
            let stays = owner.get(origin.as_str()) == Some(&project.as_str());
            if !stays && registered.contains(&origin) {
                moves.push(Move { id: text(row, "id"), from: project, to: origin, origin: None });
            }
        }
        for (repo, project) in owners {
            let sql = format!("SELECT id FROM processes WHERE workspace_id = ? AND {IDLE}");
            moves.extend(self.all(sql, &[repo])?.iter().map(|row| Move {
                id: text(row, "id"),
                from: repo.clone(),
                to: project.clone(),
                origin: Some(repo.clone()),
            }));
        }
        if moves.is_empty() {
            return Ok(moves);
        }
        self.database.transaction(|| {
            let mut done = Vec::new();
            for change in moves {
                if self.move_chat(&change, pads)? {
                    done.push(change);
                }
            }
            Ok(done)
        })
    }

    /// False when the chat got busy or moved meanwhile.
    fn move_chat(&self, change: &Move, pads: &str) -> Result<bool> {
        let Move { id, from, to, origin } = change;
        let metadata = match origin {
            Some(_) => {
                "json_set(COALESCE(metadata, '{}'), '$.workspaceId', ?1, \
                 '$.migratedFromWorkspaceId', ?4)"
            }
            None => {
                "json_remove(json_set(COALESCE(metadata, '{}'), '$.workspaceId', ?1), \
                 '$.migratedFromWorkspaceId')"
            }
        };
        let sql = format!(
            "UPDATE processes SET workspace_id = ?1, metadata = {metadata}
             WHERE id = ?2 AND workspace_id = ?3 AND {IDLE}"
        );
        let mut parameters = vec![to.as_str(), id, from];
        parameters.extend(origin.as_deref());
        let run = |sql: &str, parameters: &[&str]| -> Result<u64> {
            Ok(self.database.prepare(sql).run(&values(parameters))?.changes)
        };
        if run(&sql, &parameters)? == 0 {
            return Ok(false);
        }
        run(
            "UPDATE wakeups SET workspace_id = ? WHERE process_id = ? AND workspace_id = ?",
            &[to, id, from],
        )?;
        run(
            "UPDATE documents SET workspace_id = ?
             WHERE collection = ? AND workspace_id = ? AND id = ?",
            &[to, pads, from, id],
        )?;
        Ok(true)
    }
}

/// A move as the caller reads it.
pub fn move_js(change: &Move) -> Js {
    Js::obj(vec![
        ("id", Js::str(&change.id)),
        ("from", Js::str(&change.from)),
        ("to", Js::str(&change.to)),
        ("restored", Js::Bool(change.origin.is_none())),
    ])
}
