//! The process-store recovery and cleanup decisions coc's
//! `server/processes` made in TypeScript: the restart intent file and how a
//! shutdown's runs are classified at startup (`restart_intent`), the chat
//! auto-compact state machine (`auto_compact`), which running queue tasks are
//! stale (`stale_tasks`), the orphaned output / queue entry cleanup
//! (`output_pruner`), ending what a chat left running (`background_commands`),
//! what a chat's guards and changes allow (`chat_rules`),
//! how a message names the chat that sent it (`relay_sender`) and the task that
//! gives a waiting message its turn (`waiting_message`).
//!
//! Every function is pure except the file IO the TypeScript did through
//! Node's `fs`, and the process list. Store reads and writes, admission locks and queue calls stay
//! with the caller (`packages/coc-native/src/processes.ts` and coc), which
//! hands in plain values and applies the plans returned here.

pub mod auto_compact;
pub mod background_commands;
pub mod chat_rules;
pub mod output_pruner;
pub mod relay_sender;
pub mod restart_intent;
pub mod stale_tasks;
pub mod waiting_message;

use crate::transcripts::json::Json;

/// `typeof value === 'string' && value.trim() ? value : undefined`.
pub(crate) fn non_blank(value: Option<&Json>) -> Option<&str> {
    value.and_then(Json::as_str).filter(|s| !crate::schedules::js_trim(s).is_empty())
}
