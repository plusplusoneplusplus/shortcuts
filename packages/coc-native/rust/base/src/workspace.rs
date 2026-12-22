//! Workspace execution contexts: routing a path to the Windows host or to WSL.
//! Path routing and directory containment behind coc-native's generated API.
//!
//! A [`Host`] says whether the host
//! is Windows and which default distro is known, so every function is pure and
//! testable on any OS. [`Host::current`] gives the real host with the distro
//! cache from [`default_wsl_distro_async`].

use std::path::PathBuf;
use std::sync::Mutex;

use crate::paths::{
    is_linux_absolute_path, is_windows_drive_path, is_wsl_unc_path, parse_wsl_unc_path,
    to_forward_slashes, trim_trailing_path_separators, windows_path_to_wsl_path,
};

/// Where a workspace operation runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecutionContext {
    /// The host itself; `working_directory` is `None` when none was given.
    Windows { working_directory: Option<String> },
    /// A WSL distro, with the working directory as a Linux path.
    Wsl {
        linux_working_directory: String,
        distro: Option<String>,
        original_working_directory: String,
    },
}

/// A failed translation; the message matches the TypeScript `Error`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct WorkspaceError(pub String);

/// Host platform and cached default-distro facts.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Host {
    pub win32: bool,
    /// The default WSL distro when already resolved.
    pub default_distro: Option<String>,
}

impl Host {
    /// This machine, with the cached default distro (a cache read, no spawn).
    pub fn current() -> Host {
        Host { win32: cfg!(windows), default_distro: default_wsl_distro(cfg!(windows)) }
    }

    /// `resolveWorkspaceExecutionContext`.
    pub fn resolve_context(&self, working_directory: Option<&str>) -> ExecutionContext {
        let Some(dir) = working_directory.filter(|d| !d.is_empty()) else {
            return ExecutionContext::Windows { working_directory: None };
        };
        if let Some(unc) = parse_wsl_unc_path(dir) {
            return ExecutionContext::Wsl {
                distro: Some(unc.distro),
                linux_working_directory: normalize_linux_path(&unc.linux_path),
                original_working_directory: dir.to_owned(),
            };
        }
        if self.win32 && is_linux_absolute_path(dir) {
            return ExecutionContext::Wsl {
                distro: self.default_distro.clone(),
                linux_working_directory: normalize_linux_path(dir),
                original_working_directory: dir.to_owned(),
            };
        }
        ExecutionContext::Windows { working_directory: Some(dir.to_owned()) }
    }

    /// `translatePathForHostFilesystem`.
    pub fn translate_for_host_filesystem(
        &self,
        target: &str,
        context: Option<&ExecutionContext>,
    ) -> Result<String, WorkspaceError> {
        if !self.win32 {
            return Ok(target.to_owned());
        }
        let resolved;
        let effective = match context {
            Some(c) => c,
            None => {
                resolved = self.resolve_context(Some(target));
                &resolved
            }
        };
        let ExecutionContext::Wsl { distro, .. } = effective else {
            return Ok(target.to_owned());
        };
        if let Some(unc) = parse_wsl_unc_path(target) {
            return Ok(linux_path_to_wsl_unc_path(&unc.linux_path, &unc.distro));
        }
        if is_linux_absolute_path(target) {
            let distro = distro.clone().or_else(|| self.default_distro.clone());
            let Some(distro) = distro else {
                return Err(WorkspaceError(format!(
                    "Cannot translate Linux path to Windows filesystem path without a WSL distro: {target}"
                )));
            };
            return Ok(linux_path_to_wsl_unc_path(target, &distro));
        }
        Ok(target.to_owned())
    }

    /// `resolvePathInExecutionContext`.
    pub fn resolve_path_in_context(&self, base: &str, segments: &[&str]) -> String {
        if let ExecutionContext::Wsl { linux_working_directory, .. } =
            self.resolve_context(Some(base))
        {
            let mut current = linux_working_directory;
            for segment in segments {
                let forward = to_forward_slashes(segment);
                let normalized = forward.trim_start_matches('/');
                current = if current == "/" {
                    format!("/{normalized}")
                } else {
                    format!("{current}/{normalized}")
                };
            }
            return normalize_linux_path(&current);
        }
        self.host_resolve(base, segments)
    }

    /// `resolvePathForHostFilesystem`.
    pub fn resolve_path_for_host_filesystem(
        &self,
        base: &str,
        segments: &[&str],
    ) -> Result<String, WorkspaceError> {
        let base_context = self.resolve_context(Some(base));
        let source = if segments.is_empty() {
            base.to_owned()
        } else {
            self.resolve_path_in_context(base, segments)
        };
        let wsl = matches!(base_context, ExecutionContext::Wsl { .. });
        self.translate_for_host_filesystem(&source, wsl.then_some(&base_context))
    }

    /// `normalizeExecutionPath`.
    pub fn normalize_execution_path(&self, path_like: &str) -> String {
        match self.resolve_context(Some(path_like)) {
            ExecutionContext::Wsl { linux_working_directory, distro, .. } => {
                normalize_wsl_execution_path(&linux_working_directory, distro.as_deref())
            }
            ExecutionContext::Windows { .. } => self.normalize_host_execution_path(path_like),
        }
    }

    /// `isWslPath`.
    pub fn is_wsl_path(&self, path_like: &str) -> bool {
        is_wsl_unc_path(path_like) || (self.win32 && is_linux_absolute_path(path_like))
    }

    /// `isWithinDirectory`: `target` equals or sits below `base` after both
    /// resolve to absolute paths. Paths in different WSL distros, or one in WSL
    /// and one not, are never within each other.
    pub fn is_within_directory(&self, target: &str, base: &str) -> bool {
        let base_context = self.resolve_context(Some(base));
        let target_context = self.resolve_context(Some(target));

        let (base_distro, target_distro) = match (&base_context, &target_context) {
            (ExecutionContext::Wsl { distro: b, .. }, ExecutionContext::Wsl { distro: t, .. }) => {
                (b, t)
            }
            (ExecutionContext::Windows { .. }, ExecutionContext::Windows { .. }) => {
                let (mut rb, mut rt) =
                    (self.host_resolve(base, &[]), self.host_resolve(target, &[]));
                if self.win32 {
                    rb = rb.to_lowercase();
                    rt = rt.to_lowercase();
                }
                let sep = if self.win32 { "\\" } else { "/" };
                return is_within_normalized(&rt, &rb, sep);
            }
            _ => return false,
        };
        let lower = |d: &Option<String>| d.clone().unwrap_or_default().to_lowercase();
        if lower(base_distro) != lower(target_distro) {
            return false;
        }
        let (Ok(nb), Ok(nt)) = (
            translate_for_execution(base, &base_context),
            translate_for_execution(target, &base_context),
        ) else {
            return false;
        };
        let nb = trim_trailing_path_separators(&nb);
        let nt = trim_trailing_path_separators(&nt);
        is_within_normalized(nt, nb, if nb == "/" { "" } else { "/" })
    }

    fn normalize_host_execution_path(&self, path_like: &str) -> String {
        let mut normalized = to_forward_slashes(&self.host_resolve(path_like, &[]));
        if self.win32 {
            normalized = normalized.to_lowercase();
        }
        trim_trailing_path_separators(&normalized).to_owned()
    }

    /// Node's `path.resolve(base, ...segments)` for this host's flavour.
    fn host_resolve(&self, base: &str, segments: &[&str]) -> String {
        if self.win32 {
            win32_resolve(base, segments)
        } else {
            posix_resolve(base, segments)
        }
    }
}

fn is_within_normalized(target: &str, base: &str, separator: &str) -> bool {
    target == base || target.starts_with(&format!("{base}{separator}"))
}

fn normalize_linux_path(input: &str) -> String {
    let forward = to_forward_slashes(input);
    let normalized = trim_trailing_path_separators(&forward);
    if normalized.is_empty() {
        "/".to_owned()
    } else {
        normalized.to_owned()
    }
}

fn linux_path_to_wsl_unc_path(linux_path: &str, distro: &str) -> String {
    let normalized = normalize_linux_path(linux_path);
    let suffix = if normalized == "/" { String::new() } else { normalized.replace('/', "\\") };
    win32_normalize(&format!("\\\\wsl$\\{distro}{suffix}"))
}

/// `translatePathForExecution`: the path as the WSL side sees it.
pub fn translate_for_execution(
    target: &str,
    context: &ExecutionContext,
) -> Result<String, WorkspaceError> {
    let ExecutionContext::Wsl { distro, .. } = context else {
        return Ok(target.to_owned());
    };
    if let Some(unc) = parse_wsl_unc_path(target) {
        if let Some(expected) = distro.as_deref().filter(|d| !d.is_empty()) {
            if unc.distro.to_lowercase() != expected.to_lowercase() {
                return Err(WorkspaceError(format!(
                    "WSL path belongs to distro \"{}\", expected \"{}\"",
                    unc.distro, expected
                )));
            }
        }
        return Ok(normalize_linux_path(&unc.linux_path));
    }
    if is_linux_absolute_path(target) {
        return Ok(normalize_linux_path(target));
    }
    if is_windows_drive_path(target) {
        if let Some(translated) = windows_path_to_wsl_path(target) {
            return Ok(normalize_linux_path(&translated));
        }
    }
    Err(WorkspaceError(format!(
        "Path is not accessible from the active WSL execution context: {target}"
    )))
}

/// `buildWslCommandArgs`: the `wsl.exe` argument list for running `argv`.
/// `--exec` starts it directly; `--` would pass it through the user's shell,
/// which expands `$`, globs, braces and quotes in the arguments.
pub fn build_wsl_command_args(
    linux_working_directory: &str,
    distro: Option<&str>,
    argv: &[&str],
) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(distro) = distro.filter(|d| !d.is_empty()) {
        args.push("-d".to_owned());
        args.push(distro.to_owned());
    }
    args.push("--cd".to_owned());
    args.push(linux_working_directory.to_owned());
    args.push("--exec".to_owned());
    args.extend(argv.iter().map(|a| (*a).to_owned()));
    args
}

/// `env` for `wsl.exe` so its variables reach the Linux program: `WSLENV` names
/// them, which keeps their values (credentials) off every command line.
pub fn wsl_env(env: &[(String, String)], inherited_wslenv: Option<&str>) -> Vec<(String, String)> {
    if env.is_empty() {
        return Vec::new();
    }
    let names = env.iter().map(|(name, _)| name.as_str());
    let list: Vec<&str> = names.chain(inherited_wslenv.filter(|list| !list.is_empty())).collect();
    let mut out = env.to_vec();
    out.push(("WSLENV".to_owned(), list.join(":")));
    out
}

/// `normalizeWslExecutionPath`: `wsl://<distro>/<linux path>`.
pub fn normalize_wsl_execution_path(linux_path: &str, distro: Option<&str>) -> String {
    let distro = distro.unwrap_or("default").to_lowercase();
    format!("wsl://{distro}{}", normalize_linux_path(linux_path))
}

/// `getWslExecutablePath`: `<SystemRoot>\System32\wsl.exe`.
pub fn wsl_executable_path(system_root: Option<&str>) -> Result<String, WorkspaceError> {
    match system_root.filter(|s| !s.is_empty()) {
        Some(root) => Ok(win32_normalize(&format!("{root}\\System32\\wsl.exe"))),
        None => Err(WorkspaceError(
            "SystemRoot environment variable is not set. Cannot locate wsl.exe.".to_owned(),
        )),
    }
}

/// The default distro from `wsl.exe -l -v` output: the row starred with `*`.
/// Accepts the BOM and NUL padding Windows adds to UTF-16 output.
pub fn parse_default_wsl_distro(output: &str) -> Option<String> {
    let cleaned: String = output.trim_start_matches('\u{FEFF}').replace('\0', "");
    for raw in cleaned.split('\n') {
        let line = raw.trim_end();
        let Some(rest) = line.trim_start().strip_prefix('*') else { continue };
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        // `NAME  STATE  VERSION`: peel version, then state, from the right.
        let rest = rest.trim_start();
        let without_version = rest.trim_end_matches(|c: char| c.is_ascii_digit());
        if without_version.len() == rest.len() || !without_version.ends_with(char::is_whitespace) {
            continue;
        }
        let without_ws = without_version.trim_end();
        let without_state = without_ws.trim_end_matches(|c: char| !c.is_whitespace());
        if without_state.len() == without_ws.len() {
            continue;
        }
        let name_part = without_state;
        let spaces = name_part.len() - name_part.trim_end().len();
        if spaces < 2 {
            continue;
        }
        let name = name_part.trim();
        if !name.is_empty() {
            return Some(name.to_owned());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Default distro cache and `wsl.exe` lookup
// ---------------------------------------------------------------------------

/// `Unknown` until a definitive answer: a transient failure must not be cached.
#[derive(Clone)]
enum DistroCache {
    Unknown,
    Absent,
    Found(String),
}

/// Why `wsl.exe -l -v` gave no output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListError {
    /// `wsl.exe` itself is missing, which will not change.
    NotFound,
    /// Any other failure (WSL still booting, service busy): worth retrying.
    Other,
}

/// The default-distro cache plus the lookup that fills it.
///
/// Concurrent callers on a cold cache share one `wsl.exe` spawn: the first
/// holds `lookup`, the rest wait on it and then read the answer it cached. Only
/// a definitive answer is cached, because caching a transient failure would
/// disable host-path translation for the rest of the process.
pub struct DistroResolver {
    state: Mutex<DistroCache>,
    lookup: tokio::sync::Mutex<()>,
}

impl DistroResolver {
    pub const fn new() -> Self {
        Self { state: Mutex::new(DistroCache::Unknown), lookup: tokio::sync::Mutex::const_new(()) }
    }

    fn cached(&self) -> DistroCache {
        self.state.lock().unwrap().clone()
    }

    fn set(&self, value: DistroCache) {
        *self.state.lock().unwrap() = value;
    }

    /// The default distro if already resolved; never spawns.
    pub fn get(&self, win32: bool) -> Option<String> {
        if !win32 {
            return None;
        }
        match self.cached() {
            DistroCache::Found(name) => Some(name),
            _ => None,
        }
    }

    pub fn clear(&self) {
        self.set(DistroCache::Unknown);
    }

    /// Resolve the default distro. Not win32, no `SystemRoot`, a missing
    /// `wsl.exe` or no installed distro is a definitive absence; any other
    /// failure of `list` leaves the cache unset.
    pub async fn resolve<F, Fut>(
        &self,
        win32: bool,
        system_root: Option<&str>,
        list: F,
    ) -> Option<String>
    where
        F: FnOnce(String) -> Fut,
        Fut: std::future::Future<Output = Result<String, ListError>>,
    {
        if !win32 {
            self.set(DistroCache::Absent);
            return None;
        }
        match self.cached() {
            DistroCache::Found(name) => return Some(name),
            DistroCache::Absent => return None,
            DistroCache::Unknown => {}
        }
        let _lookup = self.lookup.lock().await;
        match self.cached() {
            DistroCache::Found(name) => return Some(name),
            DistroCache::Absent => return None,
            DistroCache::Unknown => {}
        }
        let Ok(executable) = wsl_executable_path(system_root) else {
            self.set(DistroCache::Absent);
            return None;
        };
        match list(executable).await {
            Ok(output) => {
                let found = parse_default_wsl_distro(&output);
                self.set(found.clone().map_or(DistroCache::Absent, DistroCache::Found));
                found
            }
            Err(ListError::NotFound) => {
                self.set(DistroCache::Absent);
                None
            }
            Err(ListError::Other) => None,
        }
    }
}

impl Default for DistroResolver {
    fn default() -> Self {
        Self::new()
    }
}

static DISTROS: DistroResolver = DistroResolver::new();

async fn run_wsl_list(executable: String) -> Result<String, ListError> {
    match tokio::process::Command::new(&executable).args(["-l", "-v"]).output().await {
        Ok(out) if out.status.success() => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
        Ok(_) => Err(ListError::Other),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(ListError::NotFound),
        Err(_) => Err(ListError::Other),
    }
}

/// `getDefaultWslDistro`: the default distro if already resolved; never spawns.
pub fn default_wsl_distro(win32: bool) -> Option<String> {
    DISTROS.get(win32)
}

/// `clearWorkspaceExecutionCaches`.
pub fn clear_workspace_execution_caches() {
    DISTROS.clear();
}

/// `getDefaultWslDistroAsync`: runs `wsl.exe -l -v` at most once per
/// definitive answer.
pub async fn default_wsl_distro_async(win32: bool) -> Option<String> {
    let system_root = std::env::var("SystemRoot").ok();
    DISTROS.resolve(win32, system_root.as_deref(), run_wsl_list).await
}

/// Resolve the default distro when `path_like` is a bare Linux path on win32,
/// the only case where the answer depends on it. A UNC path names its own
/// distro and other hosts have none, so those never spawn `wsl.exe`.
async fn warm_distro_for(win32: bool, path_like: &str) {
    if win32 && is_linux_absolute_path(path_like) && !is_wsl_unc_path(path_like) {
        default_wsl_distro_async(win32).await;
    }
}

/// `resolveWorkspaceExecutionContextAsync`.
pub async fn resolve_context_async(
    win32: bool,
    working_directory: Option<&str>,
) -> ExecutionContext {
    let host = Host { win32, default_distro: default_wsl_distro(win32) };
    match host.resolve_context(working_directory) {
        ExecutionContext::Wsl {
            distro: None,
            linux_working_directory,
            original_working_directory,
        } => ExecutionContext::Wsl {
            distro: default_wsl_distro_async(win32).await,
            linux_working_directory,
            original_working_directory,
        },
        other => other,
    }
}

/// `translatePathForHostFilesystemAsync`.
pub async fn translate_for_host_filesystem_async(
    win32: bool,
    target: &str,
    context: Option<ExecutionContext>,
) -> Result<String, WorkspaceError> {
    warm_distro_for(win32, target).await;
    let context = match context {
        Some(context) => context,
        None => resolve_context_async(win32, Some(target)).await,
    };
    Host { win32, default_distro: default_wsl_distro(win32) }
        .translate_for_host_filesystem(target, Some(&context))
}

/// `resolvePathForHostFilesystemAsync`.
pub async fn resolve_path_for_host_filesystem_async(
    win32: bool,
    base: &str,
    segments: &[&str],
) -> Result<String, WorkspaceError> {
    warm_distro_for(win32, base).await;
    Host { win32, default_distro: default_wsl_distro(win32) }
        .resolve_path_for_host_filesystem(base, segments)
}

/// `normalizeExecutionPathAsync`.
pub async fn normalize_execution_path_async(win32: bool, path_like: &str) -> String {
    warm_distro_for(win32, path_like).await;
    Host { win32, default_distro: default_wsl_distro(win32) }.normalize_execution_path(path_like)
}

// ---------------------------------------------------------------------------
// Node `path.resolve` / `path.win32.normalize`
// ---------------------------------------------------------------------------

/// Node's `path.resolve(path)` for the given flavour, against this process's
/// working directory when `path` is relative.
pub fn node_path_resolve(win32: bool, path: &str) -> String {
    if win32 {
        win32_resolve(path, &[])
    } else {
        posix_resolve(path, &[])
    }
}

/// Node's `path.resolve(from, path)` for the given flavour, against this
/// process's working directory when the result is still relative. An empty
/// `from` is skipped, as Node does.
pub fn node_path_resolve_from(win32: bool, from: &str, path: &str) -> String {
    if win32 {
        win32_resolve(from, &[path])
    } else {
        posix_resolve(from, &[path])
    }
}

fn posix_resolve(base: &str, segments: &[&str]) -> String {
    let mut resolved = String::new();
    for part in std::iter::once(base).chain(segments.iter().copied()).rev() {
        if part.is_empty() {
            continue;
        }
        resolved = if resolved.is_empty() { part.to_owned() } else { format!("{part}/{resolved}") };
        if part.starts_with('/') {
            break;
        }
    }
    if !resolved.starts_with('/') {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
        resolved = format!("{}/{resolved}", cwd.display());
    }
    posix_normalize_absolute(&resolved)
}

/// `path.posix.normalize` of an absolute path, on any host: `.` and empty
/// segments dropped, `..` pops (never above `/`), no trailing `/`.
fn posix_normalize_absolute(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            name => parts.push(name),
        }
    }
    format!("/{}", parts.join("/"))
}

/// Split a Windows path into its root (`C:\`, `\\server\share\`, `\`, `C:`) and
/// the rest.
pub fn win32_split_root(p: &str) -> (String, &str) {
    let b = p.as_bytes();
    let is_sep = |c: u8| c == b'\\' || c == b'/';
    if b.len() >= 2 && is_sep(b[0]) && is_sep(b[1]) {
        let rest = &p[2..];
        let mut parts = rest.splitn(3, ['\\', '/']);
        if let (Some(server), Some(share)) = (parts.next(), parts.next()) {
            if !server.is_empty() && !share.is_empty() {
                let consumed = 2 + server.len() + 1 + share.len();
                let tail = p[consumed..].trim_start_matches(['\\', '/']);
                return (format!("\\\\{server}\\{share}\\"), tail);
            }
        }
    }
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        if b.len() >= 3 && is_sep(b[2]) {
            return (format!("{}:\\", &p[..1]), p[3..].trim_start_matches(['\\', '/']));
        }
        return (format!("{}:", &p[..1]), &p[2..]);
    }
    if !b.is_empty() && is_sep(b[0]) {
        return ("\\".to_owned(), p.trim_start_matches(['\\', '/']));
    }
    (String::new(), p)
}

/// Node's `path.join(...parts)` for the given flavour: the non-empty parts
/// joined with the separator, then normalized (`.` dropped, `..` folded, `/`
/// turned into `\` on win32). No parts, or only empty ones, give `.`.
pub fn node_path_join(win32: bool, parts: &[&str]) -> String {
    let parts: Vec<&str> = parts.iter().copied().filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        return ".".to_owned();
    }
    if !win32 {
        return posix_normalize(&parts.join("/"));
    }
    let mut joined = parts.join("\\");
    // A first part that is not itself a UNC root must not become one by its
    // leading separators: Node folds them to one.
    let is_sep = |c: u8| c == b'\\' || c == b'/';
    let first = parts[0].as_bytes();
    let unc_first = first.len() > 2 && is_sep(first[0]) && is_sep(first[1]) && !is_sep(first[2]);
    if !unc_first {
        let leading = joined.bytes().take_while(|&c| is_sep(c)).count();
        if leading >= 2 {
            joined = format!("\\{}", &joined[leading..]);
        }
    }
    win32_normalize(&joined)
}

/// `path.posix.normalize`.
fn posix_normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if matches!(out.last(), Some(last) if *last != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            name => out.push(name),
        }
    }
    let mut body = out.join("/");
    if body.is_empty() && !absolute {
        body.push('.');
    }
    if trailing && !body.is_empty() {
        body.push('/');
    }
    if absolute {
        format!("/{body}")
    } else {
        body
    }
}

/// Node's `path.win32.normalize`.
pub fn win32_normalize(p: &str) -> String {
    let (root, tail) = win32_split_root(p);
    let absolute = root.ends_with('\\');
    let trailing_sep = tail.ends_with(['\\', '/']);
    let mut out: Vec<&str> = Vec::new();
    for seg in tail.split(['\\', '/']) {
        match seg {
            "" | "." => {}
            ".." => {
                if matches!(out.last(), Some(last) if *last != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            s => out.push(s),
        }
    }
    let mut body = out.join("\\");
    // Node: an empty relative tail is `.` (so `C:` is `C:.`), and a trailing
    // separator survives on any non-empty tail (so `a\..\` is `.\`).
    if body.is_empty() && !absolute {
        body.push('.');
    }
    if trailing_sep && !body.is_empty() {
        body.push('\\');
    }
    format!("{root}{body}")
}

fn win32_resolve(base: &str, segments: &[&str]) -> String {
    let cwd = std::env::current_dir().map(|c| c.display().to_string()).unwrap_or_default();
    win32_resolve_in(&cwd, base, segments)
}

/// Node's `path.win32.resolve(base, ...segments)` with `cwd` as the working
/// directory. Parts are read right to left: the first absolute one fixes the
/// tail, and only a device (`C:`, `\\server\share`) is taken from parts
/// further left, so `resolve('\a', '\b')` is `<cwd drive>\b`, not `\a\b`.
pub fn win32_resolve_in(cwd: &str, base: &str, segments: &[&str]) -> String {
    let parts: Vec<&str> = std::iter::once(base).chain(segments.iter().copied()).collect();
    let mut device = String::new();
    let mut tail = String::new();
    let mut absolute = false;
    let mut index = parts.len();
    let mut used_cwd = false;
    loop {
        let fallback: String;
        let part: &str = if index > 0 {
            index -= 1;
            parts[index]
        } else if !used_cwd {
            used_cwd = true;
            // Node falls back to the working directory, or to the root of a
            // drive named on the right that the working directory is not on.
            let on_device =
                cwd.get(..device.len()).is_some_and(|d| d.eq_ignore_ascii_case(&device));
            fallback =
                if device.is_empty() || on_device { cwd.to_owned() } else { format!("{device}\\") };
            &fallback
        } else {
            break;
        };
        if part.is_empty() {
            continue;
        }
        let (root, rest) = win32_split_root(part);
        let part_device = root.trim_end_matches('\\');
        if !part_device.is_empty() {
            if device.is_empty() {
                device = part_device.to_owned();
            } else if !part_device.eq_ignore_ascii_case(&device) {
                continue;
            }
        }
        if !absolute {
            tail = if tail.is_empty() { rest.to_owned() } else { format!("{rest}\\{tail}") };
            absolute = root.ends_with('\\');
        }
        if absolute && !device.is_empty() {
            break;
        }
    }
    let joined = if absolute { format!("{device}\\{tail}") } else { format!("{device}{tail}") };
    let normalized = win32_normalize(&joined);
    let (root, rest) = win32_split_root(&normalized);
    if !absolute && rest.trim_end_matches('\\') == "." {
        // Node answers an empty relative tail as the bare device (`C:`, not
        // `C:.`), or `.` without one.
        return if device.is_empty() { ".".to_owned() } else { device };
    }
    if rest.is_empty() {
        return normalized;
    }
    format!("{root}{}", rest.trim_end_matches('\\'))
}

#[cfg(test)]
mod wsl_env_tests {
    use super::wsl_env;

    fn pair(name: &str, value: &str) -> (String, String) {
        (name.to_owned(), value.to_owned())
    }

    #[test]
    fn names_every_variable_and_keeps_the_list_wsl_already_had() {
        let env = [pair("GIT_TERMINAL_PROMPT", "0"), pair("TOKEN", "a:b $c")];
        let wslenv = |inherited| wsl_env(&env, inherited).pop().unwrap();
        assert_eq!(wsl_env(&env, None)[..2], env);
        assert_eq!(wslenv(None), pair("WSLENV", "GIT_TERMINAL_PROMPT:TOKEN"));
        assert_eq!(wslenv(Some("")), pair("WSLENV", "GIT_TERMINAL_PROMPT:TOKEN"));
        assert_eq!(wslenv(Some("HOME/p")), pair("WSLENV", "GIT_TERMINAL_PROMPT:TOKEN:HOME/p"));
    }

    #[test]
    fn leaves_the_environment_alone_without_variables() {
        assert!(wsl_env(&[], Some("HOME/p")).is_empty());
    }
}

#[cfg(test)]
mod win32_resolve_tests {
    use super::win32_resolve_in;

    const CWD: &str = r"D:\work";

    #[test]
    fn a_rooted_part_drops_the_parts_to_its_left_and_takes_the_cwd_drive() {
        assert_eq!(win32_resolve_in(CWD, r"\group", &[r"\writable"]), r"D:\writable");
        assert_eq!(win32_resolve_in(CWD, "/group", &["/writable"]), r"D:\writable");
        assert_eq!(win32_resolve_in(CWD, r"\extra\dir", &[]), r"D:\extra\dir");
    }

    #[test]
    fn relative_parts_join_onto_the_nearest_absolute_one() {
        assert_eq!(win32_resolve_in(CWD, r"\group", &["writable"]), r"D:\group\writable");
        assert_eq!(win32_resolve_in(CWD, r"C:\a", &[r"b\..\c"]), r"C:\a\c");
        assert_eq!(win32_resolve_in(CWD, "x", &[]), r"D:\work\x");
        assert_eq!(win32_resolve_in(CWD, "", &[]), r"D:\work");
    }

    #[test]
    fn devices_and_unc_roots_resolve_as_given() {
        assert_eq!(win32_resolve_in(CWD, r"C:\a", &[r"E:\b"]), r"E:\b");
        assert_eq!(win32_resolve_in(CWD, r"C:\a", &[r"\b"]), r"C:\b");
        assert_eq!(win32_resolve_in(CWD, r"\\srv\share\x", &[r"..\y"]), r"\\srv\share\y");
        assert_eq!(win32_resolve_in(CWD, r"C:\a\", &[]), r"C:\a");
        assert_eq!(win32_resolve_in(CWD, r"C:\", &[]), r"C:\");
    }

    #[test]
    fn a_drive_relative_part_uses_the_cwd_only_on_the_same_drive() {
        assert_eq!(win32_resolve_in(CWD, "d:x", &[]), r"d:\work\x");
        assert_eq!(win32_resolve_in(CWD, "C:x", &[]), r"C:\x");
    }
}
