//! Queue routing rules that were logic in coc's `server/queue`:
//! - [`repo_paths`]: `MultiRepoQueueRouter`'s repo id <-> root path registry
//!   (Node `path.resolve` keys, exact then longest-prefix lookups, moves);
//! - [`input`]: `queue-ops`' request checks and their `QueueOpError` texts;
//! - [`create`]: the checks and defaults of a new task;
//! - [`restart`]: the tasks made from other chats, a restart and a summary;
//! - [`message`]: the checks and defaults of a message to a chat;
//! - [`history`]: `queue-ops`' history merge (in-memory rows, then persisted
//!   summaries not seen yet; filters, newest first, the limit).
//!
//! coc keeps the router's bridges, executors, events and queue managers,
//! the store reads and the row serializers. Rows never cross: the merge
//! reads each row's keys and answers indices.
//!
//! `rust/core/tests/fixtures/queue_ops/golden.json` pins the TypeScript this
//! replaced.

pub mod create;
pub mod history;
pub mod input;
pub mod message;
pub mod repo_paths;
pub mod restart;
