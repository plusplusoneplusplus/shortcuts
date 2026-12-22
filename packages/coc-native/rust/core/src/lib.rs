//! Native primitives for the CoC server.
//!
//! This crate is the home for any CPU- or filesystem-bound work worth moving
//! out of Node, not for one feature in particular. Each capability is a
//! self-contained module with its own tests, and nothing here depends on Node
//! or N-API, so `cargo test -p coc-native-core` exercises the whole logic layer
//! without a JavaScript runtime. The addon in `../napi` wraps these modules,
//! one thin N-API module per capability.

pub mod acp;
pub mod ado;
pub mod agent_contract;
pub mod agent_turn;
pub mod canvas;
pub mod canvas_extensions;
pub mod child_process;
pub mod claude;
pub mod codex;
pub mod comment_resolution;
pub mod comments;
pub mod connector;
pub mod content_search;
pub mod copilot;
pub mod copilot_http;
pub mod cron;
pub mod dangerous_command;
pub mod devtunnel;
pub mod dreams;
pub mod forge_ai;
pub mod forge_connectors;
pub mod forge_git;
pub mod forge_queue;
pub mod forge_review;
pub mod forge_skills;
pub mod forge_tasks;
pub mod forge_utils;
pub mod git;
pub mod github;
pub mod image_file;
pub mod js_yaml;
pub mod jsonrpc_stdio;
pub mod language_servers;
pub mod llm_tool_registry;
pub mod llm_tools;
pub mod mcp_bridge;
pub mod mcp_config;
pub mod mcp_oauth;
pub mod messaging;
pub mod notes_fs;
pub mod notes_git;
pub mod notes_index;
pub mod notes_roots;
pub mod notes_sync;
pub mod peer_channel;
pub mod plugins;
pub mod preferences;
pub mod process_tree;
pub mod project_activity;
pub mod providers;
pub mod pty;
pub mod queue_scheduler;
pub mod queue_state;
pub mod ralph;
pub mod remote_connectors;
pub mod repo_files;
pub mod repo_groups;
pub mod repo_index;
pub mod repos;
pub mod sandbox_cache;
pub mod sandbox_lifecycle;
pub mod sandbox_manager;
pub mod sandbox_names;
pub mod sandbox_plan;
pub mod sandbox_quota;
pub mod sandbox_repo_url;
pub mod schedules;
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
pub mod terminal_sessions;
pub mod tool_result;
pub mod transcripts;
pub mod triggers;
pub mod usage_cost;
pub mod voice;
pub mod warm_scopes;
pub mod watch;
pub mod workspace_id;
pub mod workspaces;
