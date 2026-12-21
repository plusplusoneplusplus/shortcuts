//! N-API bindings for forge's skills and discovery code (core `forge_skills`).

use coc_native_core::forge_skills;
use coc_native_core::forge_skills::{
    bundled, discovery, installer, remote, resolver, scanner, source,
};
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result};

use napi_derive::napi;

use crate::task::Blocking;

/// Trimmed body of a `## Section: <name>` block; `null` when absent.
#[napi]
pub fn forge_skills_extract_section(content: String, section_name: String) -> Option<String> {
    forge_skills::extract_skill_section(&content, &section_name)
}

// ---------------------------------------------------------------------------
// IO: resolver, sources, scanner, installer, bundled skills, discovery.
// Structured values cross as JSON text. `cwd` and `home` are Node's
// `process.cwd()` and `os.homedir()`.
// ---------------------------------------------------------------------------

fn source_of(json: &str) -> Result<source::ParsedSource> {
    source::ParsedSource::from_json(json).map_err(Error::from_reason)
}

fn skills_of(json: &str) -> Result<Vec<scanner::DiscoveredSkill>> {
    scanner::DiscoveredSkill::list_from_json(json).map_err(Error::from_reason)
}

fn resolve_json(
    cwd: &str,
    skill_name: &str,
    workspace_root: &str,
    custom_path: Option<&str>,
) -> String {
    match resolver::resolve_skill(cwd, skill_name, workspace_root, custom_path) {
        Ok(found) => serde_json::json!({ "ok": found.to_json() }),
        Err(error) => serde_json::json!({ "error": error.to_json() }),
    }
    .to_string()
}

/// `{ ok: SkillResolutionResult }` or `{ error: { message, skillName,
/// searchedPath? } }` as JSON text. Synchronous.
#[napi]
pub fn forge_skills_resolve(
    cwd: String,
    skill_name: String,
    workspace_root: String,
    custom_path: Option<String>,
) -> String {
    resolve_json(&cwd, &skill_name, &workspace_root, custom_path.as_deref())
}

/// [`forge_skills_resolve`] on a libuv worker.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_resolve_async(
    cwd: String,
    skill_name: String,
    workspace_root: String,
    custom_path: Option<String>,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(resolve_json(&cwd, &skill_name, &workspace_root, custom_path.as_deref()))
    }))
}

/// `detectSource`'s `{ success, source | error }` as JSON text. Synchronous.
#[napi]
pub fn forge_skills_detect_source(
    input: String,
    workspace_root: Option<String>,
    cwd: String,
    home: String,
) -> String {
    source::detect_result_json(&source::detect_source(
        &input,
        workspace_root.as_deref(),
        &cwd,
        &home,
    ))
    .to_string()
}

/// `resolveClawHubToGitHub(source)` (fetches the ClawHub page).
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_resolve_clawhub(source_json: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let parsed = source_of(&source_json)?;
        Ok(source::detect_result_json(&source::resolve_clawhub_to_github(
            &parsed,
            &remote::NodeRemote,
        ))
        .to_string())
    }))
}

/// `scanForSkills(source, installPath)`'s `ScanResult` as JSON text.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_scan(source_json: String, install_path: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let parsed = source_of(&source_json)?;
        let result = scanner::scan_for_skills(&parsed, &install_path, &remote::NodeRemote);
        Ok(scanner::scan_result_json(&result).to_string())
    }))
}

/// `installSkills(skills, source, installPath)`'s `InstallResult` as JSON text;
/// existing skills are replaced only when `replace`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_install(
    skills_json: String,
    source_json: String,
    install_path: String,
    replace: bool,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let skills = skills_of(&skills_json)?;
        let parsed = source_of(&source_json)?;
        let result = installer::install_skills(
            &skills,
            &parsed,
            &install_path,
            replace,
            &remote::NodeRemote,
        );
        Ok(result.to_json().to_string())
    }))
}

/// The bundled skills registry as JSON text (`{ name, description, relativePath }[]`).
#[napi]
pub fn forge_skills_bundled_registry() -> String {
    serde_json::json!(bundled::BUNDLED_SKILLS_REGISTRY).to_string()
}

/// `getBundledSkills(installPath)` over `bundledRoot`, as JSON text. Synchronous.
#[napi]
pub fn forge_skills_bundled(bundled_root: String, install_path: String) -> String {
    serde_json::json!(bundled::bundled_skills(&bundled_root, &install_path)).to_string()
}

/// `installBundledSkills(skills, installPath, async () => replace)`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_install_bundled(
    skills_json: String,
    install_path: String,
    replace: bool,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let skills = skills_of(&skills_json)?;
        let conflict = bundled::Conflict::Ask(replace);
        Ok(bundled::perform_installation(&skills, &install_path, conflict).to_json().to_string())
    }))
}

/// `autoInstallDefaultSkills(installPath, names)` over `bundledRoot`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_auto_install_defaults(
    bundled_root: String,
    install_path: String,
    names: Vec<String>,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let result = bundled::auto_install_default_skills(&bundled_root, &install_path, &names);
        Ok(serde_json::json!(result).to_string())
    }))
}

/// `autoUpdateBundledSkills(globalSkillsDir, { dryRun })` over `bundledRoot`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_auto_update(
    bundled_root: String,
    global_dir: String,
    dry_run: bool,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(bundled::auto_update_bundled_skills(&bundled_root, &global_dir, dry_run).to_string())
    }))
}

/// `autoInstallMyWorkSkills(installPath)` over `myWorkRoot`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_auto_install_my_work(
    my_work_root: String,
    install_path: String,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let result = bundled::auto_install_my_work_skills(&my_work_root, &install_path);
        Ok(serde_json::json!(result).to_string())
    }))
}

/// `parseSkillVersionFromFile(path)`. Synchronous.
#[napi]
pub fn forge_skills_version_from_file(skill_md_path: String) -> Option<String> {
    bundled::version_from_file(&skill_md_path)
}

/// `loadInstructions(rootDir, mode, { scope })`.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn forge_skills_load_instructions(
    root_dir: String,
    mode: String,
    scope: Option<String>,
) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(discovery::load_instructions(&root_dir, &mode, scope.as_deref()))
    }))
}

/// `findPromptFiles(rootDir, locations)` as JSON text (`PromptFileInfo[]`).
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_skills_find_prompt_files(
    cwd: String,
    root_dir: String,
    locations: Option<Vec<String>>,
) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let files = discovery::find_prompt_files(&cwd, &root_dir, locations.as_deref());
        Ok(serde_json::json!(files).to_string())
    }))
}
