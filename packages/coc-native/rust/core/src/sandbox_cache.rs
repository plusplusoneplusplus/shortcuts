//! Stable identities for the sandbox shared clone cache.

use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Find bare clone directories, without following directory symlinks.
pub fn list_clones(root: &Path) -> io::Result<Vec<PathBuf>> {
    fn walk(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) -> io::Result<()> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => return Ok(()),
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let path = entry.path();
            if entry.file_name().to_string_lossy().ends_with(".git") && path.join("HEAD").exists() {
                found.push(path);
            } else if depth < 8 {
                walk(&path, depth + 1, found)?;
            }
        }
        Ok(())
    }

    let mut found = Vec::new();
    walk(root, 0, &mut found)?;
    Ok(found)
}

/// Sum regular file sizes, without following symlinks.
pub fn clone_bytes(root: &Path) -> io::Result<u64> {
    fn walk(dir: &Path, total: &mut u64) -> io::Result<()> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => return Ok(()),
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                walk(&entry.path(), total)?;
            } else if kind.is_file() {
                if let Ok(metadata) = entry.metadata() {
                    *total = total
                        .checked_add(metadata.len())
                        .ok_or_else(|| io::Error::other("sandbox clone size exceeds u64"))?;
                }
            }
        }
        Ok(())
    }

    let mut total = 0;
    walk(root, &mut total)?;
    Ok(total)
}

pub fn repo_key(host: &str, segments: &[String]) -> String {
    std::iter::once(host)
        .chain(segments.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join("/")
        .to_lowercase()
}

pub fn clone_slug(name: &str, key: &str) -> String {
    let mut slug = String::new();
    let mut replacing = false;
    for character in name.to_lowercase().chars() {
        if character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-' {
            slug.push(character);
            replacing = false;
        } else if !replacing {
            slug.push('-');
            replacing = true;
        }
    }

    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "repo" } else { slug };
    let slug: String = slug.chars().take(40).collect();
    let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    format!("{slug}-{}.git", &hash[..8])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn repo_key_joins_and_lowercases_all_parts() {
        assert_eq!(
            repo_key("GitHub.COM", &["Owner".into(), "Storage-XStore".into()]),
            "github.com/owner/storage-xstore"
        );
    }

    #[test]
    fn clone_slug_sanitizes_and_hashes_the_repo_key() {
        assert_eq!(
            clone_slug("Storage-XStore", "github.com/owner/storage-xstore"),
            "storage-xstore-103a3430.git"
        );
        assert_eq!(clone_slug("Böök / Repo", "x"), "b-k-repo-2d711642.git");
        assert_eq!(clone_slug("***", "x"), "repo-2d711642.git");
    }

    #[test]
    fn clone_slug_limits_only_the_name_component() {
        assert_eq!(clone_slug(&"a".repeat(45), "x"), format!("{}-2d711642.git", "a".repeat(40)));
    }

    #[test]
    fn scans_clones_and_counts_regular_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repos");
        let clone = root.join("host").join("owner").join("repo.git");
        fs::create_dir_all(clone.join("objects")).unwrap();
        fs::write(clone.join("HEAD"), "1234").unwrap();
        fs::write(clone.join("objects").join("data"), "123456").unwrap();
        fs::create_dir_all(root.join("incomplete.git")).unwrap();
        assert_eq!(list_clones(&root).unwrap(), vec![clone.clone()]);
        assert_eq!(clone_bytes(&clone).unwrap(), 10);
        assert!(list_clones(&root.join("missing")).unwrap().is_empty());
        assert_eq!(clone_bytes(&root.join("missing")).unwrap(), 0);
    }

    #[test]
    fn scan_respects_depth_limit() {
        let temp = tempfile::tempdir().unwrap();
        let mut depth_eight = temp.path().to_path_buf();
        for _ in 0..8 {
            depth_eight.push("dir");
        }
        let visible = depth_eight.join("visible.git");
        let hidden = depth_eight.join("deeper").join("hidden.git");
        fs::create_dir_all(&visible).unwrap();
        fs::create_dir_all(&hidden).unwrap();
        fs::write(visible.join("HEAD"), "").unwrap();
        fs::write(hidden.join("HEAD"), "").unwrap();
        assert_eq!(list_clones(temp.path()).unwrap(), vec![visible]);
    }

    #[cfg(unix)]
    #[test]
    fn skips_unreadable_directories() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let unreadable = temp.path().join("unreadable");
        let clone = temp.path().join("visible.git");
        fs::create_dir(&unreadable).unwrap();
        fs::create_dir(&clone).unwrap();
        fs::write(clone.join("HEAD"), "1234").unwrap();
        let original = fs::metadata(&unreadable).unwrap().permissions();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();

        let clones = list_clones(temp.path());
        let bytes = clone_bytes(temp.path());
        fs::set_permissions(&unreadable, original).unwrap();

        assert_eq!(clones.unwrap(), vec![clone]);
        assert_eq!(bytes.unwrap(), 4);
    }

    #[cfg(unix)]
    #[test]
    fn scans_do_not_follow_symlinks() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let outside = temp.path().join("outside.git");
        let root = temp.path().join("repos");
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::write(outside.join("HEAD"), "123").unwrap();
        symlink(&outside, root.join("linked.git")).unwrap();
        symlink(outside.join("HEAD"), root.join("linked-file")).unwrap();
        assert!(list_clones(&root).unwrap().is_empty());
        assert_eq!(clone_bytes(&root).unwrap(), 0);
    }
}
