//! N-API bindings for skill folder discovery: thin wrappers around core's
//! `skills` module. Folder reads run on a libuv worker. Skills cross the
//! boundary as JSON text, so `undefined` fields and key order match the
//! TypeScript reader this replaced, and a description cut inside a surrogate
//! pair survives.

use std::path::PathBuf;

use coc_native_core::skills::{
    decode_utf8, parse_skill_md as core_parse_skill_md, parsed_to_json,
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

/// `SKILL.md` text parsed as the JSON text of `{ description?, version?,
/// variables?, output?, promptBody? }`.
#[napi]
pub fn parse_skill_md(content: String) -> String {
    let units = decode_utf8(content.as_bytes());
    parsed_to_json(&core_parse_skill_md(&units))
}
