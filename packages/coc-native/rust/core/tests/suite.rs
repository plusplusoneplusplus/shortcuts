//! The tests of core that can share a process.
//!
//! One program for many test files: each program links all of core, which takes
//! far longer than its tests. A new file belongs in this list. It gets a
//! `[[test]]` of its own in `Cargo.toml` only when it changes what the whole
//! process shares (environment variables, the working folder), starts this
//! program again, or counts on a file lock being free the moment it is let go:
//! a program another test starts can hold a copy of it for an instant.

mod accounts;
mod acp;
mod ado;
mod agent_rules;
mod attachments;
mod canvas_extensions;
mod canvas_publication;
mod canvas_store;
mod claude_cli;
mod claude_query;
mod cli_sessions;
mod codex_app_server;
mod codex_service;
mod comment_resolution;
mod comments;
mod connector;
mod content_search;
mod copilot_cli;
mod cron;
mod dangerous_command;
mod decisions;
mod delegation;
mod devtunnel;
mod devtunnel_manager;
mod executor_decisions;
mod executor_helpers;
mod executor_policies;
mod executor_profile;
mod executor_prompts;
mod forge_ai;
mod forge_connectors;
mod forge_git;
mod forge_queue;
mod forge_queue_runtime;
mod forge_review;
mod forge_skills;
mod forge_skills_io;
mod forge_skills_remote;
mod forge_tasks;
mod forge_tasks_fs;
mod forge_utils;
mod git_blob;
mod git_branch;
mod git_commit;
mod git_config;
mod git_exec;
mod git_file_content;
mod git_file_history;
mod git_log;
mod git_patch;
mod git_range;
mod git_reads;
mod git_remote;
mod git_remote_patch;
mod git_repo;
mod git_rules;
mod git_status;
mod github;
mod language_server_install;
mod language_server_runtimes;
mod language_server_sessions;
mod language_server_toolchains;
mod language_servers;
mod live_relays;
mod llm_tool_registry;
mod llm_tools;
mod lsp_connection;
mod lsp_uri_mapping;
mod mcp_oauth;
mod messaging;
mod messaging_commands;
mod notes_files;
mod notes_fs_content;
mod notes_fs_entry;
mod notes_fs_index_sync;
mod notes_fs_order;
mod notes_fs_path_safety;
mod notes_fs_tree;
mod notes_index;
mod notes_roots;
mod path_contain;
mod plugin_store;
mod plugins;
mod preferences;
mod processes;
mod project_activity;
mod project_threads;
mod pty;
mod pull_requests;
mod queue_edits;
mod queue_gates;
mod queue_history;
mod queue_ops;
mod queue_order;
mod queue_scheduler;
mod queue_state;
mod queue_support;
mod queue_taskstore;
mod ralph;
mod ralph_grilling;
mod ralph_run;
mod remote_connectors;
mod repo_event_diff;
mod repo_files_blob;
mod repo_files_candidates;
mod repo_files_delete;
mod repo_files_indexes;
mod repo_files_listing;
mod repo_files_replace;
mod repo_groups;
mod repo_index_fuzzy;
mod repo_index_refresh;
mod repo_index_score;
mod repo_index_snapshot;
mod repo_index_walk;
mod repo_rules;
mod run_reports;
mod sandbox_hosting;
mod sandbox_manager;
mod sandboxes;
mod schedule_clock_marks;
mod schedule_files;
mod schedule_rules;
mod server_browser;
mod server_git;
mod shared_chat;
mod shared_editor;
mod shared_git;
mod shared_helpers;
mod shared_models;
mod shared_runtime;
mod skill_lists;
mod skills;
mod sqlite;
mod storage_snapshot;
mod store_boundary;
mod store_schema;
mod sync_mirror;
mod sync_reconcile;
mod task_files;
mod teams_relay;
mod teams_requests;
mod terminal_sessions;
mod tool_output;
mod transcripts;
mod trigger_fetch;
mod trigger_lifecycle;
mod triggers;
mod usage_cost;
mod voice;
mod watch_batch;
mod watch_service;
mod workspace_id;
mod workspaces;

/// Cargo doesn't look for test files here (`autotests`), so one that nothing
/// names would never run.
#[test]
fn every_test_file_runs() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap();
    let manifest = read("Cargo.toml");
    let lists = read("tests/suite.rs") + &read("tests/on_chat_database.rs");
    let missing: Vec<String> = std::fs::read_dir(root.join("tests"))
        .unwrap()
        .filter_map(|entry| {
            entry.unwrap().file_name().to_str()?.strip_suffix(".rs").map(str::to_owned)
        })
        .filter(|name| {
            !manifest.lines().any(|line| line == format!("name = \"{name}\""))
                && !lists.lines().any(|line| line == format!("mod {name};"))
        })
        .collect();
    assert!(missing.is_empty(), "add to tests/suite.rs: {missing:?}");
}
