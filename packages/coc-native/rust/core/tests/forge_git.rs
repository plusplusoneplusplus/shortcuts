use coc_native_core::forge_git::*;

#[test]
fn version_and_conflict_checks() {
    assert_eq!(parse_git_version("git version 2.43.0"), Some([2.0, 43.0]));
    assert_eq!(parse_git_version("git version 2.39.5 (Apple Git-154)"), Some([2.0, 39.0]));
    assert_eq!(parse_git_version("no digits"), None);
    assert!(is_merge_tree_conflict("git merge-tree failed:  \n"));
    assert!(!is_merge_tree_conflict("git merge-tree failed: fatal: bad"));
}

#[test]
fn push_noise_is_removed_and_failures_kept() {
    let text = "Enumerating objects: 5, done.\r\nremote: \r\nremote: Create a pull request for 'x' on GitHub by visiting:\nremote:      https://github.com/a/b/pull/new/x\nTo github.com:a/b\n ! [rejected]        x -> x (fetch first)\nerror: failed to push some refs";
    assert_eq!(
        push_failure_detail(text),
        "! [rejected]        x -> x (fetch first)\nerror: failed to push some refs"
    );
    assert_eq!(push_failure_detail("To origin\n* [new branch] a -> a"), "");
}

#[test]
fn push_up_to_date_matches_any_whole_line() {
    assert!(is_push_up_to_date("x\nEverything up-to-date \ny"));
    assert!(!is_push_up_to_date("Everything up-to-date now"));
}

#[test]
fn symref_branch() {
    assert_eq!(
        parse_symref_default_branch("ref: refs/heads/trunk\tHEAD\nabc\tHEAD"),
        Some("trunk".into())
    );
    assert_eq!(parse_symref_default_branch("abc\tHEAD"), None);
}

#[test]
fn tokens_and_config_values() {
    assert_eq!(split_whitespace_tokens(" a\tb\nc  "), vec!["a", "b", "c"]);
    assert_eq!(parse_config_values(" x \r\n\r\ny\n"), vec!["x", "y"]);
}

#[test]
fn behind_ahead_counts() {
    assert_eq!(parse_behind_ahead("3\t5\n"), [3.0, 5.0]);
    assert_eq!(parse_behind_ahead(""), [0.0, 0.0]);
    assert_eq!(parse_behind_ahead("2"), [2.0, 0.0]);
    assert_eq!(parse_behind_ahead("x 7"), [0.0, 7.0]);
}

#[test]
fn commit_hash_validation() {
    assert!(is_valid_commit_hash("abcd"));
    assert!(is_valid_commit_hash(&"A".repeat(40)));
    assert!(!is_valid_commit_hash("abc"));
    assert!(!is_valid_commit_hash(&"a".repeat(41)));
    assert!(!is_valid_commit_hash("abcg"));
    assert!(!is_valid_commit_hash("abcd\n"));
}

#[test]
fn conflict_messages_and_name_lists() {
    assert!(is_cherry_pick_conflict("error: could not apply\nCONFLICT (content)"));
    assert!(is_cherry_pick_conflict("Merge Conflict"));
    assert!(!is_cherry_pick_conflict("fatal: bad revision"));
    assert!(is_am_conflict("Patch failed at 0001"));
    assert!(is_am_conflict("When you have resolved this problem, run \"git am --continue\"."));
    assert!(!is_am_conflict("fatal: not a repo"));
    assert_eq!(parse_name_list("\n a.ts\n\nb.ts\r\n"), vec!["a.ts", "b.ts"]);
    assert!(parse_name_list("  \n").is_empty());
}
