//! The chat mode of each chat job in a queue snapshot, read from its stored
//! chat without its messages.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::sql::{positional, text, text_column, truthy};
use crate::executors::normalize_chat_mode;
use crate::sqlite::{Database, Result};

/// One chat job of the snapshot.
#[derive(Clone, Debug, Default)]
pub struct ChatJob {
    pub process_id: String,
    /// The workspace the job was queued for.
    pub owner: Option<String>,
    /// Its payload is a Ralph task's.
    pub ralph: bool,
    /// The payload's mode.
    pub mode: Option<String>,
}

const SELECT: &str = "SELECT id, type, \
     CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.workspaceId') END AS \"workspaceId\", \
     CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.mode') END AS mode, \
     CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.ralph') = 'object' END AS ralph \
     FROM processes WHERE id IN (SELECT value FROM json_each(?))";

fn normalized(mode: Option<&str>) -> Option<&'static str> {
    normalize_chat_mode(mode.map(Value::from).as_ref())
}

/// The mode of each job, in order; `None` when it is unknown. A stored chat
/// wins over the payload, and one of another workspace answers nothing.
pub fn chat_job_modes(
    database: Option<&Database>,
    jobs: &[ChatJob],
) -> Result<Vec<Option<&'static str>>> {
    let rows = match database {
        Some(database) if !jobs.is_empty() => {
            let ids: HashSet<&str> = jobs.iter().map(|job| job.process_id.as_str()).collect();
            let ids = serde_json::json!(ids);
            database.prepare(SELECT).all(&positional(vec![text(&ids.to_string())]))?
        }
        _ => Vec::new(),
    };
    let stored: HashMap<&str, _> =
        rows.iter().filter_map(|row| Some((text_column(row, "id")?, row))).collect();
    let mode = |job: &ChatJob| match stored.get(job.process_id.as_str()) {
        Some(chat) => {
            let owned =
                job.owner.is_some() && job.owner.as_deref() == text_column(chat, "workspaceId");
            if !owned || text_column(chat, "type") != Some("chat") {
                None
            } else if job.ralph || truthy(chat, "ralph") {
                Some("ralph")
            } else {
                normalized(text_column(chat, "mode"))
            }
        }
        None if job.ralph => Some("ralph"),
        None => normalized(job.mode.as_deref()),
    };
    Ok(jobs.iter().map(mode).collect())
}
