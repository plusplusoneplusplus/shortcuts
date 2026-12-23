//! The installed Chrome or Chromium, and why one stopped.

use std::fs;

use crate::forge_skills::node_path::join;
use crate::forge_utils::js_trim;
use crate::language_servers::runtimes::native_is_executable;
use crate::ralph::json::Js;

/// Overrides the search with an exact executable.
const PATH_ENV: &str = "COC_BROWSER_PATH";
const LINUX_COMMANDS: [&str; 5] =
    ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
const APPARMOR_HELP: &str = "https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md";

fn variable(env: &Js, name: &str) -> Option<String> {
    match env.prop(name) {
        Js::Str(value) if !value.is_empty() => Some(value),
        _ => None,
    }
}

/// The names in a folder, sorted; none when it cannot be read.
fn names(dir: &str) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// Playwright's own Chromium builds, newest revision first.
fn playwright(platform: &str, env: &Js, home: &str) -> Vec<String> {
    let root = variable(env, "PLAYWRIGHT_BROWSERS_PATH").unwrap_or_else(|| match platform {
        "darwin" => join(&[home, "Library", "Caches", "ms-playwright"]),
        "win32" => {
            let local = variable(env, "LOCALAPPDATA");
            let local = local.unwrap_or_else(|| join(&[home, "AppData", "Local"]));
            join(&[&local, "ms-playwright"])
        }
        _ => join(&[home, ".cache", "ms-playwright"]),
    });
    let mut revisions: Vec<(u64, String)> = names(&root)
        .into_iter()
        .filter_map(|name| Some((name.strip_prefix("chromium-")?.parse().ok()?, name)))
        .collect();
    revisions.sort_by_key(|(revision, _)| std::cmp::Reverse(*revision));
    let mut found = Vec::new();
    for (_, revision) in revisions {
        let dir = join(&[&root, &revision]);
        for build in names(&dir).iter().filter(|name| name.starts_with("chrome-")) {
            let app = |app: &str, name: &str| {
                join(&[&dir, build, &format!("{app}.app"), "Contents", "MacOS", name])
            };
            match platform {
                "darwin" => found.extend([
                    app("Google Chrome for Testing", "Google Chrome for Testing"),
                    app("Chromium", "Chromium"),
                ]),
                "win32" => found.push(join(&[&dir, build, "chrome.exe"])),
                _ => found.push(join(&[&dir, build, "chrome"])),
            }
        }
    }
    found
}

fn installed(platform: &str, env: &Js, home: &str) -> Vec<String> {
    match platform {
        "darwin" => ["Google Chrome", "Chromium", "Microsoft Edge"]
            .iter()
            .flat_map(|name| {
                let app = join(&[&format!("{name}.app"), "Contents", "MacOS", name]);
                [join(&["/Applications", &app]), join(&[home, "Applications", &app])]
            })
            .collect(),
        "win32" => ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(|name| variable(env, name))
            .flat_map(|dir| {
                [
                    join(&[&dir, "Google", "Chrome", "Application", "chrome.exe"]),
                    join(&[&dir, "Microsoft", "Edge", "Application", "msedge.exe"]),
                ]
            })
            .collect(),
        _ => {
            let path = variable(env, "PATH").unwrap_or_default();
            let dirs = path.split(if cfg!(windows) { ';' } else { ':' });
            let dirs: Vec<&str> = dirs.filter(|dir| !dir.is_empty()).collect();
            LINUX_COMMANDS
                .iter()
                .flat_map(|name| dirs.iter().map(move |dir| join(&[dir, name])))
                .collect()
        }
    }
}

/// The browser to start, else a message saying how to get one.
pub(super) fn find(platform: &str, env: &Js, home: &str) -> Result<String, String> {
    if let Some(path) = variable(env, PATH_ENV) {
        return if native_is_executable(&path) {
            Ok(path)
        } else {
            Err(format!("{PATH_ENV} does not point to an executable file: {path}"))
        };
    }
    let mut candidates = installed(platform, env, home);
    candidates.extend(playwright(platform, env, home));
    candidates.into_iter().find(|file| native_is_executable(file)).ok_or_else(|| {
        format!(
            "No Chrome or Chromium found on this server. Install one, for example with \"npx playwright install --with-deps chromium\", or set {PATH_ENV} to its path."
        )
    })
}

/// `{ executable, sandboxBlocked, stderr, code?, signal? }`: why Chromium
/// stopped. Never suggests running it without its sandbox.
pub(super) fn exit_message(op: &Js) -> String {
    if op.prop("sandboxBlocked").truthy() {
        let executable = op.prop("executable").js_string();
        return format!("The system on this server blocks the sandbox of {executable}, so the browser cannot start. Ubuntu 23.10 and later do this to browsers without an AppArmor profile. Install Google Chrome, which has one, or add a profile for this browser: {APPARMOR_HELP}");
    }
    let how = match op.prop("signal") {
        Js::Str(signal) => signal,
        _ => format!("exit code {}", op.prop("code").js_string()),
    };
    let stderr = op.prop("stderr").js_string();
    match js_trim(&stderr) {
        "" => format!("Chromium stopped ({how})"),
        said => format!("Chromium stopped ({how}): {said}"),
    }
}
