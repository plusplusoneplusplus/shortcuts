//! Native primitives for the CoC server.
//!
//! This crate is the home for any CPU- or filesystem-bound work worth moving
//! out of Node, not for one feature in particular. Each capability is a
//! self-contained module with its own tests, and nothing here depends on Node
//! or N-API, so `cargo test -p coc-native-core` exercises the whole logic layer
//! without a JavaScript runtime. The addon in `../napi` wraps these modules,
//! one thin N-API module per capability.

/// `eprintln!` of the whole crate, in place of the standard one: the line also
/// goes to the log of the process, when it keeps one.
macro_rules! eprintln {
    ($($text:tt)*) => { coc_base::lines::line(&format!($($text)*)) };
}

pub mod accounts;
pub mod acp;
pub mod ado;
pub mod agent_contract;
pub mod agent_rules;
pub mod agent_turn;
pub mod agent_work;
pub mod attachments;
pub mod canvas;
pub mod canvas_extensions;
pub mod chat_tools;
pub mod child_process;
pub mod claude;
pub mod cli_sessions;
pub mod cloud_storage;
pub mod codex;
pub mod comment_resolution;
pub mod comments;
pub mod config_file;
pub mod connector;
pub mod content_search;
pub mod copilot;
pub mod copilot_http;
pub mod cron;
pub mod dangerous_command;
pub mod decisions;
pub mod delegation;
pub mod devtunnel;
pub mod dreams;
pub mod executors;
pub mod file_category;
pub mod forge_ai;
pub mod forge_connectors;
pub mod forge_git;
pub mod forge_queue;
pub mod forge_review;
pub mod forge_skills;
pub mod forge_tasks;
pub mod forge_utils;
pub mod git;
pub mod git_file_content;
pub mod git_file_history;
pub mod github;
pub mod image_file;
pub mod js_schema;
pub mod js_value;
pub mod js_yaml;
pub mod js_yaml_load;
pub mod jsonrpc_stdio;
pub mod language_servers;
pub mod linked_prs;
pub mod live_relays;
pub mod llm_tool_registry;
pub mod llm_tools;
pub mod mcp_bridge;
pub mod mcp_client;
pub mod mcp_config;
pub mod mcp_oauth;
pub mod messaging;
pub mod notes_files;
pub mod notes_fs;
pub mod notes_git;
pub mod notes_index;
pub mod notes_roots;
pub mod notes_sync;
pub mod peer_channel;
pub mod plugins;
pub mod postgres;
pub mod preferences;
pub mod private_folder;
#[cfg(windows)]
pub mod process_job;
pub mod process_tree;
pub mod processes;
pub mod project_activity;
pub mod provider_rules;
pub mod providers;
pub mod pty;
pub mod queue_ops;
pub mod queue_scheduler;
pub mod queue_state;
pub mod queue_support;
pub mod ralph;
mod refusal;
pub mod remote_connectors;
pub mod remote_servers;
pub mod repo_files;
pub mod repo_groups;
pub mod repo_index;
pub mod repos;
pub mod review_testing;
pub mod sandbox_cache;
pub mod sandbox_lifecycle;
pub mod sandbox_manager;
pub mod sandbox_names;
pub mod sandbox_plan;
pub mod sandbox_quota;
pub mod sandbox_repo_url;
pub mod sandboxes;
pub mod saved_environments;
pub mod schedules;
pub mod server_browser;
pub mod server_git;
pub mod settings_files;
pub mod shared_chat;
pub mod shared_editor;
pub mod shared_git;
pub mod shared_helpers;
pub mod shared_models;
pub mod shared_reference;
pub mod shared_runtime;
pub mod skills;
pub mod sqlite;
pub mod storage_snapshot;
pub mod store;
pub mod symbol_index;
pub mod task_files;
pub mod task_queue;
pub mod terminal_sessions;
pub mod thread_moves;
pub mod tool_result;
pub mod tool_script;
pub mod transcripts;
pub mod triggers;
pub mod usage_cost;
pub mod voice;
pub mod warm_scopes;
pub mod watch;
pub mod workspace_id;
pub mod workspaces;
pub mod worktrees;
