//! Where a sandbox chat runs: only inside its own sandbox, also after the
//! sandbox was restored in another folder.

use std::fs;

use crate::forge_skills::{node_fs, node_path};
use crate::language_servers::runtimes::native_realpath;
use crate::llm_tools::{ToolError, ToolResult};
use crate::ralph::json::Js;

/// The folder named `id` that `previous` is in or is.
fn saved_root(cwd: &str, previous: &str, id: &str) -> Option<String> {
    let mut root = node_path::resolve(cwd, &[previous]);
    loop {
        if node_path::basename(&root) == id {
            return Some(root);
        }
        let parent = node_path::dirname(&root);
        if parent == root {
            return None;
        }
        root = parent;
    }
}

fn real_path(path: &str) -> Result<String, ToolError> {
    // The caller sees the reason Node gave for a path that is gone.
    native_realpath(path).ok_or_else(|| {
        let error =
            fs::canonicalize(path).err().unwrap_or_else(|| std::io::ErrorKind::NotFound.into());
        ToolError::new(node_fs::node_error(&error, "realpath", Some(path), None))
    })
}

/// Whether `path` is `root` or below it (both resolved).
pub(super) fn is_within(cwd: &str, root: &str, path: &str) -> bool {
    let relative = node_path::relative(cwd, root, path);
    let up = relative == ".." || relative.starts_with("../") || relative.starts_with("..\\");
    !up && !node_path::is_absolute(&relative)
}

/// `previous` moved to where the sandbox is now; its root without one. Never
/// a path outside the sandbox, nor one of another checkout.
fn execution_path(cwd: &str, sandbox: &Js, previous: Option<&str>) -> Result<String, ToolError> {
    let sandbox_root = sandbox.prop("rootPath").js_string();
    let stat = fs::symlink_metadata(&sandbox_root).map_err(|error| {
        ToolError::new(node_fs::node_error(&error, "lstat", Some(&sandbox_root), None))
    })?;
    if stat.file_type().is_symlink() {
        return Err(ToolError::new("The sandbox root is a symbolic link"));
    }
    let target = match previous.filter(|path| !path.is_empty()) {
        None => sandbox_root.clone(),
        Some(previous) => {
            let root =
                saved_root(cwd, previous, &sandbox.prop("id").js_string()).ok_or_else(|| {
                    ToolError::new("The saved execution path does not belong to this sandbox")
                })?;
            let inside = node_path::relative(cwd, &root, &node_path::resolve(cwd, &[previous]));
            node_path::join(&[&sandbox_root, &inside])
        }
    };
    let (root, actual) = (real_path(&sandbox_root)?, real_path(&target)?);
    if !is_within(cwd, &root, &actual) || !node_fs::is_directory(&actual) {
        return Err(ToolError::new(
            "The restored execution directory is outside this sandbox or is not a directory",
        ));
    }
    Ok(target)
}

/// `previous` as it is in the sandbox now; the sandbox's root without one.
pub fn sandbox_path(args: &Js) -> ToolResult {
    let previous = args.get("previous").filter(|path| !path.is_nullish()).map(Js::js_string);
    let cwd = args.prop("cwd").js_string();
    execution_path(&cwd, &args.prop("sandbox"), previous.as_deref()).map(Js::Str)
}

/// The working directory and folder a sandbox chat saved, as they are now. A
/// folder outside the sandbox stays as written.
pub fn execution_paths(args: &Js) -> ToolResult {
    let cwd = args.prop("cwd").js_string();
    let sandbox = args.prop("sandbox");
    let text = |key: &str| args.get(key).filter(|value| !value.is_nullish()).map(Js::js_string);
    let folder = text("folderPath").filter(|path| !path.is_empty());
    let id = sandbox.prop("id").js_string();
    let owned = folder.as_deref().filter(|path| saved_root(&cwd, path, &id).is_some());
    let previous = text("workingDirectory");
    let working = execution_path(&cwd, &sandbox, previous.as_deref().or(owned))?;
    let folder = match owned {
        Some(path) => Some(execution_path(&cwd, &sandbox, Some(path))?),
        None => folder.clone(),
    };
    Ok(Js::obj(vec![
        ("workingDirectory", Js::Str(working)),
        ("folderPath", Js::opt_str(folder.as_deref())),
    ]))
}
