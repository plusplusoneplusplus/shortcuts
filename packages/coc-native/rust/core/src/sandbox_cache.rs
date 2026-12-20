//! Stable identities for the sandbox shared clone cache.

use sha2::{Digest, Sha256};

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
}
