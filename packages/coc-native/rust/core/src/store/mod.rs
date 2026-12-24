//! Typed stores over the shared SQLite [`Database`](crate::sqlite::Database).
//!
//! `schema` owns the process database's tables, indexes, triggers and
//! migrations. `process`, `conversation`, `workspace`, `prompt_history` and
//! `relay` own the process store's row queries; `queue`, `task_group` and
//! `trigger` own the queue, task-group and trigger stores'; `cron` and
//! `schedule_run` own the cron, wakeup and schedule-run rows; `documents`,
//! `tool_inventory` and `turn_performance` own the generic JSON records, each
//! chat's latest tool inventory and the per-turn timings; `chat_pads` keeps
//! each chat's pad in `documents`. `project_chats` moves chats between repos
//! and projects, `thread_resolves` keeps the threads that asked to be resolved
//! and `wipe` empties tables. All run on the database's writer connection,
//! synchronously, so a TypeScript `db.transaction` around them keeps its
//! atomicity. `chat_move` takes a chat to another server. `tool_output` packs each turn's shared tool args and
//! results on insert and resolves them on every turn read. `domain` maps rows
//! to and from forge's domain JSON (metadata envelope, flags, tool calls) and
//! `process_ops` answers in it; `queue_domain` and `task_group_domain` do the
//! same for queue and task-group rows. Turning date strings into `Date`s and
//! the change event bus stay in TypeScript.

pub mod chat_bindings;
pub mod chat_layout;
pub mod chat_move;
pub mod chat_pads;
pub mod conversation;
pub mod copy;
pub mod cron;
pub mod documents;
pub mod domain;
pub mod job_modes;
pub mod note_chat;
pub mod process;
pub mod process_index;
pub mod process_ops;
pub mod project_chats;
pub mod prompt_history;
pub mod queue;
pub mod queue_domain;
pub mod queue_persistence;
mod raw_json;
pub mod relay;
pub mod schedule_run;
pub mod schema;
mod schema_sql;
pub(crate) mod search_index;
mod sql;
pub mod task_group;
pub mod task_group_domain;
pub mod thread_resolves;
pub mod tool_inventory;
pub mod tool_output;
pub mod trigger;
pub mod turn_performance;
pub mod wipe;
pub mod workspace;
