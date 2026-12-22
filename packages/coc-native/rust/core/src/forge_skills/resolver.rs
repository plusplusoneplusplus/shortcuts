//! forge's `resolveSkillWithDetails`: `<skills dir>/<name>/SKILL.md` read,
//! frontmatter stripped and parsed, with the old error messages.

use std::fs::File;
use std::io::Read;

use serde_json::{Map, Value};

use super::{node_fs, node_path, parse_skill_metadata, strip_frontmatter};

pub const DEFAULT_SKILLS_DIRECTORY: &str = ".github/skills";
pub const SKILL_PROMPT_FILENAME: &str = "SKILL.md";

/// A resolved skill, `SkillResolutionResult`'s fields.
#[derive(Debug, Clone, PartialEq)]
pub struct SkillResolution {
    pub content: String,
    pub resolved_path: String,
    pub skill_directory: String,
    pub had_frontmatter: bool,
    /// `{ raw, name?, description?, version?, variables?, output? }`.
    pub metadata: Value,
}

/// `SkillResolverError`'s fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillResolverError {
    pub message: String,
    pub skill_name: String,
    pub searched_path: Option<String>,
}

impl SkillResolution {
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "content": self.content,
            "resolvedPath": self.resolved_path,
            "skillDirectory": self.skill_directory,
            "hadFrontmatter": self.had_frontmatter,
            "metadata": self.metadata,
        })
    }
}

impl SkillResolverError {
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("message".into(), Value::String(self.message.clone()));
        out.insert("skillName".into(), Value::String(self.skill_name.clone()));
        if let Some(searched) = &self.searched_path {
            out.insert("searchedPath".into(), Value::String(searched.clone()));
        }
        Value::Object(out)
    }
}

/// `getSkillsDirectory(workspaceRoot, customPath)`: an absolute custom path as
/// given, a relative one resolved against the workspace root.
pub fn skills_directory(cwd: &str, workspace_root: &str, custom_path: Option<&str>) -> String {
    match custom_path.filter(|p| !p.is_empty()) {
        Some(custom) if node_path::is_absolute(custom) => custom.to_owned(),
        Some(custom) => node_path::resolve(cwd, &[workspace_root, custom]),
        None => node_path::resolve(cwd, &[workspace_root, DEFAULT_SKILLS_DIRECTORY]),
    }
}

/// `readFile(path, 'utf-8')` with Node's error text: `open` failures name the
/// path, `read` failures (a directory) do not.
fn read_file(path: &str) -> Result<String, String> {
    if node_fs::is_directory(path) {
        // Node reads a directory as `EISDIR ... read` on every platform.
        return Err("EISDIR: illegal operation on a directory, read".to_owned());
    }
    let mut file =
        File::open(path).map_err(|e| node_fs::node_error(&e, "open", Some(path), None))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| node_fs::node_error(&e, "read", None, None))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// `resolveSkillWithDetails(Sync)`. `cwd` stands for `process.cwd()`.
pub fn resolve_skill(
    cwd: &str,
    skill_name: &str,
    workspace_root: &str,
    custom_path: Option<&str>,
) -> Result<SkillResolution, SkillResolverError> {
    let fail = |message: String, searched_path: Option<String>| SkillResolverError {
        message,
        skill_name: skill_name.to_owned(),
        searched_path,
    };
    if skill_name.is_empty() {
        return Err(fail("Skill name must be a non-empty string".into(), None));
    }
    if skill_name.contains('/') || skill_name.contains('\\') || skill_name.contains("..") {
        return Err(fail(
            format!(
                "Invalid skill name \"{skill_name}\": skill names cannot contain path separators or \"..\""
            ),
            None,
        ));
    }
    let skills_dir = skills_directory(cwd, workspace_root, custom_path);
    let skill_directory = node_path::join(&[&skills_dir, skill_name]);
    let prompt_path = node_path::join(&[&skill_directory, SKILL_PROMPT_FILENAME]);
    if !node_fs::exists(&skill_directory) {
        return Err(fail(
            format!(
                "Skill \"{skill_name}\" not found. Expected directory: {skill_directory}\nSkills should be located in: {skills_dir}"
            ),
            Some(skill_directory),
        ));
    }
    if !node_fs::exists(&prompt_path) {
        return Err(fail(
            format!("Skill \"{skill_name}\" is missing SKILL.md. Expected: {prompt_path}"),
            Some(prompt_path),
        ));
    }
    let file_content = read_file(&prompt_path).map_err(|error| {
        fail(format!("Failed to read skill \"{skill_name}\": {error}"), Some(prompt_path.clone()))
    })?;
    let (content, had_frontmatter) = strip_frontmatter(&file_content);
    if content.is_empty() {
        return Err(fail(
            format!("Skill \"{skill_name}\" has empty SKILL.md after stripping frontmatter"),
            Some(prompt_path),
        ));
    }
    let mut metadata = Map::new();
    metadata.insert("raw".into(), Value::String(file_content.clone()));
    if let Value::Object(fields) = parse_skill_metadata(&file_content) {
        metadata.extend(fields);
    }
    Ok(SkillResolution {
        content,
        resolved_path: prompt_path,
        skill_directory,
        had_frontmatter,
        metadata: Value::Object(metadata),
    })
}
