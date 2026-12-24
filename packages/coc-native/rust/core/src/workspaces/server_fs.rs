//! The server's own file system for the dashboard: the repo folder picker,
//! read-only file reads (the caller checks that a path is trusted) and the
//! search for git repos to register.

use std::collections::HashSet;
use std::fs;

use base64::Engine;
use coc_base::workspace::{node_path_join, node_path_resolve, Host};

use super::{join, OpError, Outcome};
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::{basename, dirname};
use crate::forge_utils::js_trim;
use crate::image_file::node_extname;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;

const READ_MAX_BYTES: u64 = 1024 * 1024;
const BINARY_PROBE_BYTES: usize = 8192;

fn server_error(message: impl Into<String>, status: u16) -> OpError {
    OpError { status: Some(status), ..OpError::new("server", message) }
}

/// Expands `~` and resolves; a blank path is the home folder.
pub fn resolve_path(raw: &str, home: &str) -> String {
    let raw = Some(js_trim(raw)).filter(|p| !p.is_empty()).unwrap_or(home);
    let expanded = match raw.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => format!("{home}{rest}"),
        _ => raw.to_owned(),
    };
    node_path_resolve(cfg!(windows), &expanded)
}

/// A folder's sub-folders by name, links to folders included; `None` when it
/// is not a readable folder.
pub fn browse(dir: &str, show_hidden: bool) -> Option<Js> {
    if !node_fs::is_directory(dir) {
        return None;
    }
    let parent = dirname(dir);
    let mut names: Vec<String> = node_fs::read_dir(dir)
        .ok()?
        .into_iter()
        .filter(|entry| !entry.is_file && (show_hidden || !entry.name.starts_with('.')))
        .filter(|entry| entry.is_dir || node_fs::is_directory(&join(dir, &[&entry.name])))
        .map(|entry| entry.name)
        .collect();
    names.sort_by(|a, b| locale_compare(a, b));
    let entries = names
        .into_iter()
        .map(|name| {
            let is_repo = node_fs::exists(&join(dir, &[&name, ".git"]));
            Js::obj(vec![
                ("name", Js::Str(name)),
                ("type", Js::str("directory")),
                ("isGitRepo", Js::Bool(is_repo)),
            ])
        })
        .collect();
    Some(Js::obj(vec![
        ("path", Js::str(dir)),
        ("parent", if parent == dir { Js::Null } else { Js::Str(parent) }),
        ("entries", Js::Arr(entries)),
    ]))
}

/// One folder for the picker; on Windows with the drives and the default WSL
/// distro's home (`wsl`: the distro and its `$HOME`) beside it.
pub fn browse_for_picker(
    dir: &str,
    show_hidden: bool,
    wsl: Option<(String, Option<String>)>,
) -> Outcome {
    let mut answer =
        browse(dir, show_hidden).ok_or_else(|| server_error("Directory not found", 404))?;
    if cfg!(windows) {
        let drives = windows_drives();
        let (distro, home) = wsl.unzip();
        let roots = browse_roots(distro.as_deref(), home.flatten().as_deref(), &drives);
        answer.set("drives", Js::Arr(drives.into_iter().map(Js::Str).collect()));
        answer.set("browseRoots", roots);
    }
    Ok(answer)
}

/// The existing drive roots (`C:\`).
fn windows_drives() -> Vec<String> {
    ('A'..='Z').map(|letter| format!("{letter}:\\")).filter(|d| node_fs::exists(d)).collect()
}

/// `$HOME` inside a distro; `None` when `wsl.exe` fails or takes over 30 s.
async fn wsl_home(distro: &str) -> Option<String> {
    let root = std::env::var("SystemRoot").ok();
    let wsl = coc_base::workspace::wsl_executable_path(root.as_deref()).ok()?;
    let mut command = tokio::process::Command::new(wsl);
    command.args(["-d", distro, "--", "sh", "-c", "printf %s \"$HOME\""]).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let output = command.stdin(std::process::Stdio::null()).output();
    let output =
        tokio::time::timeout(std::time::Duration::from_secs(30), output).await.ok()?.ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The default WSL distro and its home folder, for `browse_for_picker`.
/// `None` off Windows, where nothing is spawned.
pub async fn default_wsl_home() -> Option<(String, Option<String>)> {
    let distro = coc_base::workspace::default_wsl_distro_async(cfg!(windows)).await?;
    let home = wsl_home(&distro).await;
    Some((distro, home))
}

/// The picker's shortcuts: the distro's home (its root when `home` is
/// unknown), then the drives, each path once.
pub fn browse_roots(distro: Option<&str>, home: Option<&str>, drives: &[String]) -> Js {
    let mut roots = Vec::new();
    if let Some(distro) = distro {
        let share = format!("\\\\wsl$\\{distro}");
        roots.push(match home.map(js_trim).filter(|home| home.starts_with('/')) {
            Some(home) => {
                let segments = home.split('/').filter(|part| !part.is_empty());
                let parts: Vec<&str> = std::iter::once(share.as_str()).chain(segments).collect();
                let path = if parts.len() > 1 { node_path_join(true, &parts) } else { share };
                (format!("WSL Home ({distro})"), path)
            }
            None => (format!("WSL ({distro})"), share),
        });
    }
    roots.extend(drives.iter().map(|drive| (drive.clone(), drive.clone())));
    let mut seen = HashSet::new();
    roots.retain(|(_, path)| seen.insert(path.to_lowercase()));
    Js::Arr(
        roots
            .into_iter()
            .map(|(label, path)| Js::obj(vec![("label", Js::Str(label)), ("path", Js::Str(path))]))
            .collect(),
    )
}

fn mime_type(file: &str) -> &'static str {
    match node_extname(file).to_lowercase().as_str() {
        ".js" | ".mjs" | ".cjs" | ".jsx" => "application/javascript",
        ".ts" | ".tsx" => "application/typescript",
        ".json" => "application/json",
        ".html" | ".htm" => "text/html",
        ".css" => "text/css",
        ".md" | ".markdown" => "text/markdown",
        ".txt" | ".env" | ".log" | ".lock" => "text/plain",
        ".xml" => "application/xml",
        ".yaml" | ".yml" => "application/x-yaml",
        ".toml" => "application/toml",
        ".sh" | ".bash" => "application/x-sh",
        ".py" => "text/x-python",
        ".rb" => "text/x-ruby",
        ".go" => "text/x-go",
        ".rs" => "text/x-rust",
        ".java" => "text/x-java",
        ".c" | ".h" => "text/x-c",
        ".cpp" | ".hpp" => "text/x-c++",
        ".cs" => "text/x-csharp",
        ".swift" => "text/x-swift",
        ".kt" => "text/x-kotlin",
        ".scala" => "text/x-scala",
        ".php" => "text/x-php",
        ".sql" => "application/sql",
        ".graphql" => "application/graphql",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".ico" => "image/x-icon",
        ".pdf" => "application/pdf",
        ".zip" => "application/zip",
        ".gz" => "application/gzip",
        ".csv" => "text/csv",
        _ => "application/octet-stream",
    }
}

/// A file of at most 1 MiB: text as it is, binary (a NUL near the start) in
/// base64.
pub fn read(path: &str) -> Outcome {
    let missing = || server_error("File not found", 404);
    let meta = fs::metadata(path).map_err(|_| missing())?;
    if !meta.is_file() {
        return Err(missing());
    }
    if meta.len() > READ_MAX_BYTES {
        let message = format!("File exceeds maximum size of {READ_MAX_BYTES} bytes");
        return Err(server_error(message, 413));
    }
    let bytes = fs::read(path).map_err(|e| OpError::fs(&e, "open", path, None))?;
    let (encoding, content) = if bytes.iter().take(BINARY_PROBE_BYTES).any(|&b| b == 0) {
        ("base64", base64::engine::general_purpose::STANDARD.encode(&bytes))
    } else {
        ("utf-8", String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(Js::obj(vec![
        ("path", Js::str(path)),
        ("size", Js::Num(bytes.len() as f64)),
        ("content", Js::Str(content)),
        ("encoding", Js::str(encoding)),
        ("mimeType", Js::str(mime_type(path))),
    ]))
}

/// Where `host` finds a workspace root's `.git`: a WSL root's is on its share.
/// `None` when the root's distro is unknown.
fn git_directory(host: &Host, root: &str) -> Option<String> {
    host.resolve_path_for_host_filesystem(root, &[".git"]).ok()
}

/// True when a workspace root holds `.git`.
pub fn has_git_directory(root: &str) -> bool {
    git_directory(&Host::current(), root).is_some_and(|git| node_fs::exists(&git))
}

/// Git repos at `dir` (itself and its direct children) that are not among the
/// `registered` roots.
pub fn discover_repos(dir: &str, registered: &[String]) -> Outcome {
    let refuse = |message: &str| Err(OpError::new("discover", message));
    let resolve = |p: &str| node_path_resolve(cfg!(windows), p);
    if js_trim(dir).is_empty() {
        return refuse("path is required");
    }
    let dir = resolve(dir);
    if !node_fs::exists(&dir) {
        return refuse("path does not exist");
    }
    if !node_fs::is_directory(&dir) {
        return refuse("path is not a directory");
    }
    let Ok(entries) = node_fs::read_dir(&dir) else { return refuse("unable to read directory") };
    let registered: HashSet<String> = registered.iter().map(|root| resolve(root)).collect();
    let children = entries.into_iter().filter(|e| e.is_dir).map(|e| join(&dir, &[&e.name]));
    let repos = std::iter::once(dir.clone())
        .chain(children)
        .filter(|path| {
            node_fs::exists(&join(path, &[".git"])) && !registered.contains(&resolve(path))
        })
        .map(|path| Js::obj(vec![("name", Js::Str(basename(&path))), ("path", Js::Str(path))]))
        .collect();
    Ok(Js::Arr(repos))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots(distro: Option<&str>, home: Option<&str>, drives: &[&str]) -> Vec<(String, String)> {
        let drives: Vec<String> = drives.iter().map(|d| d.to_string()).collect();
        let Js::Arr(items) = browse_roots(distro, home, &drives) else { unreachable!() };
        items
            .iter()
            .map(|root| (root.prop("label").js_string(), root.prop("path").js_string()))
            .collect()
    }

    fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        expected.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn a_wsl_roots_git_folder_is_looked_up_on_its_share() {
        let find = |win32: bool, distro: Option<&str>, root: &str| {
            let host = Host { win32, default_distro: distro.map(str::to_owned) };
            git_directory(&host, root)
        };
        let on_share = Some(r"\\wsl$\Ubuntu\home\tester\repo\.git".to_owned());
        assert_eq!(find(true, Some("Ubuntu"), "/home/tester/repo"), on_share);
        assert_eq!(find(true, None, r"\\wsl.localhost\Ubuntu\home\tester\repo"), on_share);
        assert_eq!(find(true, None, "/home/tester/repo"), None);
        assert_eq!(find(true, None, r"C:\src\repo").as_deref(), Some(r"C:\src\repo\.git"));
        let linux = find(false, None, "/home/tester/repo");
        assert_eq!(linux.as_deref(), Some("/home/tester/repo/.git"));
    }

    #[test]
    fn picker_lists_the_wsl_home_then_the_drives() {
        assert_eq!(
            roots(Some("Ubuntu-24.04"), Some("/home/dev\n"), &["C:\\", "Q:\\"]),
            pairs(&[
                ("WSL Home (Ubuntu-24.04)", r"\\wsl$\Ubuntu-24.04\home\dev"),
                ("C:\\", "C:\\"),
                ("Q:\\", "Q:\\"),
            ])
        );
        assert_eq!(roots(None, None, &["C:\\", "c:\\"]), pairs(&[("C:\\", "C:\\")]));
    }

    #[test]
    fn picker_keeps_the_distro_root_when_its_home_is_unknown() {
        let root = pairs(&[("WSL (Ubuntu)", r"\\wsl$\Ubuntu")]);
        assert_eq!(roots(Some("Ubuntu"), None, &[]), root);
        assert_eq!(roots(Some("Ubuntu"), Some("~"), &[]), root);
        assert_eq!(
            roots(Some("Ubuntu"), Some("/"), &[]),
            pairs(&[("WSL Home (Ubuntu)", r"\\wsl$\Ubuntu")])
        );
    }

    #[test]
    fn paths_expand_the_home_folder() {
        let home = if cfg!(windows) { r"C:\home\dev" } else { "/home/dev" };
        assert_eq!(resolve_path("  ", home), home);
        assert_eq!(resolve_path(" ~ ", home), home);
        assert_eq!(resolve_path("~/a/../b", home), join(home, &["b"]));
        assert!(resolve_path("~other", home).ends_with("~other"));
    }
}
