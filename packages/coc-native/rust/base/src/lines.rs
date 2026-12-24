//! The log lines of the crates below `coc-server`: to stderr, and to whoever
//! keeps the process's log.

use std::sync::OnceLock;

static KEEPER: OnceLock<fn(&str)> = OnceLock::new();

/// Also give every line from now on to `keep`. The first keeper stays.
pub fn keep_with(keep: fn(&str)) {
    let _ = KEEPER.set(keep);
}

/// Write one line.
pub fn line(line: &str) {
    eprintln!("{line}");
    if let Some(keep) = KEEPER.get() {
        keep(line);
    }
}
