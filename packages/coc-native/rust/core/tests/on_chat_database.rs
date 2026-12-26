//! The tests of core that open a chat database: on SQLite, and in CI again on
//! Postgres (`COC_TEST_POSTGRES`).
//!
//! One program for many test files: each program links all of core, which takes
//! far longer than its tests. A new file belongs in this list. It gets a
//! `[[test]]` of its own in `Cargo.toml` only when it changes what the whole
//! process shares (environment variables, the working folder) or starts this
//! program again.

#[path = "support/chat_database.rs"]
mod chat_database;

mod chat_move;
mod chat_rules;
mod chat_tools;
mod copy;
mod dream_run;
mod dreams;
mod messaging_state;
mod postgres;
mod process_index;
mod process_mapping;
mod queue_domain;
mod queue_persistence;
mod remote_servers;
mod repos;
mod review_testing;
mod schedule_requests;
mod schedule_store;
mod schedules;
mod storage_stores;
mod store_conversation;
mod store_process;
mod store_process_results;
mod store_prompt_history;
mod store_queue;
mod store_relay;
mod store_search_index;
mod store_search_pr_auto_fix;
mod store_task_group;
mod store_title_search;
mod store_workspace;
mod task_comments;
mod task_queue;
mod trigger_store;
