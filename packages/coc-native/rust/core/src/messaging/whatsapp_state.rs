//! What the WhatsApp bridge remembers: the selected repo and chat of the
//! account, the ids of its own messages, and one receipt per bound request.

use super::files::{self, count, filled, flag_or_absent, json, replace_file, strings, Saved};
use crate::preferences::Val;

/// Own message ids kept, so an echo is never taken for a request.
const MAX_OUTBOUND_IDS: usize = 2_000;

const INVALID_SELECTION: &str = "Invalid WhatsApp selection state";
const INVALID_RECEIPTS: &str = "Invalid WhatsApp binding receipts";

/// The account-wide selection file. A change stays in memory even when saving
/// it fails, and the failure is the caller's.
pub struct WhatsAppSelection {
    file: String,
    state: Val,
}

impl WhatsAppSelection {
    pub fn open(file: &str) -> Result<Self, String> {
        let state = match files::read_json(file) {
            Ok(Saved::Missing) => Val::Obj(vec![
                ("selectedRepo".into(), Val::Null),
                ("topics".into(), Val::empty_obj()),
                ("outboundIds".into(), Val::Arr(Vec::new())),
            ]),
            Ok(Saved::Value(state)) if valid_selection(&state) => state,
            _ => return Err(INVALID_SELECTION.into()),
        };
        Ok(Self { file: file.into(), state })
    }

    pub fn selected_repo(&self) -> Option<&str> {
        self.state.get("selectedRepo").and_then(Val::as_str)
    }

    /// The chat selected in `workspace_id`.
    pub fn topic(&self, workspace_id: &str) -> Option<&str> {
        self.state.get("topics").and_then(|topics| topics.get(workspace_id)).and_then(Val::as_str)
    }

    pub fn select_repo(&mut self, workspace_id: &str) -> Result<(), String> {
        self.state.set("selectedRepo", Val::Str(workspace_id.into()));
        self.save()
    }

    pub fn select_topic(
        &mut self,
        workspace_id: &str,
        process_id: Option<&str>,
    ) -> Result<(), String> {
        if let Some(topics) = self.state.get_mut("topics") {
            topics.set(workspace_id, process_id.map_or(Val::Null, |id| Val::Str(id.into())));
        }
        self.save()
    }

    pub fn is_outbound(&self, message_id: &str) -> bool {
        match self.state.get("outboundIds") {
            Some(Val::Arr(ids)) => ids.iter().any(|id| id.as_str() == Some(message_id)),
            _ => false,
        }
    }

    pub fn record_outbound(&mut self, message_id: &str) -> Result<(), String> {
        if message_id.is_empty() {
            return Err("WhatsApp send did not return a message ID".into());
        }
        if let Some(Val::Arr(ids)) = self.state.get_mut("outboundIds") {
            ids.push(Val::Str(message_id.into()));
            if ids.len() > MAX_OUTBOUND_IDS {
                ids.remove(0);
            }
        }
        self.save()
    }

    fn save(&self) -> Result<(), String> {
        replace_file(&self.file, &json(&self.state))
    }
}

fn valid_selection(state: &Val) -> bool {
    state.get("topics").is_some_and(Val::is_obj)
        && strings(state.get("outboundIds")).is_some()
        && matches!(state.get("selectedRepo"), Some(Val::Null | Val::Str(_)))
}

/// The receipts of `workspace_id` in `file`, as JSON; `[]` without a file.
pub fn read_receipts(file: &str, workspace_id: &str) -> Result<String, String> {
    match files::read_json(file) {
        Ok(Saved::Missing) => Ok("[]".into()),
        Ok(Saved::Value(Val::Arr(rows)))
            if rows.iter().all(|row| valid_receipt(row, workspace_id)) =>
        {
            Ok(json(&Val::Arr(rows)))
        }
        _ => Err(INVALID_RECEIPTS.into()),
    }
}

fn valid_receipt(row: &Val, workspace_id: &str) -> bool {
    let text = |key: &str| row.get(key).and_then(Val::as_str);
    let ids_or_absent = |key: &str| row.get(key).is_none() || strings(row.get(key)).is_some();
    text("workspaceId") == Some(workspace_id)
        && filled(row.get("groupJid"))
        && ["processId", "taskId", "inboundId"].into_iter().all(|key| text(key).is_some())
        && strings(row.get("outboundIds")).is_some()
        && ids_or_absent("questionIds")
        && ids_or_absent("sourceMessageIds")
        && flag_or_absent(row.get("notice"))
        && flag_or_absent(row.get("admissionPending"))
        && count(row.get("nextPart")).is_some()
        && matches!(text("status"), Some("queued" | "sending" | "delivered"))
        && (row.get("releaseState").is_none()
            || matches!(text("releaseState"), Some("releasing" | "released")))
}
