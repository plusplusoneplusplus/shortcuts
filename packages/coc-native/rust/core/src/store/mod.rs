//! Typed stores over the shared SQLite [`Database`](crate::sqlite::Database).
//!
//! `schema` owns the process database's tables, indexes, triggers and
//! migrations. `process` owns the process store's row queries. Both run on the
//! database's writer connection, synchronously, so a TypeScript
//! `db.transaction` around them keeps its atomicity. Row-to-domain mapping
//! (dates, JSON envelopes, booleans) and the change event bus stay in
//! TypeScript.

pub mod process;
pub mod schema;
mod schema_sql;
