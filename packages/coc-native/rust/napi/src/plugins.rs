//! N-API bindings for CoC's plugin store logic (core `plugins`): manifest and
//! marketplace reads, GitHub tarball extraction, spec parsing and install
//! paths, and `state.json` with its records, enablement and update plans.
//! Structured values cross as JSON text; fallible calls answer
//! `{ ok } | { error: { kind, message } }`. `src/plugins.ts` wraps them.

use coc_native_core::plugins::{manifest, result_json, spec, state, tar, Json, PluginError};
use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Error, Result};
use napi_derive::napi;

use crate::task::Blocking;

fn parse(text: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::from_reason("plugins: invalid JSON argument"))
}

fn ok(value: Json) -> String {
    result_json(Ok(value))
}

fn err(error: PluginError) -> String {
    result_json(Err(error))
}

fn other(message: String) -> String {
    err(PluginError::other(message))
}

#[napi]
pub fn plugins_is_valid_name(name: String) -> bool {
    manifest::is_valid_plugin_name(&name)
}

#[napi]
pub fn plugins_normalize_repo_path(path: String) -> String {
    manifest::normalize_repo_path(&path)
}

/// `{ owner, repo }` as JSON text, or null.
#[napi]
pub fn plugins_parse_github_repo(value: String) -> Option<String> {
    manifest::parse_github_repo(&value).map(|(owner, repo)| {
        Json::Obj(vec![("owner".into(), Json::Str(owner)), ("repo".into(), Json::Str(repo))])
            .stringify()
    })
}

/// A catalog entry's normalized source as JSON text. `source_json` is the
/// raw `source` value (`null` when absent).
#[napi]
pub fn plugins_parse_source(source_json: String, plugin_root: String) -> Result<String> {
    let source = parse(&source_json)?;
    Ok(manifest::parse_plugin_source(Some(&source), &plugin_root).stringify())
}

#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_read_marketplace(root: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || Ok(result_json(manifest::read_marketplace(&root)))))
}

#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_read_manifest(
    dir: String,
    fallback_name: Option<String>,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(result_json(manifest::read_plugin_manifest(&dir, fallback_name.as_deref())))
    }))
}

/// Skill folders of `[{ dir, hasSkills }]` (JSON text).
#[napi(ts_return_type = "Promise<string[]>")]
pub fn plugins_skill_directories(plugins_json: String) -> Result<AsyncTask<Blocking<Vec<String>>>> {
    let plugins: Vec<(String, bool)> = parse(&plugins_json)?
        .as_array()
        .unwrap_or_default()
        .iter()
        .map(|p| {
            let dir = p.get("dir").and_then(Json::as_str).unwrap_or_default().to_owned();
            (dir, matches!(p.get("hasSkills"), Some(Json::Bool(true))))
        })
        .collect();
    Ok(AsyncTask::new(Blocking::new(move || Ok(manifest::skill_directories(&plugins)))))
}

/// `{ ok: { files, skipped } } | { error }` as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_extract_tarball(
    gz: Buffer,
    dest_dir: String,
    subdir: Option<String>,
    cwd: String,
) -> AsyncTask<Blocking<String>> {
    let bytes = gz.to_vec();
    AsyncTask::new(Blocking::new(move || {
        Ok(match tar::extract_github_tarball(&bytes, &dest_dir, subdir.as_deref(), &cwd) {
            Ok(r) => ok(Json::Obj(vec![
                ("files".into(), Json::Num(f64::from(r.files))),
                ("skipped".into(), Json::Arr(r.skipped.into_iter().map(Json::Str).collect())),
            ])),
            Err(message) => other(message),
        })
    }))
}

/// `{ host, owner, repo, ref?, path? }` as JSON text, or null.
#[napi]
pub fn plugins_parse_github_spec(spec: String) -> Option<String> {
    spec::parse_github_spec(&spec).map(|v| v.stringify())
}

#[napi]
pub fn plugins_source_url(
    source_json: String,
    marketplace_json: Option<String>,
) -> Result<Option<String>> {
    let source = parse(&source_json)?;
    let marketplace = marketplace_json.as_deref().map(parse).transpose()?;
    Ok(spec::plugin_source_url(&source, marketplace.as_ref()))
}

#[napi]
pub fn plugins_data_key(id: String) -> String {
    spec::plugin_data_key(&id)
}

#[napi]
pub fn plugins_is_local_spec(spec: String) -> bool {
    spec::is_local_spec(&spec)
}

#[napi]
pub fn plugins_parse_marketplace_spec(spec: String, cwd: String, home: String) -> String {
    result_json(spec::parse_marketplace_spec(&spec, &cwd, &home))
}

#[napi]
pub fn plugins_classify_spec(spec: String, cwd: String, home: String) -> String {
    result_json(spec::classify_plugin_spec(&spec, &cwd, &home))
}

#[napi]
pub fn plugins_entry_dir(
    root: String,
    marketplace_json: String,
    name: String,
    rel: String,
    cwd: String,
) -> Result<String> {
    let marketplace = parse(&marketplace_json)?;
    Ok(result_json(spec::entry_dir(&root, &marketplace, &name, &rel, &cwd).map(Json::Str)))
}

#[napi]
pub fn plugins_cache_dir(
    root: String,
    marketplace: String,
    name: String,
    version: Option<String>,
) -> String {
    spec::cache_dir(&root, &marketplace, &name, version.as_deref())
}

#[napi]
pub fn plugins_data_dir(root: String, id: String) -> String {
    spec::data_dir(&root, &id)
}

#[napi]
pub fn plugins_adds_risk(before_json: String, after_json: String) -> Result<bool> {
    Ok(spec::adds_risk(&parse(&before_json)?, &parse(&after_json)?))
}

/// The normalized state as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_read_state(root: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || Ok(state::read_state(&root).stringify())))
}

/// `{ ok: null } | { error }` as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_write_state(
    root: String,
    state_json: String,
) -> Result<AsyncTask<Blocking<String>>> {
    let value = parse(&state_json)?;
    Ok(AsyncTask::new(Blocking::new(move || {
        Ok(match state::write_state(&root, &value) {
            Ok(()) => ok(Json::Null),
            Err(message) => other(message),
        })
    })))
}

#[napi]
pub fn plugins_is_enabled(
    enablement_json: String,
    id: String,
    project_id: Option<String>,
    chat_id: Option<String>,
) -> Result<bool> {
    Ok(state::is_enabled(&parse(&enablement_json)?, &id, project_id.as_deref(), chat_id.as_deref()))
}

/// The changed enablement as `{ ok } | { error }` JSON text.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn plugins_set_enabled(
    enablement_json: String,
    id: String,
    scope: String,
    enabled: Option<bool>,
    key: Option<String>,
    installed: bool,
    allow_uninstalled: bool,
) -> Result<String> {
    let mut enablement = parse(&enablement_json)?;
    Ok(
        match state::set_enabled(
            &mut enablement,
            &id,
            &scope,
            enabled,
            key.as_deref(),
            installed,
            allow_uninstalled,
        ) {
            Ok(()) => ok(enablement),
            Err(error) => err(error),
        },
    )
}

#[napi]
pub fn plugins_drop_enablement(enablement_json: String, id: String) -> Result<String> {
    let mut enablement = parse(&enablement_json)?;
    state::drop_plugin(&mut enablement, &id);
    Ok(enablement.stringify())
}

#[napi]
pub fn plugins_browse(state_json: String, marketplace: Option<String>) -> Result<String> {
    Ok(result_json(state::browse(&parse(&state_json)?, marketplace.as_deref())))
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn plugins_record(
    name: String,
    marketplace: String,
    source_json: String,
    dir: String,
    manifest_json: String,
    entry_version: Option<String>,
    now: String,
) -> Result<String> {
    Ok(result_json(state::plugin_record(
        &name,
        &marketplace,
        parse(&source_json)?,
        &dir,
        parse(&manifest_json)?,
        entry_version.as_deref(),
        &now,
    )))
}

#[napi]
pub fn plugins_update_plan(
    plugin_json: String,
    fresh_json: String,
    auto_update: bool,
    manual: bool,
) -> Result<String> {
    Ok(state::update_plan(&parse(&plugin_json)?, &parse(&fresh_json)?, auto_update, manual)
        .stringify())
}

/// `{ ok: null | [repoPath, localPath][] } | { error }` as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_stage_outline(
    tree_json: String,
    subdir: Option<String>,
    dest: String,
) -> Result<AsyncTask<Blocking<String>>> {
    let tree = parse(&tree_json)?;
    Ok(AsyncTask::new(Blocking::new(move || {
        let items = tree.as_array().unwrap_or_default();
        Ok(match state::stage_outline(items, subdir.as_deref(), &dest) {
            Ok(None) => ok(Json::Null),
            Ok(Some(pairs)) => ok(Json::Arr(
                pairs
                    .into_iter()
                    .map(|(a, b)| Json::Arr(vec![Json::Str(a), Json::Str(b)]))
                    .collect(),
            )),
            Err(message) => other(message),
        })
    })))
}
