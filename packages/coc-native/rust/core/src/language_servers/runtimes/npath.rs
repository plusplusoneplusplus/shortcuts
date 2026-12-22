//! Node's `path` module for one flavour (`path.posix` or `path.win32`), so
//! the adapters answer as the TypeScript did on either host and a golden
//! recorded on one machine replays on every other.

use coc_base::workspace::{node_path_join, win32_normalize};

use crate::language_servers::uri_mapping::{self, PathFlavor};

/// One `path` flavour plus the working directory `resolve` falls back to.
#[derive(Clone, Copy, Debug)]
pub struct NodePath<'a> {
    pub win32: bool,
    pub cwd: &'a str,
}

impl<'a> NodePath<'a> {
    pub fn new(win32: bool, cwd: &'a str) -> Self {
        Self { win32, cwd }
    }

    fn flavor(&self) -> PathFlavor<'a> {
        PathFlavor { win32: self.win32, cwd: self.cwd }
    }

    /// `path.sep`.
    pub fn sep(&self) -> &'static str {
        if self.win32 {
            "\\"
        } else {
            "/"
        }
    }

    /// `path.delimiter`.
    pub fn delimiter(&self) -> &'static str {
        if self.win32 {
            ";"
        } else {
            ":"
        }
    }

    fn is_sep(&self, byte: u8) -> bool {
        byte == b'/' || (self.win32 && byte == b'\\')
    }

    /// `path.join(...parts)`.
    pub fn join(&self, parts: &[&str]) -> String {
        node_path_join(self.win32, parts)
    }

    /// `path.resolve(...parts)`.
    pub fn resolve(&self, parts: &[&str]) -> String {
        uri_mapping::resolve(self.flavor(), parts)
    }

    /// `path.relative(from, to)`.
    pub fn relative(&self, from: &str, to: &str) -> String {
        uri_mapping::relative(self.flavor(), from, to)
    }

    /// `path.isAbsolute(p)`.
    pub fn is_absolute(&self, p: &str) -> bool {
        uri_mapping::is_absolute(self.flavor(), p)
    }

    /// `path.normalize(p)`.
    pub fn normalize(&self, p: &str) -> String {
        if self.win32 {
            win32_normalize(p)
        } else if p.is_empty() {
            ".".to_owned()
        } else {
            // `join` of one part is `normalize` for a non-empty part.
            node_path_join(false, &[p])
        }
    }

    /// Where the last path component may start: after a drive (`C:`) on
    /// win32, otherwise 0.
    fn component_floor(&self, b: &[u8]) -> usize {
        if self.win32 && b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            2
        } else {
            0
        }
    }

    /// `path.dirname(p)`, Node's own algorithm.
    pub fn dirname(&self, p: &str) -> String {
        let b = p.as_bytes();
        let len = b.len();
        if len == 0 {
            return ".".to_owned();
        }
        if !self.win32 {
            let has_root = b[0] == b'/';
            let mut end: Option<usize> = None;
            let mut matched_slash = true;
            let mut i = len - 1;
            while i >= 1 {
                if b[i] == b'/' {
                    if !matched_slash {
                        end = Some(i);
                        break;
                    }
                } else {
                    matched_slash = false;
                }
                i -= 1;
            }
            return match end {
                None => (if has_root { "/" } else { "." }).to_owned(),
                Some(1) if has_root => "//".to_owned(),
                Some(end) => p[..end].to_owned(),
            };
        }
        let mut root_end: Option<usize> = None;
        let mut offset = 0;
        if len == 1 {
            return if self.is_sep(b[0]) { p.to_owned() } else { ".".to_owned() };
        }
        if self.is_sep(b[0]) {
            root_end = Some(1);
            offset = 1;
            if self.is_sep(b[1]) {
                let mut j = 2;
                let mut last = j;
                while j < len && !self.is_sep(b[j]) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && self.is_sep(b[j]) {
                        j += 1;
                    }
                    if j < len && j != last {
                        last = j;
                        while j < len && !self.is_sep(b[j]) {
                            j += 1;
                        }
                        if j == len {
                            return p.to_owned();
                        }
                        if j != last {
                            root_end = Some(j + 1);
                            offset = j + 1;
                        }
                    }
                }
            }
        } else if b[0].is_ascii_alphabetic() && b[1] == b':' {
            let end = if len > 2 && self.is_sep(b[2]) { 3 } else { 2 };
            root_end = Some(end);
            offset = end;
        }
        let mut end: Option<usize> = None;
        let mut matched_slash = true;
        let mut i = len;
        while i > offset {
            i -= 1;
            if self.is_sep(b[i]) {
                if !matched_slash {
                    end = Some(i);
                    break;
                }
            } else {
                matched_slash = false;
            }
        }
        match end.or(root_end) {
            None => ".".to_owned(),
            Some(end) => p[..end].to_owned(),
        }
    }

    /// `path.basename(p)`.
    pub fn basename(&self, p: &str) -> String {
        let b = p.as_bytes();
        let floor = self.component_floor(b);
        let mut start = floor;
        let mut end: Option<usize> = None;
        let mut matched_slash = true;
        let mut i = b.len();
        while i > floor {
            i -= 1;
            if self.is_sep(b[i]) {
                if !matched_slash {
                    start = i + 1;
                    break;
                }
            } else if end.is_none() {
                matched_slash = false;
                end = Some(i + 1);
            }
        }
        match end {
            None => String::new(),
            Some(end) => p[start..end].to_owned(),
        }
    }

    /// `path.extname(p)`.
    pub fn extname(&self, p: &str) -> String {
        let b = p.as_bytes();
        let floor = self.component_floor(b);
        let mut start_dot: Option<usize> = None;
        let mut start_part = floor;
        let mut end: Option<usize> = None;
        let mut matched_slash = true;
        let mut pre_dot_state = 0;
        let mut i = b.len();
        while i > floor {
            i -= 1;
            let code = b[i];
            if self.is_sep(code) {
                if !matched_slash {
                    start_part = i + 1;
                    break;
                }
                continue;
            }
            if end.is_none() {
                matched_slash = false;
                end = Some(i + 1);
            }
            if code == b'.' {
                if start_dot.is_none() {
                    start_dot = Some(i);
                } else if pre_dot_state != 1 {
                    pre_dot_state = 1;
                }
            } else if start_dot.is_some() {
                pre_dot_state = -1;
            }
        }
        match (start_dot, end) {
            (Some(dot), Some(end))
                if pre_dot_state != 0
                    && !(pre_dot_state == 1 && dot == end - 1 && dot == start_part + 1) =>
            {
                p[dot..end].to_owned()
            }
            _ => String::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::NodePath;

    #[test]
    fn dirname_basename_extname_follow_node() {
        let posix = NodePath::new(false, "/cwd");
        assert_eq!(posix.dirname("/a/b/"), "/a");
        assert_eq!(posix.dirname("/a"), "/");
        assert_eq!(posix.dirname("//a"), "//");
        assert_eq!(posix.dirname("a"), ".");
        assert_eq!(posix.basename("/a/b.txt/"), "b.txt");
        assert_eq!(posix.extname("/a/.bashrc"), "");
        assert_eq!(posix.extname("a.b.c"), ".c");
        assert_eq!(posix.extname("a."), ".");
        let win = NodePath::new(true, "C:\\cwd");
        assert_eq!(win.dirname("C:\\a\\b"), "C:\\a");
        assert_eq!(win.dirname("C:\\a"), "C:\\");
        assert_eq!(win.dirname("C:\\"), "C:\\");
        assert_eq!(win.dirname("C:a"), "C:");
        assert_eq!(win.dirname("\\\\server\\share\\x"), "\\\\server\\share\\");
        assert_eq!(win.dirname("\\\\server\\share"), "\\\\server\\share");
        assert_eq!(win.basename("C:\\x\\npm.cmd"), "npm.cmd");
        assert_eq!(win.basename("C:"), "");
        assert_eq!(win.extname("C:\\x\\npm.CMD"), ".CMD");
    }
}
