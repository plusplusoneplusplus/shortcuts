//! Writing a program that is started at once, as tests do with stand-ins.
//!
//! On Unix a file another process still holds open for writing cannot be
//! started: `exec` fails with ETXTBSY ("Text file busy"). Writing the program
//! here and starting it right away races with every other thread that starts
//! a process: a fork in between inherits the write descriptor until its child
//! execs, so the start fails now and then. [`write_program`] lets a child
//! process (`cp`) write the program, so no thread here ever holds it open.

use std::io;
use std::path::Path;

/// Write `contents` to `path` as a program anyone may run (mode 0755 on Unix),
/// ready to be started as soon as this returns. On Windows a plain write.
pub fn write_program(path: &Path, contents: impl AsRef<[u8]>) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Held open here, but only ever read: it is never started.
        let mut source = path.as_os_str().to_owned();
        source.push(format!(".source-{}", std::process::id()));
        let source = std::path::PathBuf::from(source);
        std::fs::write(&source, contents)?;
        let copied = std::process::Command::new("cp").arg(&source).arg(path).status();
        let _ = std::fs::remove_file(&source);
        let status = copied?;
        if !status.success() {
            return Err(io::Error::other(format!("cp to {} failed: {status}", path.display())));
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, contents)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_written_program_starts_at_once() {
        let dir = std::env::temp_dir().join(format!("coc-base-programs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let program = dir.join(if cfg!(windows) { "hello.cmd" } else { "hello" });
        let text = if cfg!(windows) { "@echo hello\r\n" } else { "#!/bin/sh\necho hello\n" };
        write_program(&program, text).unwrap();
        let out = std::process::Command::new(&program).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hello");
        // Only the program is left beside it.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        // A second write replaces it.
        write_program(&program, text.replace("hello", "again")).unwrap();
        let out = std::process::Command::new(&program).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "again");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
#[cfg(all(test, unix))]
mod busy {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    /// With threads starting processes all the time, a program written with
    /// `fs::write` failed to start with ETXTBSY 8 times in 300 (Dec 26); one
    /// from `write_program` must never.
    #[test]
    fn a_program_starts_while_other_threads_start_processes() {
        let stop = Arc::new(AtomicBool::new(false));
        let forkers: Vec<_> = (0..4)
            .map(|_| {
                let stop = Arc::clone(&stop);
                std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        let _ = std::process::Command::new("true").status();
                    }
                })
            })
            .collect();
        let dir = std::env::temp_dir().join(format!("coc-base-busy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let started = (0..200).try_for_each(|i| {
            let program = dir.join(format!("p{i}"));
            write_program(&program, "#!/bin/sh\nexit 0\n").unwrap();
            std::process::Command::new(&program).status().map(|_| ())
        });
        stop.store(true, Ordering::Relaxed);
        for forker in forkers {
            forker.join().unwrap();
        }
        std::fs::remove_dir_all(&dir).unwrap();
        started.unwrap();
    }
}
