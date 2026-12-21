//! Staged "effective skills" folders.
//!
//! CoC's unified skill resolution stages the winning skill of each name as one
//! folder and passes it as the only `skillDirectories` entry. The folder holds
//! a marker file; providers that cannot read `skillDirectories` use it to find
//! the other delivery channel: Claude loads the `claudePlugin` it names, Codex
//! offers the folder itself as an extra skill root.
//!
//! Claude loads a plugin whole, so a plugin skill that lost its name to a
//! higher layer would still be listed. [`without_shadowed_plugin_skills`]
//! hands Claude a copy of such a plugin without those skills.
//!
//! Replaces `packages/coc-agent-sdk/src/effective-skills.ts`; the mirror key is
//! the same SHA-256, so mirrors that code built are reused.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use coc_base::paths::normalize_lexical;
use sha2::{Digest, Sha256};

use crate::transcripts::json::Json;

/// Marker file inside a staged folder.
pub const EFFECTIVE_SKILLS_MARKER: &str = ".coc-effective-skills.json";

/// A staged folder found among `skillDirectories`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveSkillsFolder {
    /// The staged folder: one subfolder per winning skill.
    pub root: String,
    /// Claude plugin folder holding the project and Global winners, when there are any.
    pub claude_plugin: Option<String>,
    /// Skill folders of plugins that lost a name to a higher layer.
    pub shadowed_plugin_skills: Vec<String>,
}

/// The first of `skill_directories` holding a readable marker, read like
/// `JSON.parse` would: a non-string `claudePlugin` or an empty one is left
/// out, non-strings in `shadowedPluginSkills` are dropped, and a marker whose
/// JSON is `null` (or does not parse) does not count.
pub fn find_effective_skills_folder(skill_directories: &[String]) -> Option<EffectiveSkillsFolder> {
    skill_directories.iter().find_map(|root| {
        let bytes = fs::read(Path::new(root).join(EFFECTIVE_SKILLS_MARKER)).ok()?;
        let marker = Json::parse(&String::from_utf8_lossy(&bytes))?;
        if marker == Json::Null {
            // `null.shadowedPluginSkills` throws in the reader this replaced.
            return None;
        }
        Some(EffectiveSkillsFolder {
            root: root.clone(),
            claude_plugin: marker
                .get("claudePlugin")
                .and_then(Json::as_str)
                .filter(|p| !p.is_empty())
                .map(str::to_owned),
            shadowed_plugin_skills: marker
                .get("shadowedPluginSkills")
                .and_then(Json::as_array)
                .map(|dirs| dirs.iter().filter_map(Json::as_str).map(str::to_owned).collect())
                .unwrap_or_default(),
        })
    })
}

/// `path.resolve(p)`: absolute against the current directory, then normalized.
fn resolve(path: &Path) -> PathBuf {
    if path.is_absolute() {
        normalize_lexical(path)
    } else {
        let cwd = std::env::current_dir().unwrap_or_default();
        normalize_lexical(&cwd.join(path))
    }
}

/// JavaScript's default string order (UTF-16 code units).
fn js_order(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn lossy(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// `plugin_directories` with every plugin that holds a shadowed skill swapped
/// for a mirror without those skills, under `<claudePlugin>-mirrors`.
///
/// A mirror is keyed by the plugin path, its content fingerprint and the hidden
/// skills, and is never rewritten, since another live turn may be reading it.
/// Any failure is an error: handing Claude the original plugin would show the
/// skills that must stay hidden.
pub fn without_shadowed_plugin_skills(
    plugin_directories: &[String],
    folder: &EffectiveSkillsFolder,
) -> Result<Vec<String>, String> {
    let claude_plugin = match &folder.claude_plugin {
        Some(plugin) if !folder.shadowed_plugin_skills.is_empty() => plugin,
        _ => return Ok(plugin_directories.to_vec()),
    };
    let shadowed: HashSet<PathBuf> =
        folder.shadowed_plugin_skills.iter().map(|dir| resolve(Path::new(dir))).collect();
    let mirror_root = PathBuf::from(format!("{claude_plugin}-mirrors"));
    plugin_directories.iter().map(|plugin| mirror_plugin(plugin, &shadowed, &mirror_root)).collect()
}

fn mirror_plugin(
    plugin_dir: &str,
    shadowed: &HashSet<PathBuf>,
    mirror_root: &Path,
) -> Result<String, String> {
    let plugin = Path::new(plugin_dir);
    let skills_dir = normalize_lexical(&plugin.join("skills"));
    let skills = match fs::read_dir(&skills_dir) {
        Ok(entries) => entries
            .map(|entry| entry.map(|e| e.file_name()))
            .collect::<io::Result<Vec<_>>>()
            .map_err(|error| unreadable_skills(plugin_dir, &error))?,
        // No skills folder, nothing to hide.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(plugin_dir.to_owned()),
        Err(error) => return Err(unreadable_skills(plugin_dir, &error)),
    };
    let skills_abs = resolve(&skills_dir);
    let mut hidden: Vec<String> = skills
        .iter()
        .map(|name| skills_abs.join(name))
        .filter(|dir| shadowed.contains(dir))
        .map(|dir| lossy(&dir))
        .collect();
    if hidden.is_empty() {
        return Ok(plugin_dir.to_owned());
    }
    hidden.sort_by(|a, b| js_order(a, b));
    hidden.dedup();

    let fingerprint = plugin_content_fingerprint(plugin).map_err(|error| {
        format!("Cannot read plugin \"{plugin_dir}\"; refusing to load it unfiltered: {error}")
    })?;
    let key = mirror_key(&lossy(&resolve(plugin)), &fingerprint, &hidden);
    let base_name =
        plugin.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mirror = normalize_lexical(&mirror_root.join(format!("{key}-{base_name}")));
    if mirror.exists() {
        return Ok(lossy(&mirror));
    }
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let temp = PathBuf::from(format!("{}.tmp-{}-{millis}", lossy(&mirror), std::process::id()));
    let built = fs::create_dir_all(mirror_root)
        .and_then(|()| copy_filtered(plugin, &temp, shadowed))
        .and_then(|()| match fs::rename(&temp, &mirror) {
            Ok(()) => Ok(()),
            // Another turn won the race; its mirror is identical.
            Err(_) if mirror.exists() => fs::remove_dir_all(&temp),
            Err(error) => Err(error),
        });
    if let Err(error) = built {
        let _ = fs::remove_dir_all(&temp);
        return Err(format!(
            "Cannot build the skill-filtered copy of plugin \"{plugin_dir}\"; refusing to load it unfiltered: {error}"
        ));
    }
    Ok(lossy(&mirror))
}

fn unreadable_skills(plugin_dir: &str, error: &io::Error) -> String {
    format!("Cannot read the skills of plugin \"{plugin_dir}\"; refusing to load it unfiltered: {error}")
}

/// First 16 hex digits of `sha256(plugin \0 fingerprint \0 hidden.join(\0))`.
fn mirror_key(plugin: &str, fingerprint: &str, hidden: &[String]) -> String {
    let mut hash = Sha256::new();
    hash.update(plugin.as_bytes());
    hash.update(b"\0");
    hash.update(fingerprint.as_bytes());
    hash.update(b"\0");
    hash.update(hidden.join("\0").as_bytes());
    hex(&hash.finalize())[..16].to_owned()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `fs.cpSync(source, target, { recursive, dereference })` skipping every
/// path in `shadowed`: links are followed, so the copy holds real files.
fn copy_filtered(source: &Path, target: &Path, shadowed: &HashSet<PathBuf>) -> io::Result<()> {
    if shadowed.contains(&resolve(source)) {
        return Ok(());
    }
    if fs::metadata(source)?.is_dir() {
        fs::create_dir_all(target)?;
        let mut stack = vec![(source.to_path_buf(), target.to_path_buf(), 0usize)];
        while let Some((from, to, depth)) = stack.pop() {
            if depth > MAX_COPY_DEPTH {
                return Err(io::Error::other(format!(
                    "{} is nested too deep (a link loop?)",
                    from.display()
                )));
            }
            for entry in fs::read_dir(&from)? {
                let entry = entry?;
                let child = from.join(entry.file_name());
                if shadowed.contains(&resolve(&child)) {
                    continue;
                }
                let dest = to.join(entry.file_name());
                if fs::metadata(&child)?.is_dir() {
                    fs::create_dir(&dest)?;
                    stack.push((child, dest, depth + 1));
                } else {
                    fs::copy(&child, &dest)?;
                }
            }
        }
        Ok(())
    } else {
        fs::copy(source, target).map(|_| ())
    }
}

/// A followed link loop fails the copy instead of filling the disk.
const MAX_COPY_DEPTH: usize = 64;

/// Content fingerprint of what gets mirrored: every file's relative path and
/// bytes (links followed, like the copy does; a directory reached twice is
/// read once). `.git` and `node_modules` are skipped. Any read error fails:
/// a partial fingerprint could serve a stale mirror.
pub fn plugin_content_fingerprint(plugin_dir: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut seen = HashSet::new();
    walk(plugin_dir, "", &mut hash, &mut seen)?;
    Ok(hex(&hash.finalize()))
}

fn walk(
    dir: &Path,
    relative: &str,
    hash: &mut Sha256,
    seen: &mut HashSet<PathBuf>,
) -> io::Result<()> {
    if !seen.insert(fs::canonicalize(dir)?) {
        return Ok(());
    }
    let mut names: Vec<String> = fs::read_dir(dir)?
        .map(|entry| entry.map(|e| e.file_name().to_string_lossy().into_owned()))
        .collect::<io::Result<_>>()?;
    names.sort_by(|a, b| js_order(a, b));
    for name in names {
        if name == ".git" || name == "node_modules" {
            continue;
        }
        let full = dir.join(&name);
        let rel = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
        if fs::metadata(&full)?.is_dir() {
            hash.update(format!("d:{rel}\0").as_bytes());
            walk(&full, &rel, hash, seen)?;
        } else {
            hash.update(format!("f:{rel}\0").as_bytes());
            hash.update(fs::read(&full)?);
            hash.update(b"\0");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
