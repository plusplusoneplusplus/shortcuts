//! The server's workspace folders: a project's shared files
//! (`project_files`), the My Work notes (`my_work`) and the folder picker,
//! trusted file reads and repo discovery (`server_fs`). Was the matching
//! files of coc's `server/workspaces`.

pub mod my_work;
pub mod project_files;
pub mod server_fs;

use std::io;

use crate::forge_skills::node_fs;
use crate::ralph::json::Js;

/// Why an operation failed; `kind` picks the error class the wrapper throws.
#[derive(Clone, Debug, PartialEq)]
pub struct OpError {
    /// `path` and `missing` (project files), `server` (with an HTTP `status`),
    /// `discover`, `fs` (a Node `fs` error, with its `code`) or `error`.
    pub kind: &'static str,
    pub message: String,
    pub code: Option<&'static str>,
    pub status: Option<u16>,
}

impl OpError {
    pub fn new(kind: &'static str, message: impl Into<String>) -> OpError {
        OpError { kind, message: message.into(), code: None, status: None }
    }

    /// Node's error for `syscall` on `path` (and `dest`).
    pub(crate) fn fs(error: &io::Error, syscall: &str, path: &str, dest: Option<&str>) -> OpError {
        OpError {
            kind: "fs",
            message: node_fs::node_error(error, syscall, Some(path), dest),
            code: node_fs::uv_code(error).map(|(code, _)| code),
            status: None,
        }
    }

    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("kind", Js::str(self.kind)),
            ("message", Js::str(&self.message)),
            ("code", Js::opt_str(self.code)),
            ("status", Js::opt_num(self.status.map(f64::from))),
        ])
    }
}

pub type Outcome = Result<Js, OpError>;

/// `fs.mkdirSync(dir, { recursive: true })`.
pub(crate) fn make_dir(dir: &str) -> Result<(), OpError> {
    std::fs::create_dir_all(dir).map_err(|e| OpError::fs(&e, "mkdir", dir, None))
}

pub(crate) fn write_file(path: &str, data: &[u8]) -> Result<(), OpError> {
    std::fs::write(path, data).map_err(|e| OpError::fs(&e, "open", path, None))
}

pub(crate) fn join(base: &str, parts: &[&str]) -> String {
    let all: Vec<&str> = std::iter::once(base).chain(parts.iter().copied()).collect();
    coc_base::workspace::node_path_join(cfg!(windows), &all)
}

/// Creates a virtual workspace's root folder. `seed_my_work` also writes the
/// My Work default notes on first use, and answers whether it did.
pub fn ensure_root(root: &str, seed_my_work: bool) -> Result<bool, OpError> {
    if seed_my_work {
        my_work::seed_default_notes(root)
    } else {
        make_dir(root).map(|()| false)
    }
}
