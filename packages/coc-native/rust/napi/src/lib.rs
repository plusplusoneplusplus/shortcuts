//! N-API addon exposing CoC's native capabilities to Node.
//!
//! One module per capability, each registering its own classes and functions:
//! adding a capability means adding a module here and nothing else. Every
//! method that touches the filesystem or scans a large in-memory structure
//! returns a real promise backed by an `AsyncTask`, so the work happens on a
//! libuv worker and the Node event loop is never blocked.
//!
//! The logic lives in `coc-native-core`; everything here is marshalling.

#![deny(clippy::all)]
// `cargo clippy --workspace --all-targets` builds this cdylib as a test crate,
// where the N-API proc macro's exported entry points look unused to rustc.
#![cfg_attr(test, allow(dead_code))]

mod acp;
mod acp_freehand;
mod ado;
mod agent_rules;
mod agent_turn;
mod api_core;
mod attachments;
mod base;
mod canvas_extension_host;
mod canvas_extensions;
mod canvas_publication;
mod canvas_store;
mod chat_bindings;
mod chat_tools;
mod claude_cli;
mod claude_options;
mod claude_session;
mod claude_turn;
mod cli_sessions;
mod codex_client;
mod codex_items;
mod codex_rollout;
mod codex_service;
mod comment_resolution;
mod comments;
mod connector;
mod copilot_cli;
mod copilot_http;
mod copilot_request;
mod copilot_trust;
mod copilot_turn;
mod cron;
mod dangerous_command;
mod decisions;
mod devtunnel;
mod dreams;
mod executor_prompts;
mod file_category;
mod forge_ai;
mod forge_git;
mod forge_git_repo;
mod forge_git_services;
mod forge_queue;
mod forge_review;
mod forge_skills;
mod forge_tasks;
mod forge_utils;
mod git;
mod git_file_history;
mod github;
mod image_file;
mod language_server_host;
mod language_server_runtimes;
mod language_servers;
mod live_relays;
mod llm_tool_registry;
mod llm_tools;
mod mcp_bridge;
mod mcp_config;
mod mcp_oauth;
mod messaging;
mod messaging_commands;
mod messaging_state;
mod notes_files;
mod notes_fs;
mod notes_git;
mod notes_index;
mod notes_roots;
mod notes_sync;
mod peer_channel;
mod plugins;
mod preferences;
mod process_store;
mod process_tree;
mod project_activity;
mod provider_rules;
mod providers;
mod pty;
mod pull_requests;
mod queue_scheduler;
mod queue_state;
mod queue_store;
mod queue_support;
mod ralph;
mod ralph_grilling;
mod ralph_run;
mod ralph_session_store;
mod remote_connectors;
mod remote_servers;
mod repo_files;
mod repo_groups;
mod repos;
mod sandbox_cache;
mod sandbox_lifecycle;
mod sandbox_manager;
mod sandbox_names;
mod sandbox_plan;
mod sandbox_quota;
mod sandbox_repo_url;
mod sandboxes;
mod schedule_requests;
mod schedule_store;
mod schedules;
mod server_browser;
mod shared_chat;
mod shared_editor;
mod shared_git;
mod shared_helpers;
mod shared_models;
mod shared_reference;
mod shared_runtime;
mod skills;
mod sqlite;
mod storage_snapshot;
mod storage_stores;
mod task;
mod task_files;
mod task_group_store;
mod teams_receipts;
mod teams_requests;
mod terminal_sessions;
mod transcripts;
mod trigger_fetch;
mod trigger_lifecycle;
mod trigger_store;
mod triggers;
mod usage_cost;
mod voice;
mod warm_scopes;
mod watch;
mod workspace_execution;
mod workspace_id;
mod workspaces;
