//! N-API binding for the chat executors' prompt text (`core::executors`).
//! `src/executor-prompts.ts` wraps it.
//!
//! One operation crosses per call by its old TypeScript name, its arguments
//! as a JSON array; the answer is JSON text, or `null` for `undefined`. The
//! system message build reads `.github/coc` instruction files and the skill
//! folder work walks the filesystem, so they run off the Node thread. The chat
//! style decision and the title text cross as UTF-16 so lone surrogates stay.

use coc_native_core::executors::{self, chat_style, skill_config, title};
use coc_native_core::forge_skills::node_fs::{node_error, uv_code};
use napi::bindgen_prelude::{AsyncTask, Utf16String};
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::Value as Json;

use crate::task::Blocking;

fn parse(text: &str) -> Result<Json> {
    serde_json::from_str(text).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

/// Runs one synchronous prompt operation (see `executors::call`).
#[napi]
pub fn executor_prompts_call(op: String, args_json: String) -> Result<Option<String>> {
    let args = parse(&args_json)?;
    executors::call(&op, &args)
        .map(|out| out.map(|value| value.to_string()))
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

/// The text constants, as a JSON object keyed by their old names.
#[napi]
pub fn executor_prompts_constants() -> String {
    executors::constants().to_string()
}

/// Builds a system message from recorded builder steps (`[{ op, … }]`).
#[napi(ts_return_type = "Promise<string | null>")]
pub fn executor_prompts_build_system_message(
    ops_json: String,
) -> Result<AsyncTask<Blocking<Option<String>>>> {
    let ops = parse(&ops_json)?;
    let ops = ops.as_array().cloned().unwrap_or_default();
    Ok(AsyncTask::new(Blocking::new(move || Ok(executors::system_message::build(&ops)))))
}

/// `buildChatTurnSystemMessage(input)`: the chat-turn steps, built.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn executor_prompts_build_chat_turn_system_message(
    input_json: String,
) -> Result<AsyncTask<Blocking<Option<String>>>> {
    let input = parse(&input_json)?;
    let ops = executors::system_message::chat_turn_ops(Some(&input));
    Ok(AsyncTask::new(Blocking::new(move || Ok(executors::system_message::build(&ops)))))
}

fn json_strings(value: Option<&Json>) -> Vec<String> {
    value
        .and_then(Json::as_array)
        .map(|items| items.iter().filter_map(Json::as_str).map(str::to_owned).collect())
        .unwrap_or_default()
}

/// The `OneDrive*` roots in a CloudStorage folder: `{ names }`, or
/// `{ code, message }` with Node's error code and text when it cannot be
/// listed.
#[napi(ts_return_type = "Promise<string>")]
pub fn executor_skill_onedrive_roots(cloud_storage_dir: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(match skill_config::list_onedrive_cloud_roots(&cloud_storage_dir) {
            Ok(names) => serde_json::json!({ "names": names }),
            Err(error) => serde_json::json!({
                "code": uv_code(&error).map(|(code, _)| code),
                "message": node_error(&error, "scandir", Some(&cloud_storage_dir), None),
            }),
        }
        .to_string())
    }))
}

/// The unified skill resolution: `{ dataDir, projectDirs, pluginDirs,
/// globalDirs, disabledSkills }` in, `{ staged, shadowed }` out; rejects with
/// the staging failure.
#[napi(ts_return_type = "Promise<string>")]
pub fn executor_skill_unified(input_json: String) -> Result<AsyncTask<Blocking<String>>> {
    let input = parse(&input_json)?;
    Ok(AsyncTask::new(Blocking::new(move || {
        let data_dir = input.get("dataDir").and_then(Json::as_str).unwrap_or("");
        let found = skill_config::unified_skills(
            data_dir,
            &json_strings(input.get("projectDirs")),
            &json_strings(input.get("pluginDirs")),
            &json_strings(input.get("globalDirs")),
            &json_strings(input.get("disabledSkills")),
        )
        .map_err(|message| Error::new(Status::GenericFailure, message))?;
        Ok(serde_json::json!({ "staged": found.staged, "shadowed": found.shadowed }).to_string())
    })))
}

/// `resolveEffectiveSkillPaths(args)` with `homedir` and `bundledDir` filled
/// in by the wrapper: the diagnostic entries as JSON.
#[napi(ts_return_type = "Promise<string>")]
pub fn executor_skill_effective_paths(input_json: String) -> Result<AsyncTask<Blocking<String>>> {
    let input = parse(&input_json)?;
    Ok(AsyncTask::new(Blocking::new(move || {
        let text = |key: &str| input.get(key).and_then(Json::as_str);
        let list = |key: &str| input.get(key).and_then(Json::as_array).map(Vec::as_slice);
        let args = skill_config::SkillPathsArgs {
            data_dir: text("dataDir"),
            homedir: text("homedir").unwrap_or(""),
            repo_group_members: list("repoGroupMembers").unwrap_or_default(),
            workspace_root_path: text("workspaceRootPath"),
            extra_skill_folders: list("extraSkillFolders"),
            global_extra_folders: list("globalExtraFolders"),
            auto_detect_default_folders: input.get("autoDetectDefaultFolders")
                != Some(&Json::Bool(false)),
            bundled_dir: text("bundledDir"),
        };
        Ok(Json::Array(skill_config::effective_skill_paths(&args)).to_string())
    })))
}

/// `shouldInjectChatStyle`, on the slimmed context and turns
/// (`chat_style::should_inject`).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn executor_chat_style_should_inject(
    selected: String,
    block: Option<Utf16String>,
    can_resume_session: bool,
    context_json: String,
    context_block: Option<Utf16String>,
    turns_json: String,
    openings: Vec<Utf16String>,
    compaction_json: String,
) -> Result<bool> {
    let context = parse(&context_json)?;
    let turns = parse(&turns_json)?;
    let compaction = parse(&compaction_json)?;
    let openings: Vec<Vec<u16>> = openings.iter().map(|o| o.to_vec()).collect();
    let empty = Vec::new();
    Ok(chat_style::should_inject(
        &selected,
        block.as_deref(),
        can_resume_session,
        &chat_style::StoredStyleContext {
            fields: Some(&context).filter(|c| !c.is_null()),
            block: context_block.as_deref(),
        },
        turns.as_array().unwrap_or(&empty),
        &openings,
        Some(&compaction).filter(|c| !c.is_null()),
    ))
}

/// `deriveScriptTitle(script)`.
#[napi]
pub fn executor_title_derive_script_title(script: Utf16String) -> Utf16String {
    title::derive_script_title(&script).into()
}

/// The prompt asking a model for a chat title.
#[napi]
pub fn executor_title_prompt(
    first_user: Utf16String,
    first_assistant: Utf16String,
    attachment_context: Option<Utf16String>,
) -> Utf16String {
    match attachment_context {
        Some(context) => title::title_prompt_with_context(&first_user, &first_assistant, &context),
        None => title::title_prompt(&first_user, &first_assistant),
    }
    .into()
}

/// A model's title answer, cleaned.
#[napi]
pub fn executor_title_clean(text: Utf16String) -> Utf16String {
    title::clean_title(&text).into()
}
