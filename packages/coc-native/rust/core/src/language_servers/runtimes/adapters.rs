//! Which adapter claims a definition, the project root it starts in, and one
//! entry point ([`dispatch`]) that answers every adapter question as JSON,
//! the shape the N-API binding and the golden replay share.

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::{
    clangd, find_executable_on_path, installer, java, python, rust_analyzer, symbols, toolchain,
    typescript, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost, Thrown,
};
use crate::language_servers::{built_in_definitions, config, external_sources};
use crate::transcripts::json::Json;

/// A built-in preset's command.
fn preset_command(id: &str) -> Option<String> {
    built_in_definitions()
        .iter()
        .find(|preset| preset.parse::<String>("id").as_deref() == Some(id))
        .and_then(|preset| preset.parse::<String>("command"))
}

/// A built-in preset `id` that still points at its own command.
fn claims(definition: &DefinitionView, id: &str) -> bool {
    definition.id == id
        && definition.is_built_in()
        && preset_command(id).as_deref() == Some(&definition.command)
}

/// The project root a definition's server starts in for one file.
pub fn resolve_definition_root(
    definition: &DefinitionView,
    workspace_root: &str,
    relative_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<String> {
    if definition.id == "rust" && definition.is_built_in() {
        return rust_analyzer::resolve_server_root(
            definition,
            workspace_root,
            relative_path,
            ctx,
            host,
        );
    }
    if claims(definition, "python") {
        return python::resolve_server_root(definition, workspace_root, relative_path, ctx, host);
    }
    rust_analyzer::generic_server_root(
        &definition.root_markers,
        workspace_root,
        relative_path,
        ctx,
        host,
    )
}

/// A claimed definition's runtime, as `prepareDefinitionForRoot` applies it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedRuntime {
    /// The claiming adapter: `typescript`, `rust`, `python`, `coc-symbols`,
    /// `clangd` or `toolchain`.
    pub adapter: &'static str,
    pub command: String,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initialization_options: Option<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Box<RawValue>>,
    /// Ask this server for diagnostics; it never publishes them itself.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pull_diagnostics: bool,
    /// Variables set on top of the server's environment.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub env_add: Vec<(String, String)>,
    pub runtime_label: String,
    pub command_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_command: Option<String>,
}

fn prepared(
    adapter: &'static str,
    definition: &DefinitionView,
    runtime: Runtime,
) -> PreparedRuntime {
    PreparedRuntime {
        adapter,
        command: runtime.command,
        args: runtime.args,
        initialization_options: None,
        settings: None,
        pull_diagnostics: false,
        env_add: Vec::new(),
        runtime_label: runtime.label,
        command_label: definition.command.clone(),
        notes: runtime.notes,
        recovery_command: runtime.recovery_command,
    }
}

/// The runtime for one definition and project root; `None` when no adapter
/// claims it (a custom or repointed definition starts as configured).
pub fn prepare_runtime(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Option<PreparedRuntime>> {
    if claims(definition, "typescript") {
        let runtime = typescript::resolve(definition, root_path, ctx, host)?;
        let options = typescript::apply_initialization_options(
            definition.initialization_options.as_ref(),
            runtime.tsserver_path.as_deref(),
        );
        return Ok(Some(PreparedRuntime {
            adapter: "typescript",
            command: runtime.command,
            args: runtime.args,
            initialization_options: options.map(raw_json),
            settings: None,
            pull_diagnostics: false,
            env_add: Vec::new(),
            runtime_label: runtime.label,
            command_label: definition.command.clone(),
            notes: Some(runtime.notes),
            recovery_command: None,
        }));
    }
    if claims(definition, "rust") {
        let runtime = rust_analyzer::resolve(definition, root_path, ctx, host)?;
        return Ok(Some(prepared("rust", definition, runtime)));
    }
    if claims(definition, "python") {
        let runtime = python::resolve(definition, root_path, ctx, host)?;
        let settings =
            python::apply_settings(definition.settings.as_ref(), Some(root_path), ctx, host)?;
        let mut result = prepared("python", definition, runtime);
        result.settings = settings.map(raw_json);
        return Ok(Some(result));
    }
    if claims(definition, "coc-symbols") {
        let runtime = symbols::resolve(definition, ctx, host)?;
        return Ok(Some(prepared("coc-symbols", definition, runtime)));
    }
    if claims(definition, "clangd") {
        let runtime = clangd::resolve(definition, ctx, host)?;
        return Ok(Some(prepared("clangd", definition, runtime)));
    }
    if toolchain::claims(definition, preset_command(&definition.id).as_deref()) {
        let runtime = match definition.id.as_str() {
            "java" => java::resolve(definition, root_path, ctx, host)?,
            _ => toolchain::resolve(definition, ctx, host)?,
        };
        let managed = runtime.origin == "managed";
        let mut result = prepared("toolchain", definition, runtime);
        // Roslyn and Ruby LSP never publish diagnostics on their own.
        result.pull_diagnostics = matches!(definition.id.as_str(), "csharp" | "ruby");
        if definition.id == "java" && definition.initialization_options.is_none() {
            result.initialization_options = Some(raw_json(java::initialization_options()));
        }
        if let (true, "ruby", Some(data_dir)) = (managed, definition.id.as_str(), &ctx.data_dir) {
            result.env_add =
                installer::gem_env(&installer::managed_server_root(ctx, data_dir, "ruby"));
        }
        return Ok(Some(result));
    }
    Ok(None)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    #[serde(default)]
    definition: Option<DefinitionView>,
    #[serde(default)]
    ctx: Option<RuntimeContext>,
    #[serde(default)]
    root_path: Option<String>,
    #[serde(default)]
    workspace_root: Option<String>,
    #[serde(default)]
    relative_path: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    definition_id: Option<String>,
    #[serde(default)]
    data_dir: Option<String>,
    #[serde(default)]
    root: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    minimum: Option<String>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    options: Option<Json>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    settings: Option<Json>,
    #[serde(default)]
    tsserver_path: Option<String>,
    #[serde(default)]
    shim: Option<String>,
    #[serde(default)]
    npm_package: Option<String>,
    #[serde(default)]
    bin_name: Option<String>,
    #[serde(default)]
    path_win32: Option<bool>,
    #[serde(default)]
    code: Option<f64>,
    #[serde(default)]
    output: Option<String>,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    parsed_text: Option<String>,
    #[serde(default)]
    raw_text: Option<String>,
    #[serde(default)]
    file_path: Option<String>,
    #[serde(default)]
    win32: Option<bool>,
    #[serde(default)]
    definitions: Option<Box<RawValue>>,
    #[serde(default)]
    search_paths: Option<Box<RawValue>>,
    #[serde(default)]
    disabled: Option<Box<RawValue>>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    capabilities: Option<Json>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    dynamic_registrations: Option<Json>,
    #[serde(default)]
    content: Option<String>,
}

fn need<T>(value: Option<T>, name: &str) -> Result<T, String> {
    value.ok_or_else(|| format!("language-server runtime request is missing `{name}`"))
}

/// JSON text of a value; struct fields keep their declared order.
fn to_value<T: Serialize>(value: T) -> String {
    serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned())
}

/// JSON text of a free-form value, keys in order; `null` for none.
fn json_value(value: Option<Json>) -> String {
    value.map_or_else(|| "null".to_owned(), |json| json.stringify())
}

/// A free-form value as raw JSON text, so its key order survives.
fn raw_json(json: Json) -> Box<RawValue> {
    RawValue::from_string(json.stringify()).expect("Json writes valid JSON")
}

/// Answers one adapter question. `Ok` is the JSON text `{"value": ..}`, or
/// `{"thrown": true}` when a caller's probe threw (the caller rethrows its
/// own exception); `Err` is a malformed request.
pub fn dispatch(op: &str, request: &str, host: &dyn RuntimeHost) -> Result<String, String> {
    let request: Request =
        serde_json::from_str(request).map_err(|e| format!("bad {op} request: {e}"))?;
    let answer = answer(op, request, host)?;
    Ok(match answer {
        Ok(value) => format!(r#"{{"value":{value}}}"#),
        Err(Thrown) => r#"{"thrown":true}"#.to_owned(),
    })
}

fn answer(op: &str, r: Request, host: &dyn RuntimeHost) -> Result<Probe<String>, String> {
    let ctx = || need(r.ctx.clone(), "ctx");
    let definition = || need(r.definition.clone(), "definition");
    let root_path = || need(r.root_path.clone(), "rootPath");
    Ok(match op {
        "prepare" => prepare_runtime(&definition()?, &root_path()?, &ctx()?, host).map(to_value),
        "resolveRoot" => resolve_definition_root(
            &definition()?,
            &need(r.workspace_root.clone(), "workspaceRoot")?,
            &need(r.relative_path.clone(), "relativePath")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "genericRoot" => rust_analyzer::generic_server_root(
            &definition()?.root_markers,
            &need(r.workspace_root.clone(), "workspaceRoot")?,
            &need(r.relative_path.clone(), "relativePath")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "typescript.resolve" => {
            typescript::resolve(&definition()?, &root_path()?, &ctx()?, host).map(to_value)
        }
        "typescript.applyOptions" => Ok(json_value(typescript::apply_initialization_options(
            r.options.as_ref(),
            r.tsserver_path.as_deref(),
        ))),
        "typescript.isAtLeast" => Ok(to_value(typescript::is_at_least(
            &need(r.version.clone(), "version")?,
            &need(r.minimum.clone(), "minimum")?,
        ))),
        "python.resolve" => {
            python::resolve(&definition()?, &root_path()?, &ctx()?, host).map(to_value)
        }
        "python.applySettings" => {
            python::apply_settings(r.settings.as_ref(), r.root_path.as_deref(), &ctx()?, host)
                .map(json_value)
        }
        "python.interpreter" => {
            python::resolve_interpreter(&root_path()?, &ctx()?, host).map(to_value)
        }
        "python.root" => python::resolve_server_root(
            &definition()?,
            &need(r.workspace_root.clone(), "workspaceRoot")?,
            &need(r.relative_path.clone(), "relativePath")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "rust.resolve" => {
            rust_analyzer::resolve(&definition()?, &root_path()?, &ctx()?, host).map(to_value)
        }
        "rust.root" => rust_analyzer::resolve_server_root(
            &definition()?,
            &need(r.workspace_root.clone(), "workspaceRoot")?,
            &need(r.relative_path.clone(), "relativePath")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "clangd.resolve" => clangd::resolve(&definition()?, &ctx()?, host).map(to_value),
        "clangd.installCommand" => {
            Ok(to_value(clangd::install_command(&need(r.platform.clone(), "platform")?)))
        }
        "symbols.resolve" => symbols::resolve(&definition()?, &ctx()?, host).map(to_value),
        "symbols.databasePath" => {
            let ctx = ctx()?;
            let data_dir = need(r.data_dir.clone(), "dataDir")?;
            let workspace_id = need(ctx.workspace_id.clone(), "ctx.workspaceId")?;
            Ok(to_value(symbols::index_database_path(&ctx, &data_dir, &workspace_id)))
        }
        "toolchain.claims" => {
            let definition = definition()?;
            Ok(to_value(toolchain::claims(&definition, preset_command(&definition.id).as_deref())))
        }
        "toolchain.resolve" => toolchain::resolve(&definition()?, &ctx()?, host).map(to_value),
        "toolchain.npmEntryPoint" => {
            let ctx = ctx()?;
            let path_api =
                super::npath::NodePath::new(r.path_win32.unwrap_or(ctx.host_win32()), &ctx.cwd);
            toolchain::npm_entry_point(
                &need(r.shim.clone(), "shim")?,
                &need(r.npm_package.clone(), "npmPackage")?,
                &need(r.bin_name.clone(), "binName")?,
                &path_api,
                host,
            )
            .map(to_value)
        }
        "findExecutable" => {
            let ctx = ctx()?;
            find_executable_on_path(
                &need(r.command.clone(), "command")?,
                ctx.env.path.as_deref(),
                ctx.env.pathext.as_deref(),
                ctx.win32(),
                &ctx.cwd,
                &mut |candidate| host.is_executable(candidate),
            )
            .map(to_value)
        }
        "installer.managedRoot" => Ok(to_value(installer::managed_server_root(
            &ctx()?,
            &need(r.data_dir.clone(), "dataDir")?,
            &need(r.definition_id.clone(), "definitionId")?,
        ))),
        "installer.managedDirs" => Ok(to_value(installer::managed_server_dirs(
            &ctx()?,
            &need(r.data_dir.clone(), "dataDir")?,
            &need(r.definition_id.clone(), "definitionId")?,
        ))),
        "installer.npmPackage" => Ok(to_value(installer::managed_npm_package(&need(
            r.definition_id.clone(),
            "definitionId",
        )?))),
        "installer.installable" => {
            installer::installable_definition_ids(&ctx()?, host).map(to_value)
        }
        "installer.buildCommand" => installer::build_install_command(
            &need(r.definition_id.clone(), "definitionId")?,
            &need(r.root.clone(), "root")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "installer.plan" => installer::plan_install(
            &need(r.data_dir.clone(), "dataDir")?,
            &need(r.definition_id.clone(), "definitionId")?,
            &ctx()?,
            host,
        )
        .map(to_value),
        "installer.failureMessage" => Ok(to_value(installer::install_failure_message(
            r.code,
            &need(r.output.clone(), "output")?,
        ))),
        "config.normalize" => Ok(to_value(config::normalize_config(
            &need(r.parsed_text.clone(), "parsedText")?,
            &need(r.file_path.clone(), "filePath")?,
            need(r.win32, "win32")?,
        ))),
        "config.validateWrite" => Ok(to_value(config::validate_config_write(
            need(r.definitions.as_deref(), "definitions")?,
            need(r.search_paths.as_deref(), "searchPaths")?,
            need(r.disabled.as_deref(), "disabled")?,
            need(r.win32, "win32")?,
        ))),
        "config.validateDisabled" => {
            let raw: serde_json::Value =
                serde_json::from_str(&need(r.raw_text.clone(), "rawText")?).unwrap_or_default();
            let (disabled, errors) = config::validate_disabled_ids(&raw);
            Ok(format!(r#"{{"disabled":{},"errors":{}}}"#, to_value(disabled), to_value(errors)))
        }
        "external.describeFailure" => {
            Ok(to_value(external_sources::describe_failure(&need(r.reason.clone(), "reason")?)))
        }
        "external.semanticTokensRequest" => {
            Ok(json_value(external_sources::semantic_tokens_request(
                r.capabilities.as_ref(),
                r.dynamic_registrations.as_ref(),
                &need(r.content.clone(), "content")?,
            )))
        }
        other => return Err(format!("unknown language-server runtime op `{other}`")),
    })
}
