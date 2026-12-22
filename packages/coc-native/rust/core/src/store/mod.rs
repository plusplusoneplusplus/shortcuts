//! Typed stores over the shared SQLite [`Database`](crate::sqlite::Database).
//!
//! `schema` owns the process database's tables, indexes, triggers and
//! migrations. `process`, `conversation`, `workspace`, `prompt_history` and
//! `relay` own the process store's row queries; `queue` and `task_group` own
//! the queue and task-group stores'. All run on the database's writer
//! connection, synchronously, so a TypeScript `db.transaction` around them
//! keeps its atomicity. `tool_output` packs each turn's shared tool args and
//! results on insert and resolves them on every turn read. `queue_domain` and
//! `task_group_domain` map queue and task-group rows to and from forge's
//! domain objects. The process store's row-to-domain mapping (dates, JSON
//! envelopes, booleans) and the change event bus stay in TypeScript.

pub mod conversation;
pub mod process;
pub mod prompt_history;
pub mod queue;
pub mod queue_domain;
mod raw_json;
pub mod relay;
pub mod schema;
mod schema_sql;
mod search_index;
mod sql;
pub mod task_group;
pub mod task_group_domain;
pub mod tool_output;
pub mod workspace;
