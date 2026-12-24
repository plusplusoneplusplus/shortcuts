//! The probes' defaults: what the TypeScript's `default*` helpers did with
//! Node's `fs` and `child_process`.

use std::path::Path;
use std::time::Duration;

use super::find_executable::find_executable_on_path;
use super::npath::NodePath;
use super::{Probe, RuntimeContext, RuntimeHost};
use crate::transcripts::json::Json;

/// Answers every probe from this machine. Node-only answers (the packages
/// CoC bundles, the bundled symbol server) are the caller's to give; here
/// they are absent.
#[derive(Debug, Clone, Copy, Default)]
pub struct NativeHost;

impl RuntimeHost for NativeHost {
    fn exists(&self, candidate: &str) -> Probe<bool> {
        Ok(native_exists(candidate))
    }

    fn read_json(&self, file: &str) -> Probe<Option<Json>> {
        Ok(native_read_file(file).and_then(|text| Json::parse(&text)))
    }

    fn read_file(&self, file: &str) -> Probe<Option<String>> {
        Ok(native_read_file(file))
    }

    fn is_executable(&self, candidate: &str) -> Probe<bool> {
        Ok(native_is_executable(candidate))
    }

    fn realpath(&self, candidate: &str) -> Probe<Option<String>> {
        Ok(native_realpath(candidate))
    }

    fn read_dir(&self, directory: &str) -> Probe<Vec<String>> {
        let entries = std::fs::read_dir(directory).map_err(|_| super::Thrown)?;
        Ok(entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect())
    }

    fn resolve_bundled(&self, _specifier: &str) -> Probe<Option<String>> {
        Ok(None)
    }

    fn resolve_symbols_binary(&self) -> Probe<Option<String>> {
        Ok(None)
    }

    fn resolve_on_path(&self, _command: &str) -> Option<Probe<Option<String>>> {
        None
    }

    fn run_rustup_which(
        &self,
        _root_path: &str,
        _timeout_ms: u64,
    ) -> Option<Probe<Option<String>>> {
        None
    }

    fn is_rustup_proxy(&self, _candidate: &str) -> Option<Probe<bool>> {
        None
    }
}

/// `fs.existsSync`.
pub(crate) fn native_exists(candidate: &str) -> bool {
    !candidate.is_empty() && Path::new(candidate).exists()
}

/// `fs.readFileSync(file, 'utf8')`, undefined when it throws.
pub(crate) fn native_read_file(file: &str) -> Option<String> {
    if file.is_empty() {
        return None;
    }
    std::fs::read(file).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `fs.accessSync(candidate, X_OK)` (F_OK on Windows) and `isFile()`.
pub fn native_is_executable(candidate: &str) -> bool {
    if candidate.is_empty() {
        return false;
    }
    let is_file = std::fs::metadata(candidate).map(|meta| meta.is_file()).unwrap_or(false);
    if !is_file {
        return false;
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        let Ok(c_path) = CString::new(candidate) else {
            return false;
        };
        // SAFETY: `c_path` is a valid NUL-terminated string for the call.
        unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// `fs.realpathSync.native`, without Windows' verbatim `\\?\` prefix.
pub(crate) fn native_realpath(candidate: &str) -> Option<String> {
    if candidate.is_empty() {
        return None;
    }
    let resolved = std::fs::canonicalize(candidate).ok()?;
    Some(strip_verbatim(&resolved.to_string_lossy()))
}

pub(crate) fn strip_verbatim(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = path.strip_prefix("\\\\?\\") {
        rest.to_owned()
    } else {
        path.to_owned()
    }
}

/// `rustup` on the effective PATH, with this host's rules.
fn find_rustup(ctx: &RuntimeContext) -> Option<String> {
    find_executable_on_path(
        "rustup",
        ctx.env.path.as_deref(),
        ctx.env.pathext.as_deref(),
        ctx.host_win32(),
        &ctx.cwd,
        &mut |candidate| Ok(native_is_executable(candidate)),
    )
    .ok()
    .flatten()
}

/// `rustup which rust-analyzer` from the project root, bounded by
/// `timeout_ms`: its first output line when that is an absolute path.
pub(crate) fn run_rustup_which(
    ctx: &RuntimeContext,
    root_path: &str,
    timeout_ms: u64,
) -> Option<String> {
    let rustup = find_rustup(ctx)?;
    let args = ["which".to_owned(), "rust-analyzer".to_owned()];
    let stdout = crate::child_process::probe_stdout(
        &rustup,
        &args,
        root_path,
        ctx.spawn_env.as_deref(),
        Duration::from_millis(timeout_ms),
    )?;
    let trimmed = crate::transcripts::js_trim(&stdout);
    let first = match trimmed.find('\n') {
        Some(at) if at > 0 && trimmed.as_bytes()[at - 1] == b'\r' => &trimmed[..at - 1],
        Some(at) => &trimmed[..at],
        None => trimmed,
    };
    let path_api = ctx.host_path();
    (!first.is_empty() && path_api.is_absolute(first)).then(|| first.to_owned())
}

/// True when `candidate` is rustup itself: its real name is `rustup`, or it
/// is the same file as the `rustup` on PATH (a hard-linked proxy).
pub(crate) fn is_rustup_proxy(ctx: &RuntimeContext, candidate: &str) -> bool {
    let Ok(resolved) = std::fs::canonicalize(candidate) else {
        return false;
    };
    let resolved = strip_verbatim(&resolved.to_string_lossy());
    let name = NodePath::new(ctx.host_win32(), &ctx.cwd).basename(&resolved).to_ascii_lowercase();
    if name == "rustup" || name == "rustup.exe" {
        return true;
    }
    let Some(rustup) = find_rustup(ctx) else {
        return false;
    };
    same_file::is_same_file(candidate, rustup).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verbatim_prefixes_are_dropped() {
        assert_eq!(strip_verbatim("\\\\?\\C:\\x"), "C:\\x");
        assert_eq!(strip_verbatim("\\\\?\\UNC\\server\\share"), "\\\\server\\share");
        assert_eq!(strip_verbatim("/usr/bin"), "/usr/bin");
    }

    #[cfg(unix)]
    #[test]
    fn executables_need_the_execute_bit_and_a_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let tool = dir.path().join("tool");
        std::fs::write(&tool, "#!/bin/sh\n").unwrap();
        let tool = tool.to_string_lossy().into_owned();
        assert!(!native_is_executable(&tool));
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(native_is_executable(&tool));
        assert!(!native_is_executable(&dir.path().to_string_lossy()));
        assert!(native_exists(&tool));
        assert_eq!(native_read_file(&tool).as_deref(), Some("#!/bin/sh\n"));
        assert!(native_realpath(&tool).is_some());
        assert_eq!(native_realpath(&format!("{tool}-missing")), None);
    }

    #[cfg(unix)]
    #[test]
    fn rustup_which_reads_the_first_absolute_line_within_the_deadline() {
        // `rustup` is a link to `sh`, so `rustup which rust-analyzer` reads
        // the script `which` in the project root: nothing written here is
        // executed, so a concurrent fork cannot make it busy.
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let rustup = bin.join("rustup");
        std::os::unix::fs::symlink("/bin/sh", &rustup).unwrap();
        let ctx: RuntimeContext = serde_json::from_value(serde_json::json!({
            "cwd": "/",
            "hostPlatform": "linux",
            "platform": "linux",
            "env": { "path": bin.to_string_lossy() },
            "nodePath": "node",
            "homeDir": "/home/someone",
        }))
        .unwrap();
        let root = dir.path().to_string_lossy().into_owned();
        let script = dir.path().join("which");
        std::fs::write(&script, "printf '  /opt/ra/rust-analyzer\\r\\nsecond\\n'\n").unwrap();
        assert_eq!(run_rustup_which(&ctx, &root, 10_000).as_deref(), Some("/opt/ra/rust-analyzer"));
        assert!(is_rustup_proxy(&ctx, &rustup.to_string_lossy()));
        assert!(!is_rustup_proxy(&ctx, &script.to_string_lossy()));

        std::fs::write(&script, "echo relative/path\n").unwrap();
        assert_eq!(run_rustup_which(&ctx, &root, 10_000), None);

        std::fs::write(&script, "exit 3\n").unwrap();
        assert_eq!(run_rustup_which(&ctx, &root, 10_000), None);

        std::fs::write(&script, "sleep 5\necho /late\n").unwrap();
        assert_eq!(run_rustup_which(&ctx, &root, 200), None);
    }
}
