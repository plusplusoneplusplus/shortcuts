//! Minimal reader for the gzipped tarballs GitHub serves from
//! `GET /repos/{owner}/{repo}/tarball/{ref}`: ustar headers plus pax and GNU
//! long names. Only what a plugin needs is written: regular files (keeping the
//! executable bit), directories, and symlinks whose target stays inside the
//! extracted folder. Anything else is skipped.

use std::collections::HashMap;
use std::fs;

use zlib_rs::{Inflate, InflateFlush, Status};

use super::manifest::normalize_repo_path;
use crate::forge_skills::node_fs::node_error;
use crate::forge_skills::node_path;

const BLOCK: usize = 512;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TarExtractResult {
    pub files: u32,
    /// Entries skipped because they would escape the folder or are unsupported types.
    pub skipped: Vec<String>,
}

/// `zlib.inflateRawSync`: deflated data without a header, as zip entries hold it.
pub fn inflate(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(data.len().saturating_mul(4).max(1024));
    read_stream(Inflate::new(false, 15), data, &mut out)?;
    Ok(out)
}

/// Appends one compressed stream to `out`; answers the input after it.
fn read_stream<'a>(
    mut inflate: Inflate,
    mut input: &'a [u8],
    out: &mut Vec<u8>,
) -> Result<&'a [u8], String> {
    loop {
        if out.capacity() - out.len() < 64 * 1024 {
            out.reserve(out.capacity().max(64 * 1024));
        }
        let before_in = inflate.total_in();
        let before_out = inflate.total_out();
        let status =
            inflate.decompress_uninit(input, out.spare_capacity_mut(), InflateFlush::NoFlush);
        let used = (inflate.total_in() - before_in) as usize;
        let written = (inflate.total_out() - before_out) as usize;
        // SAFETY: `written` bytes past `len` were just initialized.
        unsafe { out.set_len(out.len() + written) };
        input = &input[used..];
        match status {
            Ok(Status::StreamEnd) => return Ok(input),
            Ok(_) => {
                if input.is_empty() && written == 0 {
                    return Err("unexpected end of file".into());
                }
            }
            Err(error) => {
                return Err(inflate.error_message().unwrap_or(error.as_str()).to_owned());
            }
        }
    }
}

/// `zlib.gunzipSync`, with Node's error texts for bad input.
pub fn gunzip(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::with_capacity(data.len().saturating_mul(4).max(1024));
    let mut input = data;
    loop {
        input = read_stream(Inflate::new(true, 16 + 15), input, &mut out)?;
        // Node reads concatenated gzip members and stops at a zero byte.
        if input.first().is_none_or(|b| *b == 0) {
            return Ok(out);
        }
    }
}

fn read_string(buf: &[u8], offset: usize, length: usize) -> String {
    let start = offset.min(buf.len());
    let raw = &buf[start..(offset + length).min(buf.len())];
    let end = raw.iter().position(|b| *b == 0).unwrap_or(raw.len());
    String::from_utf8_lossy(&raw[..end]).into_owned()
}

/// `parseInt(text, 8)` of the trimmed field; `None` for `NaN`.
fn read_octal(buf: &[u8], offset: usize, length: usize) -> Option<u64> {
    let text = read_string(buf, offset, length);
    let text = super::js_trim(&text);
    if text.is_empty() {
        return Some(0);
    }
    let (negative, digits) = match text.as_bytes()[0] {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    let run: &str =
        &digits[..digits.bytes().position(|b| !(b'0'..=b'7').contains(&b)).unwrap_or(digits.len())];
    if run.is_empty() {
        return None;
    }
    let value =
        run.bytes().fold(0u64, |acc, b| acc.saturating_mul(8).saturating_add(u64::from(b - b'0')));
    Some(if negative { 0 } else { value })
}

/// `parseInt(text, 10)`; `None` for `NaN`.
fn parse_decimal(text: &str) -> Option<i64> {
    let text = text.trim_start_matches(super::is_js_space);
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let run = &digits[..digits.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(digits.len())];
    if run.is_empty() {
        return None;
    }
    let value = run.parse::<i64>().unwrap_or(i64::MAX);
    Some(if negative { -value } else { value })
}

fn parse_pax(data: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let Some(space) = data[pos..].iter().position(|b| *b == 0x20).map(|i| i + pos) else {
            break;
        };
        let Some(len) = parse_decimal(&String::from_utf8_lossy(&data[pos..space])) else { break };
        if len <= 0 {
            break;
        }
        let len = len as usize;
        let end = (pos + len).saturating_sub(1).min(data.len());
        let start = (space + 1).min(data.len());
        let record = if end > start {
            String::from_utf8_lossy(&data[start..end]).into_owned()
        } else {
            String::new()
        };
        if let Some(eq) = record.find('=') {
            if eq > 0 {
                out.insert(record[..eq].to_owned(), record[eq + 1..].to_owned());
            }
        }
        pos = pos.saturating_add(len);
    }
    out
}

/// Path of `entry` (already stripped of GitHub's `<repo>-<sha>/` prefix)
/// relative to `subdir`, or `None` when it is outside it or unsafe.
fn relative_entry_path(entry: &str, subdir: &str) -> Option<String> {
    let normalized = entry.replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    let drive = parts.first().is_some_and(|p| {
        let b = p.as_bytes();
        b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
    });
    if parts.contains(&"..") || drive {
        return None;
    }
    let joined = parts.join("/");
    if subdir.is_empty() {
        return Some(joined);
    }
    if joined == subdir {
        return Some(String::new());
    }
    joined.strip_prefix(&format!("{subdir}/")).map(str::to_owned)
}

fn inside(cwd: &str, root: &str, target: &str) -> bool {
    let rel = node_path::relative(cwd, root, target);
    rel.is_empty() || (!rel.starts_with("..") && !node_path::is_absolute(&rel))
}

fn mkdir_all(dir: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))
}

fn write_file(target: &str, data: &[u8], executable: bool) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if executable { 0o755 } else { 0o644 });
    }
    #[cfg(not(unix))]
    let _ = executable;
    let mut file = options.open(target).map_err(|e| node_error(&e, "open", Some(target), None))?;
    std::io::Write::write_all(&mut file, data).map_err(|e| node_error(&e, "write", None, None))
}

fn symlink(target: &str, at: &str, _resolved: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, at)
    }
    #[cfg(windows)]
    {
        // Like Node: a Windows link target needs `\` separators (a relative
        // `../shared` never resolves), and a directory target gets a
        // directory link.
        let target = target.replace('/', "\\");
        if std::path::Path::new(_resolved).is_dir() {
            std::os::windows::fs::symlink_dir(&target, at)
        } else {
            std::os::windows::fs::symlink_file(&target, at)
        }
    }
}

/// Extract a GitHub tarball into `dest_dir` (created if needed). The first
/// path segment of every entry (GitHub's `<owner>-<repo>-<sha>/` folder) is
/// dropped; with `subdir`, only entries under that repo folder are written,
/// re-rooted at `dest_dir`. `cwd` stands for `process.cwd()`.
pub fn extract_github_tarball(
    gz: &[u8],
    dest_dir: &str,
    subdir: Option<&str>,
    cwd: &str,
) -> Result<TarExtractResult, String> {
    extract_tarball(gz, dest_dir, subdir, cwd, 1)
}

/// [`extract_github_tarball`] dropping the first `strip` path segments.
pub fn extract_tarball(
    gz: &[u8],
    dest_dir: &str,
    subdir: Option<&str>,
    cwd: &str,
    strip: usize,
) -> Result<TarExtractResult, String> {
    let tar = gunzip(gz)?;
    let subdir = normalize_repo_path(subdir.unwrap_or(""));
    let root = node_path::resolve(cwd, &[dest_dir]);
    mkdir_all(&root)?;
    let mut result = TarExtractResult::default();
    let mut symlinks: Vec<(String, String, String)> = Vec::new();
    let mut pax: HashMap<String, String> = HashMap::new();
    let mut long_name: Option<String> = None;
    let mut long_link: Option<String> = None;
    let mut offset = 0usize;

    while offset + BLOCK <= tar.len() {
        let header = &tar[offset..offset + BLOCK];
        if header.iter().all(|b| *b == 0) {
            break;
        }
        let size = read_octal(header, 124, 12);
        let type_byte = if header[156] == 0 { b'0' } else { header[156] };
        let data_start = offset + BLOCK;
        let data_len = size.map_or(0, |s| (s as usize).min(tar.len().saturating_sub(data_start)));
        let data = &tar[data_start.min(tar.len())..data_start.min(tar.len()) + data_len];
        // A size that is not a number ends the walk after this entry, as `NaN` did.
        offset = match size {
            Some(s) => {
                data_start.saturating_add((s as usize).div_ceil(BLOCK).saturating_mul(BLOCK))
            }
            None => usize::MAX - BLOCK,
        };

        match type_byte {
            b'x' => {
                pax = parse_pax(data);
                continue;
            }
            b'g' => continue,
            b'L' => {
                long_name = Some(read_string(data, 0, data.len()));
                continue;
            }
            b'K' => {
                long_link = Some(read_string(data, 0, data.len()));
                continue;
            }
            _ => {}
        }

        let prefix = read_string(header, 345, 155);
        let short_name = read_string(header, 0, 100);
        let full_name = pax.get("path").cloned().or(long_name.take()).unwrap_or_else(|| {
            if prefix.is_empty() {
                short_name.clone()
            } else {
                format!("{prefix}/{short_name}")
            }
        });
        let link_name = pax
            .get("linkpath")
            .cloned()
            .or(long_link.take())
            .unwrap_or_else(|| read_string(header, 157, 100));
        let mode = read_octal(header, 100, 8).unwrap_or(0);
        pax.clear();
        long_name = None;
        long_link = None;

        let full_name = full_name.replace('\\', "/");
        let stripped = full_name.split('/').skip(strip).collect::<Vec<_>>().join("/");
        if stripped.is_empty() {
            continue;
        }
        let Some(rel) = relative_entry_path(&stripped, &subdir) else {
            if stripped.split('/').any(|s| s == "..") {
                result.skipped.push(stripped);
            }
            continue;
        };
        let target = node_path::resolve(cwd, &[&root, &rel]);
        if !inside(cwd, &root, &target) {
            result.skipped.push(stripped);
            continue;
        }

        match type_byte {
            b'5' => mkdir_all(&target)?,
            b'0' | b'7' => {
                mkdir_all(&node_path::dirname(&target))?;
                write_file(&target, data, mode & 0o111 != 0)?;
                result.files += 1;
            }
            b'2' => symlinks.push((target, link_name, stripped)),
            _ => result.skipped.push(stripped),
        }
    }

    // Symlinks last, so a link can never redirect a later file write.
    for (at, target, name) in symlinks {
        let resolved = node_path::resolve(cwd, &[&node_path::dirname(&at), &target]);
        if node_path::is_absolute(&target) || !inside(cwd, &root, &resolved) {
            result.skipped.push(name);
            continue;
        }
        mkdir_all(&node_path::dirname(&at))?;
        if symlink(&target, &at, &resolved).is_err() {
            result.skipped.push(name); // e.g. Windows without symlink rights
        }
    }
    Ok(result)
}
