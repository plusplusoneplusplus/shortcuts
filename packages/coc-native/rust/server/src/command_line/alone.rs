//! What coc-server finds by itself when it is the `coc` command, with no script
//! to tell it: coc's files, its version, the bundled skills and the width of
//! the terminal.
//!
//! It is `coc` when it is started under that name, by a link or as a copy, or
//! as `coc-server coc -- <words>`. coc's files are those of the repository or
//! the `node_modules` folder it is in, those of the server archive it is at the
//! top of, or what `COC_SERVER_ENTRY` names.

use std::ffi::OsStr;
use std::path::Path;

use super::Script;
use crate::own_answers::Build;
use crate::own_start::coc_dist;
use crate::{cli, start_chores};

/// Whether `program`, this process's own name, is `coc`.
pub fn is_coc(program: Option<&OsStr>) -> bool {
    program.map(Path::new).and_then(Path::file_stem).is_some_and(|name| name == "coc")
}

pub fn script() -> Result<Script, String> {
    let mut script = Script {
        alone: true,
        stdout_columns: columns(Stream::Out),
        stderr_columns: columns(Stream::Err),
        ..Script::default()
    };
    // Without coc's files only what needs them fails.
    let Some(entry) = cli::entry(None) else {
        return Ok(Script { version: "dev".into(), ..script });
    };
    script.archive = cli::is_without_script(&entry);
    let dist = coc_dist(&coc_base::paths::real_entry(&entry));
    script.version = Build::read(&dist)?.version;
    if let Some(shipped) = start_chores::shipped(&dist) {
        script.bundled_skills = shipped.join("bundled-skills").to_string_lossy().into_owned();
    }
    Ok(script)
}

#[derive(Clone, Copy)]
enum Stream {
    Out,
    Err,
}

/// How wide the terminal is that `stream` writes to; none when it is not one.
#[cfg(unix)]
fn columns(stream: Stream) -> Option<usize> {
    let stream = match stream {
        Stream::Out => libc::STDOUT_FILENO,
        Stream::Err => libc::STDERR_FILENO,
    };
    // SAFETY: all zeros is a valid `winsize`, and the call only writes to it.
    let (known, size) = unsafe {
        let mut size: libc::winsize = std::mem::zeroed();
        (libc::ioctl(stream, libc::TIOCGWINSZ, &mut size) == 0, size)
    };
    (known && size.ws_col > 0).then_some(size.ws_col.into())
}

/// How wide the terminal is that `stream` writes to; none when it is not one.
#[cfg(windows)]
fn columns(stream: Stream) -> Option<usize> {
    use std::os::windows::io::{AsRawHandle, RawHandle};

    /// `CONSOLE_SCREEN_BUFFER_INFO`: buffer size, cursor, attributes, then the
    /// window as left, top, right and bottom, and its largest size.
    type Info = [i16; 11];
    #[link(name = "kernel32")]
    extern "system" {
        fn GetConsoleScreenBufferInfo(console: RawHandle, info: *mut Info) -> i32;
    }
    let console = match stream {
        Stream::Out => std::io::stdout().as_raw_handle(),
        Stream::Err => std::io::stderr().as_raw_handle(),
    };
    let mut info: Info = [0; 11];
    // SAFETY: `info` has the size and alignment of the struct it is filled as.
    let known = unsafe { GetConsoleScreenBufferInfo(console, &mut info) } != 0;
    let (left, right) = (info[5], info[7]);
    known.then(|| usize::try_from(i32::from(right) - i32::from(left) + 1).ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_coc_by_its_name_only() {
        for name in ["coc", "/usr/local/bin/coc", "./coc", "coc.exe"] {
            assert!(is_coc(Some(name.as_ref())), "{name}");
        }
        for name in ["coc-server", "/x/coc/coc-server.linux-x64-gnu", "coc-server.win32.exe", ""] {
            assert!(!is_coc(Some(name.as_ref())), "{name}");
        }
        assert!(!is_coc(None));
    }
}
