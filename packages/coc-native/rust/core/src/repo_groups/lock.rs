//! One writer at a time for every project's files in a data directory.
//!
//! The Node server and `coc-server` both change `group.json` and the project
//! order, each by reading, changing and writing a whole file. The system locks
//! `<dataDir>/project-files.lock` for whoever holds it and frees it when that
//! process ends, so a crash leaves nothing behind. The file itself is empty
//! and stays.

use std::fs::{self, File};

use coc_base::workspace::node_path_join;

use super::GroupError;

const LOCK_FILE_NAME: &str = "project-files.lock";

/// The held lock; dropping it frees it.
#[derive(Debug)]
pub struct GroupLock(#[allow(dead_code)] File);

/// Waits for the lock. Blocks the thread.
pub fn lock(data_dir: &str) -> Result<GroupLock, GroupError> {
    fs::create_dir_all(data_dir).map_err(|e| GroupError::fs(&e, "mkdir", data_dir))?;
    let path = node_path_join(cfg!(windows), &[data_dir, LOCK_FILE_NAME]);
    let file = File::options().write(true).create(true).truncate(false).open(&path);
    let file = file.map_err(|e| GroupError::fs(&e, "open", &path))?;
    file.lock().map_err(|e| GroupError::fs(&e, "lock", &path))?;
    Ok(GroupLock(file))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a_second_writer_waits_for_the_first() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data").to_string_lossy().into_owned();
        let held = lock(&data_dir).unwrap();
        let (send, got) = mpsc::channel();
        let other = data_dir.clone();
        let waiting = std::thread::spawn(move || {
            let held = lock(&other).unwrap();
            send.send(()).unwrap();
            held
        });
        assert!(got.recv_timeout(Duration::from_millis(100)).is_err());
        drop(held);
        got.recv_timeout(Duration::from_secs(10)).unwrap();
        drop(waiting.join().unwrap());
        lock(&data_dir).unwrap();
    }

    #[test]
    fn a_folder_that_cannot_be_made_is_an_error() {
        let file = tempfile::NamedTempFile::new().unwrap();
        assert!(matches!(lock(&file.path().to_string_lossy()), Err(GroupError::Fs { .. })));
    }
}
