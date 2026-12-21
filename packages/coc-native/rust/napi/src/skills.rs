//! N-API bindings for skill folder discovery: thin wrappers around core's
//! `skills` module. Folder reads run on a libuv worker. Skills cross the
//! boundary as JSON text, so `undefined` fields and key order match the
//! TypeScript reader this replaced, and a description cut inside a surrogate
//! pair survives.

use std::path::PathBuf;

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
