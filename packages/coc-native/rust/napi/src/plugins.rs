//! N-API bindings for CoC's plugin store logic (core `plugins`): manifest and
//! marketplace reads, GitHub tarball extraction, specs, source links, and
//! reading `state.json`. The store that changes it is `plugin_store.rs`.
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
pub fn plugins_data_dir(root: String, id: String) -> String {
    spec::data_dir(&root, &id)
}

/// The normalized state as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn plugins_read_state(root: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || Ok(state::read_state(&root).stringify())))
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
