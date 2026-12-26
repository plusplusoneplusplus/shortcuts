//! The tests of coc-server that can share a process.
//!
//! One program for many test files: each program links all of coc-server, which
//! takes far longer than its tests. A new file belongs in this list. It gets a
//! `[[test]]` of its own in `Cargo.toml` only when it changes what the whole
//! process shares (environment variables, the working folder).

mod common;

mod accounts;
mod acp_turns;
mod agent_catalog;
mod agent_documents;
mod agent_machines;
mod agent_messages;
mod agent_questions;
mod agent_timers;
mod agent_tools;
mod agent_watch;
mod artifacts_elsewhere;
mod auto_pull;
mod automations;
mod batch;
mod canvas_extensions;
mod chat_delivery;
mod chat_skills;
mod chat_timers;
mod chats;
mod claude_provider;
mod claude_turns;
mod codex_chat_runner;
mod codex_turns;
mod comments;
mod copilot_turns;
mod credentials;
mod event_service;
mod extension_service;
mod files;
mod git_service;
mod host_operations;
mod internal;
mod json;
mod language_servers;
mod mcp_client;
mod mcp_servers;
mod mcp_sign_ins;
mod messaging;
mod messaging_admission;
mod messaging_commands;
mod move_db;
mod opened_pull_requests;
mod own_browser;
mod own_canvases;
mod own_chat_apps;
mod own_chat_ends;
mod own_messages;
mod own_pages;
mod own_phones;
mod own_sandboxes;
mod own_turn_tools;
mod peer_links;
mod phone_ports;
mod project_config;
mod project_notifications;
mod project_replies;
mod projects;
mod prompt_completion;
mod proxy;
mod remote_relay;
mod remote_servers;
mod repo_status;
mod rpc;
mod sandboxes;
mod server_info;
mod server_service;
mod services;
mod settings;
mod share_service;
mod teams_answers;
mod teams_channels;
mod teams_chats;
mod teams_connection;
mod teams_own_commands;
mod teams_reactions;
mod teams_requests;
mod terminals;
mod thread_reports;
mod thread_runs;
mod thread_starts;
mod tool_scripts;
mod turn_after;
mod turn_settings;
mod turn_tools;
mod turn_writes;
mod voice;
mod whatsapp;
mod whatsapp_answers;
mod whatsapp_notices;
mod whatsapp_questions;
mod whatsapp_requests;
mod work_items;
mod wsl_agents;

/// A file in neither list would silently never run.
#[test]
fn every_test_file_runs() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap();
    let (manifest, list) = (read("Cargo.toml"), read("tests/suite.rs"));
    let missing: Vec<String> = std::fs::read_dir(root.join("tests"))
        .unwrap()
        .filter_map(|entry| {
            entry.unwrap().file_name().to_str()?.strip_suffix(".rs").map(str::to_owned)
        })
        .filter(|name| {
            !manifest.lines().any(|line| line == format!("name = \"{name}\""))
                && !list.lines().any(|line| line == format!("mod {name};"))
        })
        .collect();
    assert!(missing.is_empty(), "add to tests/suite.rs: {missing:?}");
}
