//! Data-dir and path helpers.
//!
//! Two groups:
//!
//! - Host paths ([`expand_home_path`], [`resolve_data_dir`], [`coc_data_dir`]):
//!   the rules the TypeScript server applies to `--data-dir`, `COC_DATA_DIR`
//!   and `~` (`packages/coc/src/commands/serve.ts`, `cli.ts`,
//!   `executors/skill-config-resolver.ts`). Results are lexically normalized
//!   the way Node's `path.join` / `path.resolve` normalize; only
//!   [`real_entry`] touches the filesystem.
//! - Path strings ([`to_forward_slashes`] .. [`to_wsl_unc_path`]): exact ports
//!   shared with `coc-shared/src/path-utils.ts`, which are platform-independent
//!   string transforms.

use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};

/// CoC directory name under the home directory (`COC_DIR`).
pub const COC_DIR: &str = ".coc";
/// Config file inside a data dir (`CONFIG_FILE_NAME`).
pub const CONFIG_FILE_NAME: &str = "config.yaml";
/// Log directory inside a data dir (`serve` defaults `--log-dir` to it).
pub const LOGS_DIR_NAME: &str = "logs";
/// Environment override for the server/CLI data dir.
pub const COC_DATA_DIR_ENV: &str = "COC_DATA_DIR";
/// Environment override the desktop app passes to its forked server.
pub const COC_DESKTOP_DATA_DIR_ENV: &str = "COC_DESKTOP_DATA_DIR";

// ---------------------------------------------------------------------------
// Host paths
// ---------------------------------------------------------------------------

/// CoC's Node entry with links resolved, the way Node resolves its main
/// module: an installed `coc` is a link in a `bin` folder, far from the
/// package's files and its `node_modules`. An entry that can't be resolved,
/// such as one inside an `app.asar`, is taken as given.
pub fn real_entry(entry: &Path) -> PathBuf {
    let Ok(real) = std::fs::canonicalize(entry) else { return entry.to_owned() };
    // Windows answers with a `\\?\` path; programs are started with plain ones.
    match real.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        Some(_) => entry.to_owned(),
        None => real,
    }
}

/// Lexically normalize like Node's `path.normalize`: drop `.`, fold `..`
/// into the preceding normal component, never climb above a root. A path that
/// normalizes to nothing becomes `.`.
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out: Vec<Component<'_>> = Vec::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => match out.last() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                _ => out.push(c),
            },
            _ => out.push(c),
        }
    }
    if out.is_empty() {
        return PathBuf::from(".");
    }
    let mut normalized = PathBuf::new();
    for c in out {
        match c {
            Component::Normal(name) => push_name(&mut normalized, name),
            _ => normalized.push(c),
        }
    }
    normalized
}

/// Add one plain name below `path`. On Windows a name such as `C:` can stand
/// inside a path (`<root>\x\C:`), but `PathBuf::push` reads it as a drive and
/// replaces the whole path, which would leave a root already checked. Like
/// Node's `path.join`, this keeps it a name, which Windows then refuses.
pub fn push_name(path: &mut PathBuf, name: &OsStr) {
    if !matches!(Path::new(name).components().next(), Some(Component::Prefix(_))) {
        path.push(name);
        return;
    }
    let mut text = std::mem::take(path).into_os_string();
    if !text.is_empty() && !matches!(text.as_encoded_bytes().last(), Some(b'\\' | b'/')) {
        text.push(std::path::MAIN_SEPARATOR_STR);
    }
    text.push(name);
    *path = text.into();
}

/// `path.join(base, rest)`: concatenate, then normalize.
fn join_normalized(base: &Path, rest: &str) -> PathBuf {
    let mut joined = base.as_os_str().to_owned();
    if !rest.is_empty() {
        joined.push(std::path::MAIN_SEPARATOR_STR);
        joined.push(rest);
    }
    normalize_lexical(Path::new(&joined))
}

/// `expandHomePath(folder, homedir)`: `~` alone is the home directory, `~/x`
/// and `~\x` are joined beneath it, anything else (including `~user`) is
/// returned unchanged.
pub fn expand_home_path(path: &str, home: &Path) -> PathBuf {
    if path == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        return join_normalized(home, rest);
    }
    PathBuf::from(path)
}

/// `resolveDataDir(dir)` from `serve.ts` / `wipe-data.ts`: a leading `~` is
/// replaced by the home directory (`path.join(home, dir.slice(1))`, so
/// `~foo` becomes `<home>/foo`), anything else is `path.resolve`d against
/// `cwd`.
pub fn resolve_data_dir(dir: &str, home: &Path, cwd: &Path) -> PathBuf {
    if let Some(rest) = dir.strip_prefix('~') {
        return join_normalized(home, rest);
    }
    let p = Path::new(dir);
    if p.is_absolute() {
        normalize_lexical(p)
    } else {
        normalize_lexical(&cwd.join(p))
    }
}

/// Inputs to [`resolve_coc_data_dir`], split out so the rule is testable
/// without touching the process environment.
#[derive(Debug, Clone)]
pub struct DataDirInputs<'a> {
    /// An explicit `--data-dir` value.
    pub explicit: Option<&'a str>,
    /// The value of the environment override (normally `COC_DATA_DIR`).
    pub env: Option<&'a str>,
    /// The home directory (`os.homedir()`).
    pub home: &'a Path,
    /// The working directory relative paths resolve against.
    pub cwd: &'a Path,
}

/// The CoC data dir: `explicit || env || '~/.coc'` (empty strings count as
/// unset, as with JavaScript `||`), then [`resolve_data_dir`].
pub fn resolve_coc_data_dir(inputs: &DataDirInputs<'_>) -> PathBuf {
    let chosen = [inputs.explicit, inputs.env]
        .into_iter()
        .flatten()
        .find(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("~/{COC_DIR}"));
    resolve_data_dir(&chosen, inputs.home, inputs.cwd)
}

/// `os.homedir()`: `HOME` on Unix and `USERPROFILE` on Windows when set and
/// non-empty, otherwise the platform account lookup.
pub fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    match std::env::var_os(var) {
        Some(v) if !v.is_empty() => Some(PathBuf::from(v)),
        _ => std::env::home_dir(),
    }
}

/// The process's CoC data dir, reading `COC_DATA_DIR`, the home directory
/// and the current directory. `explicit` is a `--data-dir` value.
pub fn coc_data_dir(explicit: Option<&str>) -> std::io::Result<PathBuf> {
    data_dir_from_env(explicit, COC_DATA_DIR_ENV)
}

/// The desktop-forked server's data dir: `COC_DESKTOP_DATA_DIR || ~/.coc`
/// (`coc-desktop/src/server-entry.ts`).
pub fn desktop_data_dir() -> std::io::Result<PathBuf> {
    data_dir_from_env(None, COC_DESKTOP_DATA_DIR_ENV)
}

fn data_dir_from_env(explicit: Option<&str>, env_var: &str) -> std::io::Result<PathBuf> {
    let home = home_dir().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::NotFound, "home directory not found")
    })?;
    let cwd = std::env::current_dir()?;
    let env: Option<OsString> = std::env::var_os(env_var);
    let env = env.as_ref().and_then(|v| v.to_str());
    Ok(resolve_coc_data_dir(&DataDirInputs { explicit, env, home: &home, cwd: &cwd }))
}

/// `configFilePathForDataDir`: `<dataDir>/config.yaml`.
pub fn config_file_path_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(CONFIG_FILE_NAME)
}

/// `<dataDir>/logs`, the default `--log-dir`.
pub fn log_dir_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LOGS_DIR_NAME)
}

// ---------------------------------------------------------------------------
// Platform-independent path strings
// ---------------------------------------------------------------------------

/// JavaScript `.` (without the `s` flag) does not match line terminators.
fn has_line_terminator(s: &str) -> bool {
    s.chars().any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

fn is_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &s[prefix.len()..])
}

/// `\\wsl$\` or `\\wsl.localhost\` (any case), returning the rest.
fn strip_wsl_unc_prefix(p: &str) -> Option<&str> {
    let rest = p.strip_prefix("\\\\")?;
    let rest = strip_prefix_ci(rest, "wsl$").or_else(|| strip_prefix_ci(rest, "wsl.localhost"))?;
    rest.strip_prefix('\\')
}

/// `toForwardSlashes`.
pub fn to_forward_slashes(p: &str) -> String {
    p.replace('\\', "/")
}

/// `isWindowsDrivePath`: `C:\...` or `D:/...`.
pub fn is_windows_drive_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// `isLinuxAbsolutePath`.
pub fn is_linux_absolute_path(p: &str) -> bool {
    p.starts_with('/')
}

/// `isWslUncPath`: `\\wsl$\<distro>[\...]` or `\\wsl.localhost\<distro>[\...]`.
pub fn is_wsl_unc_path(p: &str) -> bool {
    parse_wsl_unc_path(p).is_some()
}

/// `getWslUncRoot`: `//wsl$/<distro>` (forward slashes, original case of the
/// host part) for either slash style, or `None`.
pub fn get_wsl_unc_root(p: &str) -> Option<String> {
    let fwd = to_forward_slashes(p);
    let rest = fwd.strip_prefix("//")?;
    let host_len = if strip_prefix_ci(rest, "wsl$/").is_some() {
        4
    } else if strip_prefix_ci(rest, "wsl.localhost/").is_some() {
        13
    } else {
        return None;
    };
    let host = &rest[..host_len];
    let after = &rest[host_len + 1..];
    let distro = &after[..after.find('/').unwrap_or(after.len())];
    if distro.is_empty() {
        return None;
    }
    Some(format!("//{host}/{distro}"))
}

/// A parsed WSL UNC path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WslUncPath {
    /// The distro name.
    pub distro: String,
    /// The Linux path inside the distro (`/` when there is none).
    pub linux_path: String,
}

/// `parseWslUncPath`.
pub fn parse_wsl_unc_path(p: &str) -> Option<WslUncPath> {
    let rest = strip_wsl_unc_prefix(p)?;
    let (distro, remainder) = match rest.find('\\') {
        Some(i) => (&rest[..i], Some(&rest[i + 1..])),
        None => (rest, None),
    };
    if distro.is_empty() {
        return None;
    }
    if remainder.is_some_and(has_line_terminator) {
        return None;
    }
    let remainder = remainder.map(to_forward_slashes).unwrap_or_default();
    let linux_path = if remainder.is_empty() { "/".to_owned() } else { format!("/{remainder}") };
    Some(WslUncPath { distro: distro.to_owned(), linux_path })
}

/// `^\\[^\\]+\\[^\\]+[\\/]?$` — a bare UNC share root.
fn is_unc_share_root(p: &str) -> bool {
    let Some(rest) = p.strip_prefix("\\\\") else { return false };
    let Some((server, share)) = rest.split_once('\\') else { return false };
    // A trailing `/` is matched by `[^\\]+` itself, so only `\` is optional.
    let share = share.strip_suffix('\\').unwrap_or(share);
    !server.is_empty() && !server.contains('\\') && !share.is_empty() && !share.contains('\\')
}

/// `trimTrailingPathSeparators`: strip trailing `/` and `\`, keeping `/`,
/// drive roots (`C:`, `C:\`) and UNC share roots intact.
pub fn trim_trailing_path_separators(p: &str) -> &str {
    let b = p.as_bytes();
    let drive_root = (b.len() == 2 || (b.len() == 3 && is_sep(b[2] as char)))
        && b[0].is_ascii_alphabetic()
        && b[1] == b':';
    if p == "/" || drive_root || is_unc_share_root(p) {
        return p;
    }
    let mut trimmed = p;
    while trimmed.len() > 1 && trimmed.ends_with(is_sep) {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    trimmed
}

/// `windowsPathToWslPath`: `C:\a\b` becomes `/mnt/c/a/b`.
pub fn windows_path_to_wsl_path(p: &str) -> Option<String> {
    if !is_windows_drive_path(p) {
        return None;
    }
    let remainder = &p[3..];
    if has_line_terminator(remainder) {
        return None;
    }
    let drive = p[..1].to_ascii_lowercase();
    let remainder = to_forward_slashes(remainder);
    Some(if remainder.is_empty() {
        format!("/mnt/{drive}")
    } else {
        format!("/mnt/{drive}/{remainder}")
    })
}

/// `toNativePath`: backslashes for drive and WSL UNC paths, forward slashes
/// for everything else.
pub fn to_native_path(p: &str) -> String {
    if is_windows_drive_path(p) || is_wsl_unc_path(p) {
        p.replace('/', "\\")
    } else {
        to_forward_slashes(p)
    }
}

/// JavaScript `String.prototype.trim` (White_Space plus the BOM).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{FEFF}')
}

/// `toWslUncPath`: a Linux absolute path as `\\wsl.localhost\<distro>\...`.
/// Unchanged when the distro is blank, the path is empty, already a WSL UNC
/// path, or not a Linux absolute path.
pub fn to_wsl_unc_path(p: &str, distro: Option<&str>) -> String {
    let distro = js_trim(distro.unwrap_or(""));
    if distro.is_empty() || p.is_empty() {
        return p.to_owned();
    }
    if is_wsl_unc_path(p) || get_wsl_unc_root(p).is_some() {
        return p.to_owned();
    }
    let fwd = to_forward_slashes(p);
    if !is_linux_absolute_path(&fwd) {
        return p.to_owned();
    }
    let remainder = trim_trailing_path_separators(&fwd).trim_start_matches('/').replace('/', "\\");
    let root = format!("\\\\wsl.localhost\\{distro}");
    if remainder.is_empty() {
        root
    } else {
        format!("{root}\\{remainder}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // POSIX-shaped expectations; the lexical rules are the same on Windows.
    #[cfg(unix)]
    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[cfg(unix)]
    #[test]
    fn expand_home_matches_skill_config_resolver() {
        let home = Path::new("/home/u");
        assert_eq!(expand_home_path("~", home), p("/home/u"));
        assert_eq!(expand_home_path("~/skills", home), p("/home/u/skills"));
        assert_eq!(expand_home_path("~\\skills", home), p("/home/u/skills"));
        assert_eq!(expand_home_path("~/a/../b/./c", home), p("/home/u/b/c"));
        assert_eq!(expand_home_path("~other/x", home), p("~other/x"));
        assert_eq!(expand_home_path("/abs/path", home), p("/abs/path"));
        assert_eq!(expand_home_path("rel", home), p("rel"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_data_dir_matches_serve() {
        let home = Path::new("/home/u");
        let cwd = Path::new("/work/repo");
        assert_eq!(resolve_data_dir("~/.coc", home, cwd), p("/home/u/.coc"));
        assert_eq!(resolve_data_dir("~", home, cwd), p("/home/u"));
        // path.join(home, 'foo') — the TS slices one character, not `~/`.
        assert_eq!(resolve_data_dir("~foo", home, cwd), p("/home/u/foo"));
        assert_eq!(resolve_data_dir("data", home, cwd), p("/work/repo/data"));
        assert_eq!(resolve_data_dir("../d/./x", home, cwd), p("/work/d/x"));
        assert_eq!(resolve_data_dir("/var/coc/", home, cwd), p("/var/coc"));
        assert_eq!(resolve_data_dir("/../..", home, cwd), p("/"));
    }

    #[cfg(unix)]
    #[test]
    fn coc_data_dir_precedence() {
        let home = Path::new("/home/u");
        let cwd = Path::new("/cwd");
        let r = |explicit, env| resolve_coc_data_dir(&DataDirInputs { explicit, env, home, cwd });
        assert_eq!(r(None, None), p("/home/u/.coc"));
        assert_eq!(r(None, Some("/env/dir")), p("/env/dir"));
        assert_eq!(r(Some("/cli"), Some("/env/dir")), p("/cli"));
        // Empty strings fall through, as with `||`.
        assert_eq!(r(Some(""), Some("")), p("/home/u/.coc"));
        assert_eq!(r(None, Some("~/alt")), p("/home/u/alt"));
        assert_eq!(r(Some("rel"), None), p("/cwd/rel"));
    }

    #[test]
    fn data_dir_children() {
        let d = Path::new("dd");
        assert_eq!(config_file_path_for_data_dir(d), d.join("config.yaml"));
        assert_eq!(log_dir_for_data_dir(d), d.join("logs"));
    }

    #[test]
    fn process_data_dir_is_absolute() {
        // Environment-dependent, so only the shape is checked.
        if home_dir().is_some() {
            assert!(coc_data_dir(None).unwrap().is_absolute());
            assert!(coc_data_dir(Some("/explicit")).unwrap().ends_with("explicit"));
        }
    }

    #[test]
    fn slash_and_drive_helpers() {
        assert_eq!(to_forward_slashes("a\\b\\c"), "a/b/c");
        assert!(is_windows_drive_path("C:\\repo"));
        assert!(is_windows_drive_path("d:/repo"));
        assert!(!is_windows_drive_path("C:"));
        assert!(!is_windows_drive_path("1:/x"));
        assert!(is_linux_absolute_path("/home"));
        assert!(!is_linux_absolute_path("home"));
    }

    #[test]
    fn wsl_unc_detection_and_parsing() {
        assert!(is_wsl_unc_path("\\\\wsl$\\Ubuntu"));
        assert!(is_wsl_unc_path("\\\\WSL.localhost\\Ubuntu\\home\\u"));
        assert!(!is_wsl_unc_path("\\\\wsl$\\"));
        assert!(!is_wsl_unc_path("//wsl$/Ubuntu"));
        assert!(!is_wsl_unc_path("\\\\server\\share"));
        assert_eq!(
            parse_wsl_unc_path("\\\\wsl.localhost\\Ubuntu\\home\\u\\repo"),
            Some(WslUncPath { distro: "Ubuntu".into(), linux_path: "/home/u/repo".into() })
        );
        assert_eq!(parse_wsl_unc_path("\\\\wsl$\\Debian").unwrap().linux_path, "/");
        assert_eq!(parse_wsl_unc_path("\\\\wsl$\\Debian\\").unwrap().linux_path, "/");
        assert_eq!(parse_wsl_unc_path("C:\\x"), None);
        assert_eq!(parse_wsl_unc_path("\\\\wsl$\\D\\a\nb"), None);
    }

    #[test]
    fn wsl_unc_root() {
        assert_eq!(get_wsl_unc_root("//wsl$/Ubuntu/home").as_deref(), Some("//wsl$/Ubuntu"));
        assert_eq!(
            get_wsl_unc_root("\\\\WSL.LOCALHOST\\Arch\\x").as_deref(),
            Some("//WSL.LOCALHOST/Arch")
        );
        assert_eq!(get_wsl_unc_root("//wsl$/"), None);
        assert_eq!(get_wsl_unc_root("/home/u"), None);
    }

    #[test]
    fn trims_trailing_separators_but_keeps_roots() {
        assert_eq!(trim_trailing_path_separators("/"), "/");
        assert_eq!(trim_trailing_path_separators("C:"), "C:");
        assert_eq!(trim_trailing_path_separators("C:\\"), "C:\\");
        assert_eq!(trim_trailing_path_separators("C:/"), "C:/");
        assert_eq!(trim_trailing_path_separators("\\\\server\\share\\"), "\\\\server\\share\\");
        assert_eq!(trim_trailing_path_separators("/a/b//"), "/a/b");
        assert_eq!(trim_trailing_path_separators("C:\\a\\"), "C:\\a");
        assert_eq!(trim_trailing_path_separators("//"), "/");
        assert_eq!(trim_trailing_path_separators("a"), "a");
    }

    #[test]
    fn windows_to_wsl() {
        assert_eq!(windows_path_to_wsl_path("C:\\Users\\u").as_deref(), Some("/mnt/c/Users/u"));
        assert_eq!(windows_path_to_wsl_path("D:/").as_deref(), Some("/mnt/d"));
        assert_eq!(windows_path_to_wsl_path("/home"), None);
    }

    #[test]
    fn native_path() {
        assert_eq!(to_native_path("C:/a/b"), "C:\\a\\b");
        assert_eq!(to_native_path("\\\\wsl$\\U\\a/b"), "\\\\wsl$\\U\\a\\b");
        assert_eq!(to_native_path("a\\b"), "a/b");
    }

    #[test]
    fn linux_to_wsl_unc() {
        assert_eq!(
            to_wsl_unc_path("/home/u/repo/", Some("Ubuntu")),
            "\\\\wsl.localhost\\Ubuntu\\home\\u\\repo"
        );
        assert_eq!(to_wsl_unc_path("/", Some(" Ubuntu ")), "\\\\wsl.localhost\\Ubuntu");
        assert_eq!(to_wsl_unc_path("/home", Some("  ")), "/home");
        assert_eq!(to_wsl_unc_path("/home", None), "/home");
        assert_eq!(to_wsl_unc_path("C:\\x", Some("U")), "C:\\x");
        assert_eq!(to_wsl_unc_path("//wsl$/U/x", Some("U")), "//wsl$/U/x");
        assert_eq!(to_wsl_unc_path("rel/x", Some("U")), "rel/x");
    }
}
