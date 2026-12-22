//! `session-workspace.ts`: an owner's extension session state lives at
//! `<dataDir>/repos/<workspaceId>/canvas-ext/session-state/p-<hex(processId)>`.

use std::fs;
use std::io::ErrorKind;

use super::paths::{self, Flavor};
use super::{hex, Failure, Owner};

fn valid_workspace_id(workspace_id: &str) -> bool {
    !workspace_id.is_empty()
        && workspace_id != "."
        && workspace_id != ".."
        && !workspace_id.contains(['\\', '/', ':'])
}

/// `<dataDir>/repos/<ws>/canvas-ext/session-state`, resolved.
pub fn state_root(
    flavor: Flavor,
    cwd: &str,
    data_dir: &str,
    workspace_id: &str,
) -> Result<String, Failure> {
    if !valid_workspace_id(workspace_id) {
        return Err(Failure::error("Invalid canvas workspace ID"));
    }
    let inner = paths::join(flavor, &["canvas-ext", "session-state"]);
    let joined = paths::join(flavor, &[data_dir, "repos", workspace_id, &inner]);
    Ok(paths::resolve(flavor, cwd, &joined))
}

/// `sessionWorkspacePath`. The caller rejects ill-formed UTF-16 ids (they
/// cannot reach Rust intact) with the same message.
pub fn session_workspace_path(
    flavor: Flavor,
    cwd: &str,
    data_dir: &str,
    owner: &Owner,
) -> Result<String, Failure> {
    if owner.process_id.is_empty() {
        return Err(Failure::error("Invalid canvas conversation ID"));
    }
    let state = state_root(flavor, cwd, data_dir, &owner.workspace_id)?;
    Ok(paths::join(flavor, &[&state, &format!("p-{}", hex(owner.process_id.as_bytes()))]))
}

/// Directory names below `directory` (`readdir` with file types; a symlink is
/// not a directory). A missing directory has none.
fn directories(directory: &str) -> Result<Vec<String>, Failure> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(Failure::io(&e, "scandir", directory, None)),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| Failure::io(&e, "scandir", directory, None))?;
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    if cfg!(not(windows)) {
        names.sort();
    }
    Ok(names)
}

fn decode_owner_dir(name: &str) -> Option<String> {
    let digits = name.strip_prefix("p-")?;
    if digits.is_empty()
        || digits.len() % 2 != 0
        || !digits.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let bytes: Vec<u8> = (0..digits.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&digits[i..i + 2], 16).unwrap_or(0))
        .collect();
    let process_id = String::from_utf8_lossy(&bytes).into_owned();
    (format!("p-{}", hex(process_id.as_bytes())) == name).then_some(process_id)
}

/// `listSessionWorkspaceOwners`: owners with session state or generated
/// packages on disk, in directory order.
pub fn list_session_workspace_owners(
    flavor: Flavor,
    cwd: &str,
    data_dir: &str,
) -> Result<Vec<Owner>, Failure> {
    let mut owners = Vec::new();
    let repos = paths::resolve(flavor, cwd, data_dir);
    for workspace_id in directories(&paths::join(flavor, &[&repos, "repos"]))? {
        if !valid_workspace_id(&workspace_id) {
            continue;
        }
        let state = state_root(flavor, cwd, data_dir, &workspace_id)?;
        let generated = paths::join(flavor, &[&paths::dirname(flavor, &state), "generated"]);
        let mut names = directories(&state)?;
        for name in directories(&generated)? {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        for name in names {
            if let Some(process_id) = decode_owner_dir(&name) {
                owners.push(Owner { workspace_id: workspace_id.clone(), process_id });
            }
        }
    }
    Ok(owners)
}
