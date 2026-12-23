//! N-API bindings for skill folder discovery: thin wrappers around core's
//! `skills` module. Folder reads run on a libuv worker. Skills cross the
//! boundary as JSON text, so `undefined` fields and key order match the
//! TypeScript reader this replaced, and a description cut inside a surrogate
//! pair survives.

use std::path::PathBuf;

use coc_base::workspace::Host;
use coc_native_core::skills::lists::{self, MemberRepo, SkillListRequest};
use coc_native_core::skills::mirror::{self, Layout, Mirrored};
use coc_native_core::skills::{
    decode_utf8, effective, parse_skill_md as core_parse_skill_md, parsed_to_json,
    read_skill_directory as core_read_skill_directory, read_skill_folder as core_read_skill_folder,
    skill_to_json, skills_to_json,
};
use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;

use crate::task::Blocking;

/// Every skill directory directly under `installPath` (a directory, not a
/// link, holding a `SKILL.md`), in readdir order, as the JSON text of
/// `{ name, description?, version?, variables?, output?, promptBody?,
/// references, scripts }[]`. A missing or unreadable folder resolves `[]`; an
/// unreadable `SKILL.md` lists the skill without its fields.
#[napi(ts_return_type = "Promise<string>")]
pub fn read_skill_folder(install_path: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(skills_to_json(&core_read_skill_folder(&PathBuf::from(install_path))))
    }))
}

/// One skill directory, `skillDir` named `name`, as the JSON text of one
/// `readSkillFolder` entry; `null` when `<skillDir>/SKILL.md` does not exist.
/// Links are followed.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn read_skill_directory(
    skill_dir: String,
    name: String,
) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(core_read_skill_directory(&PathBuf::from(skill_dir), &name).map(|s| skill_to_json(&s)))
    }))
}

/// Check placeholder flags without reading the file.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn skill_file_read_error(file: String) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || {
        use coc_native_core::skills::folder::{file_is_dataless, read_error};
        Ok(match file_is_dataless(&PathBuf::from(file)) {
            Ok(true) => Some("dataless placeholder".to_owned()),
            Ok(false) => None,
            Err(error) => Some(read_error(&error)),
        })
    }))
}

/// `SKILL.md` text parsed as the JSON text of `{ description?, version?,
/// variables?, output?, promptBody? }`.
#[napi]
pub fn parse_skill_md(content: String) -> String {
    let units = decode_utf8(content.as_bytes());
    parsed_to_json(&core_parse_skill_md(&units))
}

/// A staged "effective skills" folder (`core::skills::effective`).
#[napi(object)]
pub struct EffectiveSkillsFolder {
    /// The staged folder: one subfolder per winning skill.
    pub root: String,
    /// Claude plugin folder holding the project and Global winners, when there are any.
    pub claude_plugin: Option<String>,
    /// Skill folders of plugins that lost a name to a higher layer.
    pub shadowed_plugin_skills: Vec<String>,
}

/// The first of `skillDirectories` holding a readable
/// `.coc-effective-skills.json` marker, read like `JSON.parse` would (a
/// marker that is `null` or does not parse does not count); `null` when none
/// does. Synchronous.
#[napi]
pub fn find_effective_skills_folder(
    skill_directories: Option<Vec<String>>,
) -> Option<EffectiveSkillsFolder> {
    effective::find_effective_skills_folder(&skill_directories.unwrap_or_default()).map(|f| {
        EffectiveSkillsFolder {
            root: f.root,
            claude_plugin: f.claude_plugin,
            shadowed_plugin_skills: f.shadowed_plugin_skills,
        }
    })
}

/// `pluginDirectories` with every plugin that holds one of the folder's
/// shadowed skills swapped for a copy without them, under
/// `<claudePlugin>-mirrors` (keyed by plugin, content and hidden skills; never
/// rewritten). Throws when a plugin can't be read or copied: handing Claude
/// the original would show the hidden skills. Synchronous.
#[napi]
pub fn without_shadowed_plugin_skills(
    plugin_directories: Vec<String>,
    folder: EffectiveSkillsFolder,
) -> napi::Result<Vec<String>> {
    let folder = effective::EffectiveSkillsFolder {
        root: folder.root,
        claude_plugin: folder.claude_plugin,
        shadowed_plugin_skills: folder.shadowed_plugin_skills,
    };
    effective::without_shadowed_plugin_skills(&plugin_directories, &folder)
        .map_err(napi::Error::from_reason)
}

/// A repo whose skills a project's own workspace inherits.
#[napi(object)]
pub struct SkillMemberRepo {
    pub workspace_id: String,
    pub name: Option<String>,
    pub root_path: String,
}

/// Another workspace, to name the repo an extra folder belongs to.
#[napi(object)]
pub struct SkillWorkspace {
    pub id: String,
    pub root_path: String,
}

/// Whose skills to list, and the folders the caller looked up for it.
#[napi(object)]
pub struct WorkspaceSkillsRequest {
    pub workspace_id: String,
    pub root_path: String,
    /// Holds the global `skills` folder and the workspace's usage times.
    pub data_dir: Option<String>,
    pub home_dir: String,
    pub members: Vec<SkillMemberRepo>,
    /// The workspace's extra folders, absolute or relative to its root.
    pub extra_folders: Vec<String>,
    /// Folders set for every workspace, absolute or under `~`; others are skipped.
    pub global_extra_folders: Vec<String>,
    /// Waited for only briefly; see `core::skills::lists`.
    pub one_drive_dirs: Vec<String>,
    pub workspaces: Vec<SkillWorkspace>,
}

/// The skills a workspace's chats can use (`core::skills::lists`), as the JSON
/// text of `readSkillFolder` entries with `source`, `folderPath`,
/// `sourceRepoId?` and `folderLabel?`. Rejects when an extra folder's path
/// can't be resolved on this machine.
#[napi(ts_return_type = "Promise<string>")]
pub fn list_workspace_skills(request: WorkspaceSkillsRequest) -> AsyncTask<Blocking<String>> {
    let request = SkillListRequest {
        workspace_id: request.workspace_id,
        root_path: request.root_path,
        data_dir: request.data_dir,
        home_dir: request.home_dir,
        members: request
            .members
            .into_iter()
            .map(|m| MemberRepo {
                workspace_id: m.workspace_id,
                name: m.name,
                root_path: m.root_path,
            })
            .collect(),
        extra_folders: request.extra_folders,
        global_extra_folders: request.global_extra_folders,
        one_drive_dirs: request.one_drive_dirs,
        workspaces: request.workspaces.into_iter().map(|w| (w.id, w.root_path)).collect(),
    };
    AsyncTask::new(Blocking::new(move || {
        let skills = lists::workspace_skills(&Host::current(), &request)
            .map_err(|e| napi::Error::from_reason(e.0))?;
        let skills: Vec<_> = skills.iter().map(lists::ListedSkill::to_json).collect();
        Ok(format!("[{}]", skills.join(",")))
    }))
}

/// `<dataDir>/skills` as `readSkillFolder` answers it, in the order of
/// `preferences.json`'s `globalSkillUsage`.
#[napi(ts_return_type = "Promise<string>")]
pub fn list_global_skills(data_dir: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || Ok(skills_to_json(&lists::global_skills(&data_dir)))))
}

/// A bundled skill that was copied, updated or could not be.
#[napi(object)]
pub struct MirroredSkill {
    pub skill_name: String,
    #[napi(ts_type = "'copied' | 'updated' | 'failed'")]
    pub status: String,
    pub error: Option<String>,
}

/// Copy the bundled skills in `skillsDir` into a provider's folder
/// (`core::skills::mirror`): as `<name>.md` files for `commands`, as whole
/// folders for `folders`. Up-to-date copies and the user's own files are left
/// alone and not reported.
#[napi(ts_return_type = "Promise<Array<MirroredSkill>>")]
pub fn mirror_bundled_skills(
    #[napi(ts_arg_type = "'commands' | 'folders'")] layout: String,
    skills_dir: String,
    target_dir: String,
) -> AsyncTask<Blocking<Vec<MirroredSkill>>> {
    AsyncTask::new(Blocking::new(move || {
        let layout = if layout == "commands" { Layout::Commands } else { Layout::Folders };
        let done = mirror::mirror_skills(layout, &skills_dir, &target_dir)
            .map_err(napi::Error::from_reason)?;
        Ok(done
            .into_iter()
            .map(|(skill_name, outcome)| {
                let (status, error) = match outcome {
                    Mirrored::Copied => ("copied", None),
                    Mirrored::Updated => ("updated", None),
                    Mirrored::Failed(error) => ("failed", Some(error)),
                };
                MirroredSkill { skill_name, status: status.to_owned(), error }
            })
            .collect())
    }))
}
