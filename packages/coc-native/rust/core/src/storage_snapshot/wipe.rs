//! The deletions a wipe performs, reported the way the domains reported them:
//! one `<prefix><path>: <Node error message>` per failure, the rest carried on.

use super::fs::{remove_all, unlink, unlink_missing_ok};

/// `fs.unlinkSync` each file.
pub fn delete_files(files: &[String], prefix: &str) -> Vec<String> {
    files
        .iter()
        .filter_map(|file| unlink(file).err().map(|e| format!("{prefix}{file}: {e}")))
        .collect()
}

/// `fs.unlinkSync` each file, a file that is already gone not counting as a
/// failure; failures read `<prefix><message>` (no path).
pub fn delete_files_missing_ok(files: &[String], prefix: &str) -> Vec<String> {
    files
        .iter()
        .filter_map(|file| unlink_missing_ok(file).err().map(|e| format!("{prefix}{e}")))
        .collect()
}

/// `fs.rmSync(dir, { recursive: true, force: true })` each directory.
pub fn delete_directories(dirs: &[String], prefix: &str) -> Vec<String> {
    dirs.iter()
        .filter_map(|dir| remove_all(dir).err().map(|e| format!("{prefix}{dir}: {e}")))
        .collect()
}

/// `fs.unlinkSync(file)`'s Node error message, if it failed.
pub fn delete_file(file: &str) -> Option<String> {
    unlink(file).err()
}
