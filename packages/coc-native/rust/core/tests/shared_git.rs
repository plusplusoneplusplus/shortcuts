use coc_native_core::shared_git::*;

#[test]
fn canonical_origins_preserve_persisted_scopes() {
    for remote in [
        "git@github.com:Owner/Repo.git",
        "https://user:pass@github.com/owner/repo.git/",
        "ssh://git@github.com/owner/repo",
    ] {
        let identity = resolve_canonical_origin(Some(remote), Some("ws-1")).unwrap();
        assert_eq!(identity.origin_id, "gh_owner_repo");
        assert_eq!(identity.normalized_remote_url.as_deref(), Some("github.com/owner/repo"));
    }
    for remote in [
        "https://dev.azure.com/org/project/_git/repo",
        "git@ssh.dev.azure.com:v3/org/project/other",
        "https://org.visualstudio.com/DefaultCollection/project/_git/repo",
    ] {
        assert_eq!(
            resolve_canonical_origin(Some(remote), None).unwrap().origin_id,
            "ado_org_project"
        );
    }
    assert_eq!(resolve_canonical_origin(None, Some(" my_ws ")).unwrap().origin_id, "local_my_uws");
    assert!(resolve_canonical_origin(None, None).is_err());
}

#[test]
fn segment_decoding_is_strict_and_separator_safe() {
    for (repo, encoded) in [
        ("a_b", "a_ub"),
        ("caf%C3%A9", "caf_xc3_xa9"),
        ("re%zzpo", "re_x25zzpo"),
        ("%E9", "_x25e9"),
        ("%2520", ""),
    ] {
        let identity =
            resolve_canonical_origin(Some(&format!("https://github.com/owner/{repo}")), None)
                .unwrap();
        assert_eq!(identity.origin_id, format!("gh_owner_{encoded}"));
    }
}

#[test]
fn hash_normalization_keeps_protocol_and_exact_slash_rules() {
    assert_eq!(
        normalize_remote_url_for_hash("HTTPS://user:pass@GitHub.com/Owner/Repo.git/"),
        "https://github.com/owner/repo"
    );
    assert_eq!(
        normalize_remote_url_for_hash("git@github.com:owner/repo.git"),
        "git@github.com:owner/repo"
    );
    assert_eq!(normalize_remote_url_for_hash("https://host/repo///"), "https://host/repo/");
    assert_ne!(compute_remote_hash("https://host/repo"), compute_remote_hash("git@host:repo"));
}

#[test]
fn known_origins_beat_name_fallbacks() {
    let left = resolve_repo_identity(Some("https://host/team/repo.git"), None, None);
    let same = resolve_repo_identity(Some("git@HOST:TEAM/REPO.git"), None, None);
    let other = resolve_repo_identity(Some("https://host/other/repo"), None, None);
    let local = resolve_repo_identity(None, None, Some(r"C:\work\Repo.git\"));
    assert!(is_same_repo_clone(&left, &same));
    assert!(!is_same_repo_clone(&left, &other));
    assert!(is_same_repo_clone(&left, &local));
    assert!(!is_same_repo_clone(&left, &resolve_repo_identity(None, None, None)));
}
