//! A definition as the host uses it: the JSON it came as plus the fields the
//! host reads, and the runtime an adapter filled in for one project root.

use std::collections::HashMap;

use serde::Deserialize;

use super::HostFacts;
use crate::language_servers::ordered::OrderedObject;
use crate::language_servers::prime_document::PrimeDefinition;
use crate::language_servers::runtimes::{
    explain_missing_node, prepare_runtime, resolve_definition_root, DefinitionView,
};
use crate::language_servers::selection::SelectionCandidate;
use crate::transcripts::json::Json;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Fields {
    pub id: String,
    pub display_name: String,
    pub language_ids: Vec<String>,
    pub file_patterns: Vec<String>,
    pub root_markers: Vec<String>,
    pub extension_language_ids: Option<HashMap<String, String>>,
    pub priority: Option<f64>,
    pub workspace_symbols: Option<bool>,
    pub session_scope: Option<String>,
    pub max_sessions: Option<f64>,
    pub request_timeout_ms: Option<f64>,
    pub idle_timeout_ms: Option<f64>,
}

#[derive(Debug, Clone)]
pub(super) struct Definition {
    pub json: Json,
    pub fields: Fields,
    view: DefinitionView,
}

/// The process to start for a definition in one project root.
#[derive(Debug, Clone)]
pub(super) struct Prepared {
    pub command: String,
    pub args: Vec<String>,
    pub initialization_options: Option<Json>,
    pub settings: Option<Json>,
    pub runtime_label: Option<String>,
    pub command_label: Option<String>,
    pub unavailable_detail: Option<String>,
    pub recovery_command: Option<String>,
    /// The session opens a document itself when the editor has none open:
    /// `tsserver` answers `workspace/symbol` only from a loaded project.
    pub primes: bool,
    /// The server only answers when asked for diagnostics.
    pub pull_diagnostics: bool,
    /// Variables set on top of the server's environment.
    pub env_add: Vec<(String, String)>,
}

impl Definition {
    pub fn parse(object: &OrderedObject) -> Option<Self> {
        let text = serde_json::to_string(object).ok()?;
        Some(Self {
            json: Json::parse(&text)?,
            fields: serde_json::from_str(&text).ok()?,
            view: serde_json::from_str(&text).ok()?,
        })
    }

    pub fn candidate(&self) -> SelectionCandidate {
        SelectionCandidate {
            id: self.fields.id.clone(),
            file_patterns: self.fields.file_patterns.clone(),
            priority: self.fields.priority,
        }
    }

    pub fn prime_definition(&self) -> PrimeDefinition {
        PrimeDefinition {
            file_patterns: self.fields.file_patterns.clone(),
            language_ids: self.fields.language_ids.clone(),
            extension_language_ids: self.fields.extension_language_ids.clone(),
        }
    }

    /// The project root the server starts in for one file.
    pub fn root(
        &self,
        workspace_root: &str,
        relative_path: &str,
        facts: &HostFacts,
        data_dir: &str,
        workspace_id: &str,
    ) -> String {
        let ctx = facts.context(data_dir, Some(workspace_id), None);
        resolve_definition_root(&self.view, workspace_root, relative_path, &ctx, facts)
            .unwrap_or_else(|_| workspace_root.to_owned())
    }

    /// The definition with any resolved executable applied; as configured
    /// when no adapter claims it.
    pub fn prepare(
        &self,
        root_path: &str,
        env: Option<&[(String, String)]>,
        facts: &HostFacts,
        data_dir: &str,
        workspace_id: &str,
    ) -> Prepared {
        let ctx = facts.context(data_dir, Some(workspace_id), env);
        let mut prepared = Prepared {
            command: self.view.command.clone(),
            args: self.view.args.clone(),
            initialization_options: self.view.initialization_options.clone(),
            settings: self.view.settings.clone(),
            runtime_label: None,
            command_label: None,
            unavailable_detail: None,
            recovery_command: None,
            primes: false,
            pull_diagnostics: false,
            env_add: Vec::new(),
        };
        let Ok(Some(mut runtime)) = prepare_runtime(&self.view, root_path, &ctx, facts) else {
            return prepared;
        };
        // A probe that fails explains nothing.
        let _ = explain_missing_node(&self.view, &mut runtime, &ctx, facts);
        prepared.command = runtime.command;
        prepared.args = runtime.args;
        if let Some(options) = runtime.initialization_options {
            prepared.initialization_options = Json::parse(options.get());
        }
        if let Some(settings) = runtime.settings {
            prepared.settings = Json::parse(settings.get());
        }
        prepared.runtime_label = Some(runtime.runtime_label);
        prepared.command_label = Some(runtime.command_label);
        prepared.primes = runtime.adapter == "typescript";
        prepared.pull_diagnostics = runtime.pull_diagnostics;
        prepared.env_add = runtime.env_add;
        prepared.unavailable_detail = runtime.notes.map(|notes| notes.join(" "));
        prepared.recovery_command = runtime.recovery_command;
        prepared
    }
}
