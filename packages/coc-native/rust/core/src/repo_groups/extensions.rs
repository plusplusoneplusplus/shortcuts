//! A project's own MCP servers and skills, and the ones it turned off, as its
//! sandbox threads see them: packing the skills for another server, keeping
//! what another server sent (`<dataDir>/repos/<sandbox>/project-extensions`),
//! and adding the project's servers to a chat's. Was the file half of coc's
//! `server/workspaces/project-extensions.ts`.

use std::fs::{self, OpenOptions};
use std::io::Write;

use super::file::string_list;
use super::values::strings;
use crate::comments::page::node_base64_decode;
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::{dirname, join};
use crate::image_file::to_base64;
use crate::ralph::json::Js;
use crate::workspaces::{make_dir, write_file, OpError, Outcome};

/// Largest skill file sent to another server.
pub const SKILL_FILE_MAX_BYTES: u64 = 1024 * 1024;
/// The most all skills may send.
pub const SKILLS_MAX_BYTES: u64 = 4 * 1024 * 1024;

const SAVED_FILE: &str = "extensions.json";

fn saved_root(data_dir: &str, workspace_id: &str) -> String {
    join(&[data_dir, "repos", workspace_id, "project-extensions"])
}

fn array(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

fn object_or_empty(value: Js) -> Js {
    match value {
        Js::Obj(_) => value,
        _ => Js::Obj(Vec::new()),
    }
}

/// A skill or file path that stays inside its folder: no absolute paths, no
/// `..`, no empty segments.
fn safe_relative(path: &str) -> bool {
    !path.contains('\\') && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// Adds a skill folder's files to `files`, while they fit in the limits. The
/// skill's own `SKILL.md` goes first: without it the skill can't be sent, and
/// Windows lists it after files such as `assets`. The rest go by name, so every
/// platform sends the same files.
fn pack(dir: &str, rel: &str, total: &mut u64, files: &mut Vec<Js>) -> Result<(), OpError> {
    let mut children = node_fs::read_dir(dir).unwrap_or_default();
    children.sort_by(|a, b| {
        let later = |name: &str| !(rel.is_empty() && name == "SKILL.md");
        (later(&a.name), &a.name).cmp(&(later(&b.name), &b.name))
    });
    for child in children {
        let path = join(&[dir, &child.name]);
        let rel = if rel.is_empty() { child.name } else { format!("{rel}/{}", child.name) };
        if child.is_dir {
            pack(&path, &rel, total, files)?;
            continue;
        }
        let Some(meta) = fs::metadata(&path).ok().filter(|_| child.is_file) else { continue };
        if meta.len() > SKILL_FILE_MAX_BYTES || *total + meta.len() > SKILLS_MAX_BYTES {
            continue;
        }
        *total += meta.len();
        let bytes = fs::read(&path).map_err(|e| OpError::fs(&e, "open", &path, None))?;
        files.push(Js::obj(vec![("path", Js::Str(rel)), ("content", Js::Str(to_base64(&bytes)))]));
    }
    Ok(())
}

/// What a remote sandbox of a project gets: the project's own servers and
/// skills, and its off lists; `undefined` when it has none of them.
pub fn pack_for_sandbox(project: &Js) -> Outcome {
    let mut skills = Vec::new();
    let mut total = 0;
    if let Js::Str(skills_dir) = project.prop("skillsDir") {
        for entry in node_fs::read_dir(&skills_dir).unwrap_or_default() {
            if !entry.is_dir {
                continue;
            }
            let mut files = Vec::new();
            pack(&join(&[&skills_dir, &entry.name]), "", &mut total, &mut files)?;
            if files.iter().any(|file| file.prop("path") == Js::str("SKILL.md")) {
                let skill = vec![("name", Js::Str(entry.name)), ("files", Js::Arr(files))];
                skills.push(Js::obj(skill));
            }
        }
    }
    let filled = |value: Js| match &value {
        Js::Obj(entries) if !entries.is_empty() => value,
        Js::Arr(items) if !items.is_empty() => value,
        _ => Js::Undef,
    };
    let packed = super::file::compact(vec![
        ("mcpServers", filled(project.prop("mcpServers"))),
        ("mcpOff", filled(project.prop("mcpOff"))),
        ("skillsOff", filled(project.prop("skillsOff"))),
        ("skills", filled(Js::Arr(skills))),
    ]);
    Ok(filled(packed))
}

/// `fs.writeFile(path, data, { mode: 0o600 })`: server definitions can hold
/// secrets.
fn write_private(path: &str, data: &[u8]) -> Result<(), OpError> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(path)
        .and_then(|mut file| file.write_all(data))
        .map_err(|e| OpError::fs(&e, "open", path, None))
}

/// Keeps what another server sent for a sandbox it made: off lists and servers
/// in one file, skills as folders. Replaces an earlier copy; unsafe names and
/// paths are skipped.
pub fn save(data_dir: &str, workspace_id: &str, extensions: &Js) -> Outcome {
    let root = saved_root(data_dir, workspace_id);
    node_fs::remove_all(&root).map_err(|message| OpError::new("fs", message))?;
    make_dir(&root)?;
    let saved = Js::obj(vec![
        ("mcpServers", object_or_empty(extensions.prop("mcpServers"))),
        ("mcpOff", strings(string_list(&extensions.prop("mcpOff")))),
        ("skillsOff", strings(string_list(&extensions.prop("skillsOff")))),
    ]);
    write_private(&join(&[&root, SAVED_FILE]), saved.to_json().as_bytes())?;
    let mut total = 0;
    for skill in array(extensions.prop("skills")) {
        let Js::Str(name) = skill.prop("name") else { continue };
        if !safe_relative(&name) || name.contains('/') {
            continue;
        }
        for file in array(skill.prop("files")) {
            let (Js::Str(path), Js::Str(content)) = (file.prop("path"), file.prop("content"))
            else {
                continue;
            };
            if !safe_relative(&path) {
                continue;
            }
            let bytes = node_base64_decode(&content.encode_utf16().collect::<Vec<_>>());
            let size = bytes.len() as u64;
            if size > SKILL_FILE_MAX_BYTES || total + size > SKILLS_MAX_BYTES {
                continue;
            }
            total += size;
            let mut target = vec![root.as_str(), "skills", name.as_str()];
            target.extend(path.split('/'));
            let target = join(&target);
            make_dir(&dirname(&target))?;
            write_file(&target, &bytes)?;
        }
    }
    Ok(Js::Undef)
}

/// What [`save`] kept for a sandbox; `undefined` when there is nothing.
pub fn read_saved(data_dir: &str, workspace_id: &str) -> Js {
    let root = saved_root(data_dir, workspace_id);
    let saved = node_fs::read_text(&join(&[&root, SAVED_FILE])).ok();
    let Some(saved) = saved.and_then(|text| Js::parse(&text)).filter(|js| *js != Js::Null) else {
        return Js::Undef;
    };
    let skills = join(&[&root, "skills"]);
    let mut out = Js::obj(vec![
        ("mcpServers", object_or_empty(saved.prop("mcpServers"))),
        ("mcpOff", strings(string_list(&saved.prop("mcpOff")))),
        ("skillsOff", strings(string_list(&saved.prop("skillsOff")))),
    ]);
    if node_fs::exists(&skills) {
        out.set("skillsDir", Js::Str(skills));
    }
    out
}

/// Adds the project's own servers to a sandbox chat's MCP map (the project's
/// definition wins a name clash, also when it is switched off) and drops the
/// ones the project turned off. `undefined` stays so when the project adds
/// nothing, so the caller keeps its default load.
pub fn merge_servers(servers: &Js, project: &Js) -> Js {
    let own = project.prop("mcpServers").spread_entries();
    if !servers.truthy() && own.is_empty() {
        return Js::Undef;
    }
    let off = string_list(&project.prop("mcpOff"));
    let mut out = Js::Obj(servers.spread_entries());
    for name in &off {
        out.remove(name);
    }
    for (name, config) in own {
        out.remove(&name);
        if off.contains(&name) || config.prop("enabled") == Js::Bool(false) {
            continue;
        }
        let tools = config.prop("tools");
        let tools = if tools.is_nullish() { Js::Arr(vec![Js::str("*")]) } else { tools };
        out.set(&name, config.spread(vec![("tools", tools)]));
    }
    out
}

/// Runs one operation that moves whole skill folders; `op` names it.
pub fn run(data_dir: &str, op: &Js) -> Outcome {
    match op.prop("op").js_string().as_str() {
        "pack" => pack_for_sandbox(&op.prop("project")),
        "save" => save(data_dir, &op.prop("workspaceId").js_string(), &op.prop("extensions")),
        other => Err(OpError::new("error", format!("unknown extensions operation {other}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_skill_files_are_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let skill = dir.path().join("skills").join("big");
        fs::create_dir_all(&skill).unwrap();
        fs::write(skill.join("SKILL.md"), "x").unwrap();
        for (name, size) in [("A", 0), ("b", 0), ("c", 0), ("d", 0), ("over", 1), ("z", 2)] {
            let bytes = if size == 2 { 8 } else { SKILL_FILE_MAX_BYTES as usize + size };
            fs::write(skill.join(name), vec![0; bytes]).unwrap();
        }
        let skills_dir = dir.path().join("skills").to_string_lossy().into_owned();
        let packed = pack_for_sandbox(&Js::obj(vec![("skillsDir", Js::Str(skills_dir))])).unwrap();
        let files = array(array(packed.prop("skills"))[0].prop("files"));
        let mut names: Vec<_> = files.iter().map(|f| f.prop("path").js_string()).collect();
        names.sort();
        // Three full files and the small ones fit in 4 MiB; `d` and `over` do not.
        assert_eq!(names, ["A", "SKILL.md", "b", "c", "z"]);

        let data_dir = dir.path().to_string_lossy().into_owned();
        save(&data_dir, "sandbox-x", &packed).unwrap();
        let kept = read_saved(&data_dir, "sandbox-x").prop("skillsDir").js_string();
        let kept = std::path::Path::new(&kept).join("big");
        assert_eq!(fs::metadata(kept.join("A")).unwrap().len(), SKILL_FILE_MAX_BYTES);
        assert!(!kept.join("d").exists());
    }
}
