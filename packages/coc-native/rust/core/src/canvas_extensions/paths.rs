//! Node's `path` helpers for an explicit flavour, so Windows results can be
//! produced and tested on any host.

use coc_base::workspace::{node_path_join, win32_resolve_in, win32_split_root};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flavor {
    Posix,
    Win32,
}

impl Flavor {
    /// The flavour Node's `path` has on this host.
    pub fn host() -> Flavor {
        if cfg!(windows) {
            Flavor::Win32
        } else {
            Flavor::Posix
        }
    }

    pub fn is_win32(self) -> bool {
        self == Flavor::Win32
    }

    fn is_sep(self, c: char) -> bool {
        c == '/' || (self.is_win32() && c == '\\')
    }
}

/// `path.join(...parts)`.
pub fn join(flavor: Flavor, parts: &[&str]) -> String {
    node_path_join(flavor.is_win32(), parts)
}

/// `path.isAbsolute(p)`.
pub fn is_absolute(flavor: Flavor, p: &str) -> bool {
    match flavor {
        Flavor::Win32 => {
            let b = p.as_bytes();
            let sep = |c: u8| c == b'/' || c == b'\\';
            b.first().is_some_and(|c| sep(*c))
                || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && sep(b[2]))
        }
        Flavor::Posix => p.starts_with('/'),
    }
}

/// `path.resolve(p)` with `cwd` standing for `process.cwd()`.
pub fn resolve(flavor: Flavor, cwd: &str, p: &str) -> String {
    match flavor {
        Flavor::Win32 => win32_resolve_in(cwd, p, &[]),
        Flavor::Posix => {
            let joined = if p.starts_with('/') { p.to_owned() } else { format!("{cwd}/{p}") };
            let mut parts: Vec<&str> = Vec::new();
            for segment in joined.split('/') {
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
    }
}

fn root_len(flavor: Flavor, p: &str) -> usize {
    match flavor {
        Flavor::Win32 => {
            let (_, rest) = win32_split_root(p);
            p.len() - rest.len()
        }
        Flavor::Posix => usize::from(p.starts_with('/')),
    }
}

/// `path.basename(p)`.
pub fn basename(flavor: Flavor, p: &str) -> String {
    let body = p[root_len(flavor, p)..].trim_end_matches(|c| flavor.is_sep(c));
    match body.rfind(|c| flavor.is_sep(c)) {
        Some(i) => body[i + 1..].to_owned(),
        None => body.to_owned(),
    }
}

/// `path.dirname(p)`.
pub fn dirname(flavor: Flavor, p: &str) -> String {
    if p.is_empty() {
        return ".".to_owned();
    }
    let start = root_len(flavor, p);
    let body = p[start..].trim_end_matches(|c| flavor.is_sep(c));
    match body.rfind(|c| flavor.is_sep(c)) {
        Some(i) => {
            let dir = body[..i].trim_end_matches(|c| flavor.is_sep(c));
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

/// `process.cwd()`.
pub fn process_cwd() -> String {
    std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into())
}
