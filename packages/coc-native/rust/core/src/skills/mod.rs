//! Skill folder discovery: list the skill directories under one skills root,
//! read each `SKILL.md`, parse its frontmatter, and list its `references/` and
//! `scripts/` files.
//!
//! Pinned to the TypeScript it replaced (`readInstalledSkills`,
//! `getSkillDetail` and `parseSkillMd` from
//! `packages/coc/src/server/skills/skill-handler.ts`) by
//! `tests/fixtures/skills/golden.json`. `lists` merges the folders a workspace
//! reads and `mirror` copies bundled skills to a provider's folder, both pinned
//! by `tests/fixtures/skill_lists/golden.json`. The per-workspace cache stays in
//! TypeScript.

pub mod effective;
pub mod folder;
pub mod inspect;
pub mod json;
pub mod lists;
pub mod mirror;
pub mod parse;

pub use folder::{
    list_directory_files, read_skill_directory, read_skill_folder, SkillEntry, SKILL_FILE,
};
pub use json::{parsed_to_json, skill_to_json, skills_to_json};
pub use parse::{
    decode_utf8, extract_description_from_markdown, parse_skill_md, parse_yaml_description,
    ParsedSkillMd,
};
