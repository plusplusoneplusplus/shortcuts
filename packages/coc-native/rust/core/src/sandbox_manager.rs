//! The sandbox manager's decisions and filesystem work, moved from the
//! TypeScript `SandboxManager` (formerly `packages/coc-sandboxes`).
//!
//! What stays in TypeScript is the async orchestration around the host's
//! ports (record store, activity source, Git and setup runners, credential
//! source, hooks), the per-clone and per-sandbox locks, the preparation
//! semaphore's waiters and background tasks. Everything that decides
//! something, or reads and writes the sandbox location's own files, is here:
//! where the location and shared clones are, quotas and their messages, disk
//! reservations, status summaries, idle and parked expiry, which clones and
//! spare checkouts to drop, spare state files, setup outcomes, which ignored
//! files to copy, the clone sign-in header, and which worktrees belong to a
//! sandbox.
//!
//! JavaScript semantics are kept where they show: UTF-16 slicing of setup
//! output, `String.prototype.trim`, `Number()` on `git ls-tree` sizes,
//! `toFixed` (ties away from zero), `localeCompare` (CLDR root) and default
//! `sort()` (UTF-16 code units) orders, and `Date.parse` of ISO timestamps
//! (`NaN` when unparsable).

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use coc_api_core::sandbox_capacity::{self, Admission};
use coc_base::paths::{get_wsl_unc_root, normalize_lexical, to_forward_slashes};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::forge_skills::node_fs::node_error;
use crate::repo_files::locale_compare;
use crate::sandbox_cache::{clone_slug, list_clones, repo_key};
use crate::sandbox_lifecycle::{parse_worktrees, Worktree};
use crate::sandbox_names::matches_copy_pattern;
use crate::sandbox_repo_url::{parse, ParsedRepoUrl};

/// Folder (under a sandbox location) holding the spare checkouts' state files.
pub const WARM_DIR: &str = "warm";
/// Folder under the sandbox location where removed sandboxes wait to be deleted.
pub const TRASH_DIR: &str = ".trash";
/// File in a shared clone that names its repo (`host/owner/repo`), for status.
pub const CLONE_KEY_FILE: &str = "coc-sandbox-repo";
/// Characters of setup output kept on a repo.
pub const SETUP_OUTPUT_CHARS: usize = 4000;
/// Ignored entries copied into one checkout at most.
pub const MAX_COPIED: usize = 200;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

// ---------------------------------------------------------------------------
// JavaScript helpers
// ---------------------------------------------------------------------------

/// JavaScript `WhiteSpace` and `LineTerminator`: what `trim()` and `\s` match.
fn is_js_space(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.slice(-n)` in UTF-16 units. A surrogate pair cut in half loses its
/// lone half (it could not cross into JavaScript anyway).
fn js_slice_tail(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= n {
        return text.to_owned();
    }
    String::from_utf16_lossy(&units[units.len() - n..]).trim_start_matches('\u{FFFD}').to_owned()
}

/// `text.slice(0, n)` in UTF-16 units; a cut surrogate pair loses its half.
pub(crate) fn js_slice_head(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= n {
        return text.to_owned();
    }
    let mut end = n;
    if end > 0 && (0xD800..0xDC00).contains(&units[end - 1]) {
        end -= 1;
    }
    String::from_utf16_lossy(&units[..end])
}

/// `String(n)` for the numbers these messages show.
pub fn js_number(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n == 0.0 {
        "0".into()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

/// `Number(token)` for one whitespace-free token: decimal (with exponent),
/// `0x`/`0o`/`0b` integers; `NaN` for anything else.
fn js_to_number(token: &str) -> f64 {
    if token.is_empty() {
        return 0.0;
    }
    let lower = token.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |acc, c| {
                acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            });
        }
    }
    let valid =
        token.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if !valid {
        return if matches!(token, "Infinity" | "+Infinity") {
            f64::INFINITY
        } else if token == "-Infinity" {
            f64::NEG_INFINITY
        } else {
            f64::NAN
        };
    }
    token.parse::<f64>().unwrap_or(f64::NAN)
}

/// `x.toFixed(digits)` for a finite `x`: the exact decimal value rounded
/// with ties away from zero (Rust's own formatting rounds ties to even).
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() {
        return js_number(x);
    }
    if x.abs() >= 1e21 {
        return js_number(x);
    }
    let negative = x < 0.0;
    // 1100 places hold any f64's exact expansion.
    let exact = format!("{:.1100}", x.abs());
    let (int_part, frac_part) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut digits_vec: Vec<u8> = int_part.bytes().map(|b| b - b'0').collect();
    let frac: Vec<u8> = frac_part.bytes().map(|b| b - b'0').collect();
    digits_vec.extend_from_slice(&frac[..digits]);
    if frac[digits] >= 5 {
        let mut i = digits_vec.len();
        loop {
            if i == 0 {
                digits_vec.insert(0, 1);
                break;
            }
            i -= 1;
            if digits_vec[i] == 9 {
                digits_vec[i] = 0;
            } else {
                digits_vec[i] += 1;
                break;
            }
        }
    }
    let split = digits_vec.len() - digits;
    let mut out = String::new();
    let rounded_zero = digits_vec.iter().all(|&d| d == 0);
    if negative && !rounded_zero {
        out.push('-');
    }
    out.extend(digits_vec[..split].iter().map(|d| char::from(b'0' + d)));
    if digits > 0 {
        out.push('.');
        out.extend(digits_vec[split..].iter().map(|d| char::from(b'0' + d)));
    }
    out
}

/// `Date.parse` of the ISO timestamps records carry; `NaN` when unparsable.
pub fn date_parse(value: &str) -> f64 {
    crate::providers::util::millis(value).map_or(f64::NAN, |ms| ms as f64)
}

/// `a.localeCompare(b)`.
fn locale_order(a: &str, b: &str) -> Ordering {
    locale_compare(a, b)
}

/// Default `Array.prototype.sort` order: UTF-16 code units.
fn code_unit_order(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// `path.join(base, ...parts)`.
pub(crate) fn join(base: &str, parts: &[&str]) -> String {
    let mut joined = PathBuf::from(base);
    for part in parts {
        joined.push(part.trim_start_matches(['/', '\\']));
    }
    path_string(&normalize_lexical(&joined))
}

/// `path.resolve(p)` against `cwd`.
fn resolve_against(cwd: &Path, p: &str) -> String {
    let path = Path::new(p);
    if path.is_absolute() {
        path_string(&normalize_lexical(path))
    } else {
        path_string(&normalize_lexical(&cwd.join(path)))
    }
}

/// `path.resolve(p)`.
fn resolve(p: &str) -> String {
    let cwd = std::env::current_dir().unwrap_or_default();
    resolve_against(&cwd, p)
}

/// `path.dirname(p)` for the absolute, normalized paths records hold.
pub(crate) fn dirname(p: &str) -> String {
    let trimmed = if p.len() > 1 { p.trim_end_matches(['/', '\\']) } else { p };
    match Path::new(trimmed).parent() {
        Some(parent) if !parent.as_os_str().is_empty() => path_string(parent),
        Some(_) => ".".into(),
        None => trimmed.to_owned(),
    }
}

/// `path.basename(p)`.
fn basename(p: &str) -> String {
    Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Where sandboxes and shared clones go (`sandboxes.location`): empty means
/// `<dataDir>/sandboxes`, a leading `~` is the home folder, a relative path
/// is taken from the data directory.
pub fn resolve_location(data_dir: &str, location: Option<&str>, home: &Path, cwd: &Path) -> String {
    let value = js_trim(location.unwrap_or(""));
    if value.is_empty() {
        return join(data_dir, &["sandboxes"]);
    }
    if value == "~" {
        return path_string(home);
    }
    if let Some(rest) = value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        return join(&path_string(home), &[rest]);
    }
    let base = resolve_against(cwd, data_dir);
    resolve_against(Path::new(&base), value)
}

/// `realpathSync.native(p)`, else `path.resolve(p)`.
pub fn real_path(p: &str) -> String {
    match fs::canonicalize(p) {
        Ok(real) => strip_verbatim(path_string(&real)),
        Err(_) => resolve(p),
    }
}

/// `realpathSync.native(p)`; nothing when `p` is not there. A link to nowhere
/// is an error, as anything else that keeps the path from being read.
pub fn real_path_strict(p: &str) -> Result<Option<String>, String> {
    match fs::canonicalize(p) {
        Ok(real) => Ok(Some(strip_verbatim(path_string(&real)))),
        Err(e)
            if e.kind() == io::ErrorKind::NotFound
                && fs::symlink_metadata(p).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) =>
        {
            Ok(None)
        }
        Err(e) => Err(node_error(&e, "realpath", Some(p), None)),
    }
}

/// Delete a file or folder; one that is not there is fine. A file another
/// program holds open (Windows) is tried again for a moment.
pub fn remove_tree(p: &str) -> Result<(), String> {
    let remove = || match fs::symlink_metadata(p) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(p),
        Ok(_) => fs::remove_file(p),
        Err(e) => Err(e),
    };
    let mut tries = 0u64;
    loop {
        match remove() {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound && fs::symlink_metadata(p).is_err() => {
                return Ok(())
            }
            Err(e) if tries == 3 => return Err(node_error(&e, "rm", Some(p), None)),
            Err(_) => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100 * tries));
            }
        }
    }
}

/// Windows `canonicalize` answers `\\?\C:\x`; Node answers `C:\x`.
fn strip_verbatim(p: String) -> String {
    if cfg!(windows) {
        if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = p.strip_prefix(r"\\?\") {
            return rest.to_owned();
        }
    }
    p
}

fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

/// `path.relative(parent, child)` neither climbs (`..`) nor is absolute.
pub fn is_inside(child: &str, parent: &str) -> bool {
    let child = resolve(child);
    let parent = resolve(parent);
    if same_path(&child, &parent) {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let prefix =
        if parent.ends_with(['/', '\\']) { parent.clone() } else { format!("{parent}{sep}") };
    let starts = if cfg!(windows) {
        child.to_lowercase().starts_with(&prefix.to_lowercase())
    } else {
        child.starts_with(&prefix)
    };
    starts && !child[prefix.len()..].starts_with("..")
}

/// `host/owner/repo` for a parsed URL, lowercased: the key per-repo limits use.
pub fn key_of(parsed: &ParsedRepoUrl) -> String {
    repo_key(&parsed.host, &parsed.segments)
}

/// The shared bare clone of a URL under a sandbox location:
/// `<location>/repos/<name>-<8 hex>.git`, or a clone made before slugs at
/// `<location>/repos/<host>/<path>.git` where one exists.
pub fn clone_path(location: &str, url: &str) -> Result<String, String> {
    let parsed = parse(url)?;
    let mut segments: Vec<&str> = parsed.segments.iter().map(String::as_str).collect();
    let last = format!("{}.git", segments.pop().unwrap_or_default());
    let mut parts = vec!["repos", parsed.host.as_str()];
    parts.extend(segments);
    parts.push(&last);
    let legacy = join(location, &parts);
    if Path::new(&legacy).join("HEAD").exists() {
        return Ok(legacy);
    }
    Ok(join(location, &["repos", &clone_slug(&parsed.name, &key_of(&parsed))]))
}

fn try_clone_path(location: &str, url: &str) -> Option<String> {
    clone_path(location, url).ok()
}

/// `<location>/warm/<clone slug>.json`: the state of a shared clone's spare checkout.
pub fn warm_state_path(location: &str, clone: &str) -> String {
    let name = basename(clone);
    let slug = name.strip_suffix(".git").unwrap_or(&name);
    join(location, &[WARM_DIR, &format!("{slug}.json")])
}

/// Make a sandbox root to restore into; a root that is a symbolic link is refused.
pub fn prepare_root(root: &str) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let meta = fs::symlink_metadata(root).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() {
        return Err("The sandbox root is a symbolic link".into());
    }
    Ok(())
}

/// A path Git printed for a folder at `near`, as this machine opens it: Git in
/// a WSL distro prints Linux paths, which are on the share `near` is on. That
/// share has two names (`wsl$`, `wsl.localhost`), and only `near`'s own compares
/// equal to it.
fn git_path(win32: bool, printed: &str, near: &str) -> String {
    match get_wsl_unc_root(&to_forward_slashes(near)) {
        Some(share) if win32 && printed.starts_with('/') => {
            format!("{share}{printed}").replace('/', "\\")
        }
        _ => printed.to_owned(),
    }
}

/// Whether a checkout's Git common dir (`git rev-parse --git-common-dir`,
/// relative to the checkout) is the shared clone itself.
pub fn common_dir_is_clone(checkout: &str, common_dir: &str, clone: &str) -> Result<bool, String> {
    let common_dir = git_path(cfg!(windows), common_dir, checkout);
    let common = resolve_against(Path::new(&resolve(checkout)), &common_dir);
    let a = fs::canonicalize(&common).map_err(|e| format!("{e}, realpath '{common}'"))?;
    let b = fs::canonicalize(clone).map_err(|e| format!("{e}, realpath '{clone}'"))?;
    Ok(same_path(&strip_verbatim(path_string(&a)), &strip_verbatim(path_string(&b))))
}

// ---------------------------------------------------------------------------
// Quotas and disk
// ---------------------------------------------------------------------------

/// `sandboxes.repoLimits`: one `repo = N` per line, keyed by repo key; repo
/// is `host/owner/repo` or any URL the sandbox host accepts. Blank lines,
/// `#` comments and lines that do not parse are ignored. A later line for the
/// same repo sets its limit and keeps its first position.
pub fn repo_limits(text: &str) -> Vec<(String, f64)> {
    let mut limits: Vec<(String, f64)> = Vec::new();
    for (target, limit) in crate::sandbox_quota::parse_repo_limits(text) {
        let candidate =
            if has_scheme_or_scp(&target) { target } else { format!("https://{target}") };
        let Ok(parsed) = parse(&candidate) else { continue };
        let key = key_of(&parsed);
        if let Some(entry) = limits.iter_mut().find(|(k, _)| *k == key) {
            entry.1 = limit;
        } else {
            limits.push((key, limit));
        }
    }
    limits
}

/// `/^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^:/\s]+:/i`.
fn has_scheme_or_scp(target: &str) -> bool {
    let mut chars = target.chars();
    if chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
        let rest: String = chars.collect();
        let scheme_end =
            rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')));
        if let Some(end) = scheme_end {
            if rest[end..].starts_with("://") {
                return true;
            }
        }
    }
    let Some(at) = target.find('@') else { return false };
    let user = &target[..at];
    if user.is_empty() || user.chars().any(|c| c == '/' || c == '@' || is_js_space(c)) {
        return false;
    }
    let host_part = &target[at + 1..];
    let host_end = host_part.find(|c: char| c == ':' || c == '/' || is_js_space(c));
    matches!(host_end, Some(end) if end > 0 && host_part[end..].starts_with(':'))
}

fn limit_of(limits: &[(String, f64)], key: &str, default: f64) -> f64 {
    limits.iter().find(|(k, _)| k == key).map_or(default, |(_, limit)| *limit)
}

/// The proved rules take whole numbers; a fraction rounds down.
fn whole(n: f64) -> u64 {
    if n.is_finite() && n > 0.0 {
        n.trunc() as u64
    } else {
        0
    }
}

/// Why a sandbox holding `requested` (repo URLs) may not start (HTTP 429),
/// given the repo URLs of each sandbox that takes a slot; `None` admits it.
/// The server cap is checked first, then each repo in order (Verus-proved
/// `admit` in coc-api-core).
pub fn admission_error(
    active: &[Vec<String>],
    max_sandboxes: f64,
    max_per_repo: f64,
    limits_text: &str,
    requested: &[String],
) -> Option<String> {
    let mut ids: HashMap<String, u64> = HashMap::new();
    let mut id_of = |key: String| -> u64 {
        let next = ids.len() as u64;
        *ids.entry(key).or_insert(next)
    };
    let keys_of = |urls: &[String]| -> Vec<String> {
        let mut keys: Vec<String> = Vec::new();
        for url in urls {
            if let Ok(parsed) = parse(url) {
                let key = key_of(&parsed);
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
        }
        keys
    };
    let active_keys: Vec<Vec<String>> = active.iter().map(|urls| keys_of(urls)).collect();
    let requested_keys = keys_of(requested);
    let overrides = repo_limits(limits_text);
    let limits: Vec<f64> =
        requested_keys.iter().map(|key| limit_of(&overrides, key, max_per_repo)).collect();
    let active_ids: Vec<Vec<u64>> =
        active_keys.into_iter().map(|keys| keys.into_iter().map(&mut id_of).collect()).collect();
    let requested_ids: Vec<u64> = requested_keys.iter().cloned().map(&mut id_of).collect();
    let whole_limits: Vec<u64> = limits.iter().map(|l| whole(*l)).collect();
    match sandbox_capacity::admit(&active_ids, whole(max_sandboxes), &requested_ids, &whole_limits)
    {
        Admission::Admit => None,
        Admission::ServerFull => Some(format!(
            "This server already has {} sandboxes; discard one first",
            js_number(max_sandboxes)
        )),
        Admission::RepoFull(i) => Some(format!(
            "{} already has {} sandboxes on this server (Admin > Sandboxes); discard one first",
            requested_keys[i],
            js_number(limits[i])
        )),
    }
}

/// Whether writing `bytes` leaves `reserve` free on a disk with `free` bytes,
/// `held` of them held by other preparations (Verus-proved `fits_disk`).
pub fn fits_disk(free: f64, held: f64, bytes: f64, reserve: f64) -> bool {
    sandbox_capacity::fits_disk(whole(free), whole(held), whole(bytes), whole(reserve))
}

/// `1.5 GB`: two decimals below 1 GB, one from there.
pub fn format_gb(bytes: f64) -> String {
    let gb = 1024f64.powi(3);
    format!("{} GB", to_fixed(bytes / gb, if bytes < gb { 2 } else { 1 }))
}

/// The refusal for a checkout of `bytes` the disk cannot take, or `None`
/// when it fits (or the free space is unknown).
pub fn disk_shortfall(
    free: Option<f64>,
    held: f64,
    bytes: f64,
    reserve: f64,
    location: &str,
) -> Option<String> {
    let free = free?;
    if fits_disk(free, held, bytes, reserve) {
        return None;
    }
    let available = format_gb((free - held).max(0.0));
    let kept = format_gb(reserve);
    // A checkout this small is not the reason the disk is full.
    if bytes < 0.01 * 1024f64.powi(3) {
        return Some(format!(
            "Not enough disk space: {available} is free at {location}, but {kept} must stay free (Admin > Sandboxes)"
        ));
    }
    Some(format!(
        "Not enough disk space: the checkouts need {}, {available} is free at {location}, and {kept} must stay free (Admin > Sandboxes)",
        format_gb(bytes),
    ))
}

/// Bytes a checkout takes: the sum of the sizes `git ls-tree -r -l` lists.
pub fn checkout_bytes(ls_tree: &str) -> f64 {
    let mut total = 0.0;
    for line in ls_tree.split('\n') {
        let fields: Vec<&str> = split_js_whitespace(line);
        let size = fields.get(3).map_or(f64::NAN, |field| js_to_number(field));
        if size.is_finite() {
            total += size;
        }
    }
    total
}

/// `line.split(/\s+/)`.
fn split_js_whitespace(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut in_space = false;
    for (i, ch) in line.char_indices() {
        if is_js_space(ch) {
            if !in_space {
                out.push(&line[start..i]);
                in_space = true;
            }
        } else if in_space {
            start = i;
            in_space = false;
        }
    }
    out.push(if in_space { "" } else { &line[start..] });
    out
}

/// Free bytes on the disk holding `dir` (its nearest existing ancestor);
/// `None` when no ancestor exists.
pub fn disk_free_bytes(dir: &str) -> io::Result<Option<f64>> {
    let mut current = PathBuf::from(resolve(dir));
    while !current.exists() {
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => return Ok(None),
        }
    }
    free_space(&current).map(Some)
}

#[cfg(unix)]
pub(crate) fn free_space(path: &Path) -> io::Result<f64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c = CString::new(path.as_os_str().as_bytes()).map_err(io::Error::other)?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `stats` a writable struct.
    if unsafe { libc::statvfs(c.as_ptr(), &mut stats) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // Blocks available to unprivileged users, as Node's `statfs` `bavail * bsize`.
    Ok(stats.f_bavail as f64 * stats.f_frsize as f64)
}

#[cfg(windows)]
pub(crate) fn free_space(path: &Path) -> io::Result<f64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let (mut available, mut total, mut free) = (0u64, 0u64, 0u64);
    // SAFETY: `wide` is NUL-terminated and the out pointers are valid.
    if unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut free) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available as f64)
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/// One sandbox record as status reads it.
pub struct StatusRecord {
    pub status: String,
    pub urls: Vec<String>,
}

/// A shared clone in the cache.
#[derive(Clone, Debug, PartialEq)]
pub struct CachedRepo {
    pub repo: String,
    pub last_fetch_at: Option<String>,
}

pub struct StatusInput {
    pub enabled: bool,
    pub free_bytes: Option<f64>,
    pub min_free_bytes: f64,
    pub max_sandboxes: f64,
    pub max_per_repo: f64,
    pub repo_limits: String,
    pub records: Vec<StatusRecord>,
    pub cached: Vec<CachedRepo>,
    pub auth_hosts: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub struct RepoUsage {
    pub repo: String,
    pub active: f64,
    pub limit: f64,
}

#[derive(Debug, PartialEq)]
pub struct StatusSummary {
    pub state: &'static str,
    pub active: f64,
    pub preparing: f64,
    pub parked: f64,
    pub usage: Vec<RepoUsage>,
    pub cached: Vec<CachedRepo>,
    /// Hosts whose sign-in status is reported, sorted.
    pub hosts: Vec<String>,
}

/// Capacity, per-repo usage, the sorted clone cache and the hosts to check.
pub fn status_summary(input: StatusInput) -> StatusSummary {
    let active: Vec<&StatusRecord> =
        input.records.iter().filter(|r| r.status != "parked").collect();
    let overrides = repo_limits(&input.repo_limits);
    let mut usage: Vec<(String, f64)> = Vec::new();
    for record in &active {
        let mut keys: Vec<String> = Vec::new();
        for url in &record.urls {
            let key = parse(url).map(|p| key_of(&p)).unwrap_or_default();
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        for key in keys.into_iter().filter(|k| !k.is_empty()) {
            match usage.iter_mut().find(|(k, _)| *k == key) {
                Some(entry) => entry.1 += 1.0,
                None => usage.push((key, 1.0)),
            }
        }
    }
    usage.sort_by(|(a, _), (b, _)| locale_order(a, b));
    let mut cached = input.cached;
    cached.sort_by(|a, b| locale_order(&a.repo, &b.repo));
    let mut hosts: Vec<String> = Vec::new();
    for host in input
        .auth_hosts
        .iter()
        .cloned()
        .chain(cached.iter().map(|c| c.repo.split('/').next().unwrap_or("").to_owned()))
    {
        if !hosts.contains(&host) {
            hosts.push(host);
        }
    }
    hosts.sort_by(|a, b| code_unit_order(a, b));
    let state = if !input.enabled {
        "hosting-off"
    } else if input.free_bytes.is_some_and(|free| free < input.min_free_bytes) {
        "low-disk"
    } else if active.len() as f64 >= input.max_sandboxes {
        "full"
    } else {
        "ok"
    };
    StatusSummary {
        state,
        active: active.len() as f64,
        preparing: input.records.iter().filter(|r| r.status == "preparing").count() as f64,
        parked: (input.records.len() - active.len()) as f64,
        usage: usage
            .into_iter()
            .map(|(repo, count)| {
                let limit = limit_of(&overrides, &repo, input.max_per_repo);
                RepoUsage { repo, active: count, limit }
            })
            .collect(),
        cached,
        hosts,
    }
}

/// Every shared clone under `location`, keyed by its repo (the key file, else
/// its path), with its last fetch time, and the cache's total size.
pub fn cached_repos(location: &str) -> io::Result<(Vec<CachedRepo>, f64)> {
    let repos_root = join(location, &["repos"]);
    let mut out = Vec::new();
    let mut bytes = 0.0;
    for clone in list_clones(Path::new(&repos_root))? {
        let named = fs::read_to_string(clone.join(CLONE_KEY_FILE)).unwrap_or_default();
        let named = js_trim(&named);
        let repo = if named.is_empty() {
            let rel = clone
                .strip_prefix(&repos_root)
                .map(path_string)
                .unwrap_or_else(|_| path_string(&clone));
            let rel = rel.split(std::path::MAIN_SEPARATOR).collect::<Vec<_>>().join("/");
            rel.strip_suffix(".git").unwrap_or(&rel).to_lowercase()
        } else {
            named.to_owned()
        };
        let fetched = fs::metadata(clone.join("FETCH_HEAD")).and_then(|m| m.modified()).ok();
        out.push(CachedRepo { repo, last_fetch_at: fetched.map(crate::transcripts::iso_time) });
        bytes += crate::sandbox_cache::clone_bytes(&clone)? as f64;
    }
    Ok((out, bytes))
}

/// `maxBusy` (`0` or unset = half the CPUs, at least 1) and the available
/// memory to keep (never below 0).
pub fn host_limits(cpus: f64, max_busy: Option<f64>, min_available: Option<f64>) -> (f64, f64) {
    let busy = max_busy.unwrap_or(0.0).floor();
    let busy = if busy > 0.0 { busy } else { (cpus / 2.0).floor().max(1.0) };
    let min = min_available.unwrap_or(0.0);
    let min = if min.is_nan() { f64::NAN } else { min.max(0.0) };
    (busy, min)
}

// ---------------------------------------------------------------------------
// Upkeep
// ---------------------------------------------------------------------------

/// Whether a parked sandbox has outlived `park_days` (default 30) and goes for good.
pub fn parked_expired(
    parked_at: Option<&str>,
    updated_at: &str,
    now: &str,
    park_days: Option<f64>,
) -> bool {
    let cutoff = date_parse(now) - park_days.unwrap_or(30.0) * DAY_MS;
    let parked = date_parse(parked_at.unwrap_or(updated_at));
    // `parked > cutoff` keeps it; NaN never does.
    parked.partial_cmp(&cutoff) != Some(Ordering::Greater)
}

/// Whether a sandbox has been idle `idle_days` (0 or less: always): its
/// latest activity is the later of its own update and the host's `activity`.
pub fn sandbox_idle(updated_at: &str, activity: f64, now: &str, idle_days: f64) -> bool {
    let cutoff =
        if idle_days > 0.0 { date_parse(now) - idle_days * DAY_MS } else { f64::NEG_INFINITY };
    let own = date_parse(updated_at);
    let own = if own.is_nan() { 0.0 } else { own };
    let last = if activity.is_nan() { f64::NAN } else { own.max(activity) };
    last <= cutoff
}

/// A record as cache and prewarm planning read it.
pub struct UpkeepRecord {
    pub root_path: String,
    pub status: String,
    pub urls: Vec<String>,
    pub updated_at: String,
}

/// Shared clones under `location` that no sandbox (parked included) uses and
/// that were last used more than `cache_days` (default 30) ago; clones in
/// `busy` (a Git write is running) are left alone.
pub fn cache_to_drop(
    location: &str,
    records: &[UpkeepRecord],
    busy: &[String],
    now: &str,
    cache_days: Option<f64>,
) -> io::Result<Vec<String>> {
    let cutoff = date_parse(now) - cache_days.unwrap_or(30.0) * DAY_MS;
    let mut in_use: Vec<String> = Vec::new();
    let mut last_used: HashMap<String, f64> = HashMap::new();
    for record in records.iter().filter(|r| dirname(&r.root_path) == location) {
        for url in &record.urls {
            let Some(clone) = try_clone_path(location, url) else { continue };
            if record.status != "removed" {
                in_use.push(clone.clone());
            }
            let updated = date_parse(&record.updated_at);
            let updated = if updated.is_nan() { 0.0 } else { updated };
            let entry = last_used.entry(clone).or_insert(0.0);
            *entry = js_max(*entry, updated);
        }
    }
    let mut drop = Vec::new();
    for clone in list_clones(Path::new(&join(location, &["repos"])))? {
        let clone = path_string(&clone);
        if in_use.contains(&clone) || busy.contains(&clone) {
            continue;
        }
        let used = match last_used.get(&clone) {
            Some(used) => *used,
            None => mtime_ms(&fs::metadata(&clone)?),
        };
        if used > cutoff {
            continue;
        }
        drop.push(clone);
    }
    Ok(drop)
}

fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// Removed sandboxes waiting in `<location>/.trash` (`<id>-<n>` folders of
/// sandbox ids only), as `(id, path)`.
pub fn trash_entries(location: &str) -> io::Result<Vec<(String, String)>> {
    let dir = join(location, &[TRASH_DIR]);
    if !Path::new(&dir).exists() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(id) = trash_id(&name) {
            out.push((id.to_owned(), join(&dir, &[&name])));
        }
    }
    Ok(out)
}

/// `/^(sb[0-9a-f]+)-\d+$/`.
fn trash_id(name: &str) -> Option<&str> {
    let (id, n) = name.rsplit_once('-')?;
    let hex = id.strip_prefix("sb")?;
    let ok = !hex.is_empty()
        && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && !n.is_empty()
        && n.bytes().all(|b| b.is_ascii_digit());
    ok.then_some(id)
}

fn is_sandbox_id(id: &str) -> bool {
    id.strip_prefix("sb").is_some_and(|hex| {
        !hex.is_empty() && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

// ---------------------------------------------------------------------------
// Spare checkouts (prewarming)
// ---------------------------------------------------------------------------

/// A setup command's outcome on a repo.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SetupInfo {
    pub command: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

/// A spare checkout kept ready for a repo's next sandbox (`warm/<clone slug>.json`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarmSpare {
    /// Sandbox id the spare's folder (`<location>/<id>/<name>`) was made for.
    pub id: String,
    pub url: String,
    pub name: String,
    pub path: String,
    /// `warming` while it is being made; a leftover one is deleted.
    #[serde(default)]
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<SetupInfo>,
}

/// A spare state file, or `None` when it is unreadable or lacks the names.
pub fn read_spare(file: &str) -> Option<WarmSpare> {
    let text = fs::read_to_string(file).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let obj = value.as_object()?;
    for key in ["id", "url", "path", "name"] {
        obj.get(key)?.as_str()?;
    }
    let text_of = |key: &str| obj.get(key).and_then(Value::as_str).map(str::to_owned);
    let setup = obj.get("setup").and_then(|s| serde_json::from_value::<SetupInfo>(s.clone()).ok());
    Some(WarmSpare {
        id: text_of("id")?,
        url: text_of("url")?,
        name: text_of("name")?,
        path: text_of("path")?,
        state: text_of("state").unwrap_or_default(),
        environment_id: text_of("environmentId"),
        created_at: text_of("createdAt").unwrap_or_default(),
        base_sha: text_of("baseSha"),
        setup,
    })
}

/// Write a spare's state file (its folder made first).
pub fn write_spare(file: &str, spare: &WarmSpare) -> io::Result<()> {
    if let Some(parent) = Path::new(file).parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(file, serde_json::to_string(spare).map_err(io::Error::other)?)
}

/// Every spare state file under `location`; unreadable ones are deleted.
pub fn list_spares(location: &str) -> Vec<(String, WarmSpare)> {
    let dir = join(location, &[WARM_DIR]);
    let Ok(entries) = fs::read_dir(&dir) else { return Vec::new() };
    let mut names: Vec<String> =
        entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.retain(|n| n.ends_with(".json"));
    let mut found = Vec::new();
    for name in names {
        let file = join(&dir, &[&name]);
        match read_spare(&file) {
            Some(spare) => found.push((file, spare)),
            None => {
                let _ = fs::remove_file(&file);
            }
        }
    }
    found
}

/// A ready spare one of the planned repos (`(url, name)`) could take, in
/// plan order: its state file is not being written, its folder name matches
/// and its folder exists. The caller still checks its id is free.
pub struct SpareCandidate {
    pub index: usize,
    pub file: String,
    pub spare: WarmSpare,
}

pub fn spare_candidates(
    location: &str,
    planned: &[(String, String)],
    warming: &[String],
) -> Vec<SpareCandidate> {
    let mut out = Vec::new();
    for (index, (url, name)) in planned.iter().enumerate() {
        let Some(clone) = try_clone_path(location, url) else { continue };
        let file = warm_state_path(location, &clone);
        if warming.contains(&file) {
            continue;
        }
        let Some(spare) = read_spare(&file) else { continue };
        if spare.state != "ready" || &spare.name != name || !Path::new(&spare.path).exists() {
            continue;
        }
        out.push(SpareCandidate { index, file, spare });
    }
    out
}

/// Take a spare by deleting its state file, so no other sandbox can; false
/// when that fails.
pub fn claim_spare_file(file: &str) -> bool {
    match fs::remove_file(file) {
        Ok(()) => true,
        Err(e) => e.kind() == io::ErrorKind::NotFound,
    }
}

/// What `prewarm()` does: drop the spares no longer wanted (prewarming off,
/// repo unused within `cache_days`, clone gone, half-made, folder gone), and
/// which repos (record index, repo index) get a spare: per shared clone, the
/// newest sandbox that used it within `cache_days`.
pub struct PrewarmPlan {
    pub drop: Vec<(String, WarmSpare)>,
    pub warm: Vec<(usize, usize)>,
}

pub fn prewarm_plan(
    location: &str,
    enabled: bool,
    records: &[UpkeepRecord],
    warming: &[String],
    now: &str,
    cache_days: Option<f64>,
) -> io::Result<PrewarmPlan> {
    let clones: Vec<String> = list_clones(Path::new(&join(location, &["repos"])))?
        .iter()
        .map(|p| path_string(p))
        .collect();
    let cutoff = date_parse(now) - cache_days.unwrap_or(30.0) * DAY_MS;
    let mut latest: Vec<(String, usize, usize)> = Vec::new();
    for (ri, record) in records.iter().enumerate() {
        if dirname(&record.root_path) != location
            || record.status == "preparing"
            || record.status == "failed"
        {
            continue;
        }
        let updated = date_parse(&record.updated_at);
        let updated = if updated.is_nan() { 0.0 } else { updated };
        if updated.partial_cmp(&cutoff) != Some(Ordering::Greater) {
            continue;
        }
        for (pi, url) in record.urls.iter().enumerate() {
            let Some(clone) = try_clone_path(location, url) else { continue };
            if !clones.contains(&clone) {
                continue;
            }
            match latest.iter_mut().find(|(c, _, _)| *c == clone) {
                Some(seen) => {
                    if code_unit_order(&records[seen.1].updated_at, &record.updated_at)
                        == Ordering::Less
                    {
                        seen.1 = ri;
                        seen.2 = pi;
                    }
                }
                None => latest.push((clone, ri, pi)),
            }
        }
    }
    let mut drop = Vec::new();
    for (file, spare) in list_spares(location) {
        if warming.contains(&file) {
            continue;
        }
        let clone = try_clone_path(location, &spare.url);
        let wanted = enabled
            && spare.state == "ready"
            && clone.is_some_and(|c| latest.iter().any(|(l, _, _)| *l == c))
            && Path::new(&spare.path).exists();
        if !wanted {
            drop.push((file, spare));
        }
    }
    let warm =
        if enabled { latest.into_iter().map(|(_, ri, pi)| (ri, pi)).collect() } else { Vec::new() };
    Ok(PrewarmPlan { drop, warm })
}

/// The sandbox folder of a dropped spare to delete: `<location>/<id>`, only
/// when the spare's checkout sits right in it and the id is a sandbox id.
pub fn spare_root(location: &str, spare: &WarmSpare) -> Option<String> {
    let root = join(location, &[&spare.id]);
    if dirname(&resolve(&spare.path)) != resolve(&root) || !is_sandbox_id(&spare.id) {
        return None;
    }
    Some(root)
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/// The spare's setup to reuse: it ran successfully on this very commit, with
/// this command and environment.
pub fn reusable_warm_setup(
    spare_setup: Option<&SetupInfo>,
    spare_base_sha: Option<&str>,
    spare_environment: Option<&str>,
    base_sha: Option<&str>,
    command: Option<&str>,
    environment: Option<&str>,
) -> Option<SetupInfo> {
    let setup = spare_setup?;
    (setup.ok
        && spare_base_sha == base_sha
        && Some(setup.command.as_str()) == command
        && spare_environment.unwrap_or("") == environment.unwrap_or(""))
    .then(|| setup.clone())
}

/// A repo's recorded setup: the copy error (if any) and the setup output's
/// trimmed tail joined, the last 4000 characters kept. `warm` reuses a
/// spare's run; `run` is this checkout's own run; with neither, a copy error
/// alone is recorded as a failed setup with no command.
pub fn setup_outcome(
    command: Option<&str>,
    copy_error: Option<&str>,
    warm: Option<&SetupInfo>,
    run: Option<(bool, &str)>,
) -> Option<SetupInfo> {
    let joined = |output: Option<&str>| -> Option<String> {
        let parts: Vec<&str> = [copy_error, output.map(js_trim)]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect();
        let text = js_slice_tail(&parts.join("\n"), SETUP_OUTPUT_CHARS);
        (!text.is_empty()).then_some(text)
    };
    match (command, warm, run) {
        (Some(_), Some(warm), _) => Some(SetupInfo {
            command: warm.command.clone(),
            ok: copy_error.is_none(),
            output: joined(warm.output.as_deref()),
        }),
        (Some(command), None, Some((ok, output))) => Some(SetupInfo {
            command: command.to_owned(),
            ok: ok && copy_error.is_none(),
            output: joined(Some(output)),
        }),
        _ => copy_error.map(|error| SetupInfo {
            command: String::new(),
            ok: false,
            output: Some(error.to_owned()),
        }),
    }
}

/// `Copying ignored files failed: <message>`.
pub fn copy_error_message(message: &str) -> String {
    format!("Copying ignored files failed: {message}")
}

/// Which entries of `git ls-files --others --ignored --exclude-standard
/// --directory -z` match a copy pattern, in listing order (never inside
/// `.git`, trailing slashes dropped).
pub fn copy_candidates(listed: &str, patterns: &[String]) -> Vec<String> {
    listed
        .split('\0')
        .filter_map(|entry| {
            let rel = entry.trim_end_matches('/');
            if rel.is_empty() || rel.split('/').any(|s| s == ".git") {
                return None;
            }
            patterns.iter().any(|p| matches_copy_pattern(rel, p)).then(|| rel.to_owned())
        })
        .collect()
}

/// A new sandbox's title: the request's, trimmed and cut to 120 characters,
/// else the first repo's name.
pub fn record_title(title: Option<&str>, fallback: &str) -> String {
    match title.map(js_trim) {
        Some(t) if !t.is_empty() => js_slice_head(t, 120),
        _ => fallback.to_owned(),
    }
}

/// Whether clone/fetch of `url` may carry a sign-in header (https only).
pub fn wants_auth_header(url: &str) -> bool {
    url.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://"))
}

/// Git config for a clone/fetch carrying `header` for `https://<host>/`, as the
/// only sign-in for that host: when it refuses the token, Git must not go on to
/// the computer's credential helper (an empty one drops those before it) or a
/// password prompt.
pub fn git_auth_env(host: &str, header: &str) -> Vec<(String, String)> {
    vec![
        ("GIT_CONFIG_COUNT".into(), "2".into()),
        ("GIT_CONFIG_KEY_0".into(), format!("http.https://{host}/.extraheader")),
        ("GIT_CONFIG_VALUE_0".into(), header.to_owned()),
        ("GIT_CONFIG_KEY_1".into(), format!("credential.https://{host}.helper")),
        ("GIT_CONFIG_VALUE_1".into(), String::new()),
        ("GIT_ASKPASS".into(), String::new()),
    ]
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub struct SandboxWorktree {
    pub dir: String,
    pub branch: Option<String>,
    /// The folder's real path.
    pub real: String,
}

/// The repo's worktrees inside the sandbox root, from the shared clone's
/// `git worktree list --porcelain` (other sandboxes' worktrees on the clone
/// left out), and the real path of the repo's own checkout. A surviving
/// checkout without Git metadata or registration is refused, so closing
/// never deletes work Git cannot see.
pub fn sandbox_worktrees(
    porcelain: &str,
    root_path: &str,
    repo_path: &str,
    repo_name: &str,
) -> Result<(Vec<SandboxWorktree>, String), String> {
    let root = real_path(root_path);
    let listed: Vec<SandboxWorktree> = parse_worktrees(porcelain)
        .into_iter()
        .map(|w| Worktree { dir: git_path(cfg!(windows), &w.dir, root_path), ..w })
        .filter(|w| Path::new(&w.dir).exists())
        .map(|w| SandboxWorktree { real: real_path(&w.dir), dir: w.dir, branch: w.branch })
        .filter(|w| is_inside(&w.real, &root))
        .collect();
    let mine = real_path(repo_path);
    if Path::new(repo_path).exists()
        && (!Path::new(repo_path).join(".git").exists() || !listed.iter().any(|w| w.real == mine))
    {
        return Err(format!("Cannot inspect {repo_name}: its checkout is missing Git metadata or worktree registration. Files and branches have been kept. Recover or inspect the checkout before closing the sandbox."));
    }
    Ok((listed, mine))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_fixed_rounds_ties_away_from_zero() {
        assert_eq!(to_fixed(0.125, 2), "0.13");
        assert_eq!(to_fixed(0.375, 2), "0.38");
        assert_eq!(to_fixed(1.05, 1), "1.1");
        assert_eq!(to_fixed(9.99, 1), "10.0");
        assert_eq!(to_fixed(0.0, 2), "0.00");
    }

    #[test]
    fn paths_from_git_in_a_distro_open_through_its_share() {
        for share in [r"\\wsl$\Ubuntu", r"\\wsl.localhost\Ubuntu"] {
            let root = format!(r"{share}\home\u\.coc\sandboxes\sb01");
            assert_eq!(
                git_path(true, "/home/u/.coc/sandboxes/sb01/app", &root),
                format!(r"{root}\app")
            );
            assert_eq!(git_path(true, "../common", &root), "../common");
        }
        let printed = "C:/sandboxes/sb01/app";
        assert_eq!(git_path(true, printed, r"C:\sandboxes\sb01"), printed);
        assert_eq!(
            git_path(false, "/sandboxes/sb01/app", "/sandboxes/sb01"),
            "/sandboxes/sb01/app"
        );
    }

    #[test]
    fn trash_ids_need_a_sandbox_id_and_a_number() {
        assert_eq!(trash_id("sb0af-123"), Some("sb0af"));
        assert_eq!(trash_id("sb-1"), None);
        assert_eq!(trash_id("sbXY-1"), None);
        assert_eq!(trash_id("sb01-"), None);
        assert_eq!(trash_id("unrelated"), None);
    }

    #[test]
    fn scheme_or_scp_targets_are_kept_as_urls() {
        assert!(has_scheme_or_scp("https://h/a/b"));
        assert!(has_scheme_or_scp("git@github.com:a/b.git"));
        assert!(!has_scheme_or_scp("github.com/a/b"));
        assert!(!has_scheme_or_scp("a/b@c:d"));
    }

    #[test]
    fn setup_output_tail_counts_utf16_units() {
        let out = setup_outcome(Some("c"), None, None, Some((true, &"é".repeat(4100)))).unwrap();
        assert_eq!(out.output.unwrap().encode_utf16().count(), 4000);
    }
}
