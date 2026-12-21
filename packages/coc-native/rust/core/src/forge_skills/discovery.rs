//! forge's `src/discovery`: repo instructions (`.github/coc/instructions*.md`)
//! and `.prompt.md` files.

use serde::Serialize;

use super::{node_fs, node_path};
use crate::forge_utils::js_trim;

/// Combined instructions are cut at this many bytes (50 KB).
pub const MAX_INSTRUCTION_SIZE: usize = 50 * 1024;
/// Folder of a repository that holds the instruction files.
pub const INSTRUCTION_DIR: &str = ".github/coc";

fn instruction_file(mode: &str) -> Option<&'static str> {
    Some(match mode {
        "base" => "instructions.md",
        "ask" => "instructions-ask.md",
        "plan" => "instructions-plan.md",
        "autopilot" => "instructions-autopilot.md",
        _ => return None,
    })
}

/// `loadInstructions(rootDir, mode, { scope })`: `base` then the mode's file,
/// trimmed, joined by a blank line and wrapped in `<custom_instruction>`.
/// `scope` is `base`, `mode` or `both` (default). Over
/// [`MAX_INSTRUCTION_SIZE`] UTF-8 bytes, the text is cut to that many UTF-16
/// units.
pub fn load_instructions(root_dir: &str, mode: &str, scope: Option<&str>) -> Option<String> {
    let scope = scope.unwrap_or("both");
    let keys: Vec<&str> = match scope {
        "base" => vec!["base"],
        "mode" => vec![mode],
        _ => vec!["base", mode],
    };
    let mut parts: Vec<String> = Vec::new();
    for key in keys {
        // As before: `both` with mode `base` reads nothing.
        if scope == "both" && key == mode && key == "base" {
            continue;
        }
        let Some(file) = instruction_file(key) else {
            continue;
        };
        let path = node_path::join(&[root_dir, INSTRUCTION_DIR, file]);
        if !node_fs::exists(&path) {
            continue;
        }
        if let Ok(content) = node_fs::read_text(&path) {
            let trimmed = js_trim(&content);
            if !trimmed.is_empty() {
                parts.push(trimmed.to_owned());
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    let combined = parts.join("\n\n");
    if combined.len() > MAX_INSTRUCTION_SIZE {
        let units: Vec<u16> = combined.encode_utf16().take(MAX_INSTRUCTION_SIZE).collect();
        let cut = String::from_utf16_lossy(&units);
        return Some(format!("<custom_instruction>\n{cut}\n</custom_instruction>"));
    }
    Some(format!("<custom_instruction>\n{combined}\n</custom_instruction>"))
}

/// `PromptFileInfo`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptFile {
    pub absolute_path: String,
    pub relative_path: String,
    pub name: String,
    pub source_folder: String,
}

const DEFAULT_PROMPT_LOCATION: &str = ".github/prompts";

/// `findPromptFiles(rootDir, locations)`: every `*.prompt.md` under each
/// location (default `.github/prompts`), depth first in readdir order. A
/// location that fails part way keeps what it found before the failure.
pub fn find_prompt_files(
    cwd: &str,
    root_dir: &str,
    locations: Option<&[String]>,
) -> Vec<PromptFile> {
    let defaults = [DEFAULT_PROMPT_LOCATION.to_owned()];
    let folders = match locations {
        Some(list) if !list.is_empty() => list,
        _ => &defaults[..],
    };
    let mut results = Vec::new();
    for location in folders {
        let folder = if node_path::is_absolute(location) {
            location.clone()
        } else {
            node_path::join(&[root_dir, location])
        };
        if !node_fs::exists(&folder) {
            continue;
        }
        let _ = scan_folder(cwd, &folder, root_dir, location, &mut results);
    }
    results
}

fn scan_folder(
    cwd: &str,
    folder: &str,
    root_dir: &str,
    source_folder: &str,
    results: &mut Vec<PromptFile>,
) -> std::io::Result<()> {
    for entry in node_fs::read_dir(folder)? {
        let full = node_path::join(&[folder, &entry.name]);
        if entry.is_dir {
            scan_folder(cwd, &full, root_dir, source_folder, results)?;
        } else if entry.is_file && entry.name.ends_with(".prompt.md") {
            results.push(PromptFile {
                relative_path: node_path::relative(cwd, root_dir, &full),
                absolute_path: full,
                name: entry.name.replacen(".prompt.md", "", 1),
                source_folder: source_folder.to_owned(),
            });
        }
    }
    Ok(())
}
