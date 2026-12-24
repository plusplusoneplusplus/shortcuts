//! `findExecutableOnPath`: the PATH walk every adapter shares, never through a
//! shell.

use super::npath::NodePath;
use super::Probe;
use crate::transcripts::js_trim;

/// The first `PATH` entry holding an executable `command`, in PATH order.
/// `path_value` is `env.PATH ?? env.Path ?? env.path`; `win32` picks
/// `path.win32` and PATHEXT, as `platform === 'win32'` did.
pub fn find_executable_on_path(
    command: &str,
    path_value: Option<&str>,
    pathext: Option<&str>,
    win32: bool,
    cwd: &str,
    is_executable: &mut dyn FnMut(&str) -> Probe<bool>,
) -> Probe<Option<String>> {
    let Some(path_value) = path_value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let path_api = NodePath::new(win32, cwd);
    let names = executable_names(command, win32, pathext, &path_api);
    for entry in path_value.split(path_api.delimiter()) {
        let directory = strip_surrounding_quotes(js_trim(entry));
        if directory.is_empty() {
            continue;
        }
        for name in &names {
            let candidate = path_api.resolve(&[directory, name]);
            if is_executable(&candidate)? {
                return Ok(Some(candidate));
            }
        }
    }
    Ok(None)
}

fn executable_names(
    command: &str,
    win32: bool,
    pathext: Option<&str>,
    path_api: &NodePath,
) -> Vec<String> {
    if !win32 || !path_api.extname(command).is_empty() {
        return vec![command.to_owned()];
    }
    let extensions = pathext.filter(|value| !value.is_empty()).unwrap_or(".COM;.EXE;.BAT;.CMD");
    extensions
        .split(';')
        .filter(|extension| !extension.is_empty())
        .map(|extension| format!("{command}{}", extension.to_lowercase()))
        .collect()
}

fn strip_surrounding_quotes(value: &str) -> &str {
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        &value[1..value.len() - 1]
    } else {
        value
    }
}
