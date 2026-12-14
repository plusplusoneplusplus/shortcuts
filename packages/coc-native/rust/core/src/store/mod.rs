//! Typed stores over the shared SQLite [`Database`](crate::sqlite::Database).
//!
//! `schema` owns the process database's tables, indexes, triggers and
//! migrations. `process`, `conversation`, `workspace`, `prompt_history` and
//! `relay` own the process store's row queries; `queue` and `task_group` own
//! the queue and task-group stores'. All run on the database's writer
//! connection, synchronously, so a TypeScript `db.transaction` around them
//! keeps its atomicity. Row-to-domain mapping (dates, JSON envelopes,
//! booleans) and the change event bus stay in TypeScript.

pub mod conversation;
pub mod process;
pub mod prompt_history;
pub mod queue;
pub mod relay;
pub mod schema;
mod schema_sql;
mod search_index;
mod sql;
pub mod task_group;
pub mod workspace;
