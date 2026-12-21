//! Node's `path` functions for this host's flavour (`path.posix` on Unix,
//! `path.win32` on Windows), so joined and resolved paths, and the messages
//! that quote them, read as they did in TypeScript. The working directory is
//! passed in rather than read, so callers can pass Node's `process.cwd()`.

use coc_base::workspace::{win32_normalize, win32_resolve_in, win32_split_root};

pub const SEP: char = if cfg!(windows) { '\\' } else { '/' };

fn is_sep(c: char) -> bool {
    c == '/' || (cfg!(windows) && c == '\\')
}

/// `path.isAbsolute`.
pub fn is_absolute(p: &str) -> bool {
    if cfg!(windows) {
        let (root, _) = win32_split_root(p);
        root.ends_with('\\')
    } else {
        p.starts_with('/')
    }
}

/// `path.posix.normalize`.
pub fn posix_normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".to_owned();
    }
    let absolute = p.starts_with('/');
    let trailing = p.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for segment in p.split('/') {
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
    if trailing && !body.is_empty() && body != "." {
        body.push('/');
    } else if trailing && body == "." {
        body = "./".to_owned();
    }
    if absolute {
        format!("/{body}")
    } else {
        body
    }
}

/// `path.normalize`.
pub fn normalize(p: &str) -> String {
    if cfg!(windows) {
        win32_normalize(p)
    } else {
        posix_normalize(p)
    }
}

/// `path.join(...parts)`.
pub fn join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|part| !part.is_empty()).collect();
    if joined.is_empty() {
        return ".".to_owned();
    }
    normalize(&joined.join(if cfg!(windows) { "\\" } else { "/" }))
}

/// `path.resolve(...parts)` with `cwd` standing for `process.cwd()`.
pub fn resolve(cwd: &str, parts: &[&str]) -> String {
    if cfg!(windows) {
        let (first, rest) = parts.split_first().map_or(("", &[][..]), |(f, r)| (*f, r));
        return win32_resolve_in(cwd, first, rest);
    }
    let mut resolved = String::new();
    for part in parts.iter().rev().copied().chain(std::iter::once(cwd)) {
        if part.is_empty() {
            continue;
        }
        resolved = if resolved.is_empty() { part.to_owned() } else { format!("{part}/{resolved}") };
        if part.starts_with('/') {
            break;
        }
    }
    let normalized = posix_normalize(&format!("/{}", resolved.trim_start_matches('/')));
    if normalized.len() > 1 {
        normalized.trim_end_matches('/').to_owned()
    } else {
        normalized
    }
}

/// Length of the root (`/`, `C:\`, `\\server\share\`) that `basename` and
/// `dirname` never cut into.
fn root_len(p: &str) -> usize {
    if cfg!(windows) {
        let (_, rest) = win32_split_root(p);
        p.len() - rest.len()
    } else {
        usize::from(p.starts_with('/'))
    }
}

/// `path.basename`.
pub fn basename(p: &str) -> String {
    let start = root_len(p);
    let body = p[start..].trim_end_matches(is_sep);
    match body.rfind(is_sep) {
        Some(i) => body[i + 1..].to_owned(),
        None => body.to_owned(),
    }
}

/// `path.dirname`.
pub fn dirname(p: &str) -> String {
    let start = root_len(p);
    if p.is_empty() {
        return ".".to_owned();
    }
    let body = p[start..].trim_end_matches(is_sep);
    match body.rfind(is_sep) {
        Some(i) => {
            let dir = body[..i].trim_end_matches(is_sep);
            if dir.is_empty() && start == 0 {
                p[..1].to_owned()
            } else {
                format!("{}{dir}", &p[..start])
            }
        }
        None if start > 0 => p[..start].to_owned(),
        None => ".".to_owned(),
    }
}

/// `path.relative(from, to)` with `cwd` standing for `process.cwd()`.
pub fn relative(cwd: &str, from: &str, to: &str) -> String {
    let from = resolve(cwd, &[from]);
    let to = resolve(cwd, &[to]);
    let same = |a: &str, b: &str| if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b };
    if same(&from, &to) {
        return String::new();
    }
    let split = |p: &str| -> Vec<String> {
        p.split(is_sep).filter(|s| !s.is_empty()).map(str::to_owned).collect()
    };
    let (a, b) = (split(&from), split(&to));
    if cfg!(windows) && !a.first().zip(b.first()).is_some_and(|(x, y)| same(x, y)) {
        return to;
    }
    let common = a.iter().zip(&b).take_while(|(x, y)| same(x, y)).count();
    let mut out: Vec<String> = vec!["..".to_owned(); a.len() - common];
    out.extend(b[common..].iter().cloned());
    out.join(if cfg!(windows) { "\\" } else { "/" })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn posix_paths_match_node() {
        assert_eq!(join(&["/a/b/", "x"]), "/a/b/x");
        assert_eq!(join(&["/a", "../b", "./c/"]), "/b/c/");
        assert_eq!(join(&["", ""]), ".");
        assert_eq!(join(&["a", ".."]), ".");
        assert_eq!(join(&["..", "a"]), "../a");
        assert_eq!(resolve("/cwd", &["x/../y/"]), "/cwd/y");
        assert_eq!(resolve("/cwd", &["/ws", "custom/"]), "/ws/custom");
        assert_eq!(resolve("/cwd", &["/"]), "/");
        assert_eq!(basename("/a/b/"), "b");
        assert_eq!(basename(""), "");
        assert_eq!(basename("/"), "");
        assert_eq!(dirname("skills/x/SKILL.md"), "skills/x");
        assert_eq!(dirname("SKILL.md"), ".");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname(""), ".");
        assert_eq!(dirname("/a/b/"), "/a");
        assert_eq!(relative("/c", "/r", "/r/x/y"), "x/y");
        assert_eq!(relative("/c", "/r/", "/o/z"), "../o/z");
        assert_eq!(normalize("./"), "./");
    }
}
