use super::*;

fn facts() -> RequestFacts {
    RequestFacts {
        load_default_mcp: true,
        coc_home: "/home/u/.coc".into(),
        temp_dir: "/tmp".into(),
        ..RequestFacts::default()
    }
}

fn dirs(list: &[&str]) -> Option<Vec<String>> {
    Some(list.iter().map(|d| d.to_string()).collect())
}

#[test]
fn plain_request_sets_nothing_extra() {
    let plan = plan_session(&facts());
    assert_eq!(
        plan,
        SessionPlan {
            set_model_after_create: false,
            streaming: false,
            instruction_directories: None,
            allow_paths: vec![],
            sandbox: None,
            isolate_plugins: false,
            load_mcp: true,
        }
    );
}

#[test]
fn model_with_effort_is_set_after_create() {
    let both = RequestFacts { has_model: true, has_reasoning_effort: true, ..facts() };
    assert!(plan_session(&both).set_model_after_create);
    let model_only = RequestFacts { has_model: true, ..facts() };
    assert!(!plan_session(&model_only).set_model_after_create);
    let effort_only = RequestFacts { has_reasoning_effort: true, ..facts() };
    assert!(!plan_session(&effort_only).set_model_after_create);
}

#[test]
fn streaming_follows_the_flag_or_a_chunk_callback() {
    assert!(plan_session(&RequestFacts { streaming: true, ..facts() }).streaming);
    assert!(plan_session(&RequestFacts { has_chunk_callback: true, ..facts() }).streaming);
}

#[test]
fn writable_roots_are_allowed_without_a_sandbox() {
    let plan = plan_session(&RequestFacts {
        additional_directories: dirs(&["/a", "/b", "/a"]),
        ..facts()
    });
    assert_eq!(plan.allow_paths, ["/a", "/b"]);
    assert_eq!(plan.instruction_directories, dirs(&["/a", "/b"]));
    assert_eq!(plan.sandbox, None);
}

#[test]
fn read_only_roots_switch_on_the_sandbox() {
    let plan = plan_session(&RequestFacts {
        additional_directories: dirs(&["/w"]),
        read_only_directories: dirs(&["/r", "/w"]),
        ..facts()
    });
    assert_eq!(plan.allow_paths, ["/w", "/r"], "deduplicated in order");
    assert_eq!(
        plan.sandbox,
        Some(SandboxPolicy {
            readwrite_paths: vec!["/w".into(), "/home/u/.coc".into(), "/tmp".into()],
            readonly_paths: vec!["/r".into(), "/w".into()],
        })
    );
}

#[test]
fn empty_root_lists_still_send_empty_instruction_directories() {
    let plan = plan_session(&RequestFacts {
        additional_directories: dirs(&[]),
        read_only_directories: dirs(&[]),
        ..facts()
    });
    assert_eq!(plan.instruction_directories, Some(vec![]));
    assert!(plan.allow_paths.is_empty());
    assert_eq!(plan.sandbox, None);
}

#[test]
fn plugin_isolation_and_mcp_loading() {
    assert!(
        plan_session(&RequestFacts { has_plugin_directories: true, ..facts() }).isolate_plugins
    );
    let no_mcp = RequestFacts { load_default_mcp: false, ..facts() };
    assert!(!plan_session(&no_mcp).load_mcp);
    assert!(plan_session(&RequestFacts { has_explicit_mcp: true, ..no_mcp }).load_mcp);
}

#[test]
fn mcp_servers_choice_cases() {
    assert_eq!(mcp_servers_choice(2, false), McpServersChoice::Use);
    assert_eq!(mcp_servers_choice(2, true), McpServersChoice::Use);
    assert_eq!(mcp_servers_choice(0, true), McpServersChoice::Disable);
    assert_eq!(mcp_servers_choice(0, false), McpServersChoice::Omit);
}

#[test]
fn long_turns_stream() {
    assert!(!uses_streaming(false, false, 120_000.0));
    assert!(uses_streaming(false, false, 120_001.0));
    assert!(uses_streaming(true, false, 0.0));
    assert!(uses_streaming(false, true, 0.0));
    assert!(!uses_streaming(false, false, f64::NAN));
}

#[test]
fn permission_routes() {
    assert_eq!(permission_route(true, true, true), PermissionRoute::ApproveOnce);
    assert_eq!(permission_route(false, true, true), PermissionRoute::Reject);
    assert_eq!(permission_route(false, false, true), PermissionRoute::Handler);
    assert_eq!(permission_route(false, true, false), PermissionRoute::Handler);
}

#[test]
fn oauth_probe_picks_unrouted_remote_servers() {
    let server = |name: &str, kind: Option<&str>, routed| McpServerFacts {
        name: name.into(),
        kind: kind.map(str::to_owned),
        routed,
    };
    let servers = [
        server("local", None, false),
        server("stdio", Some("stdio"), false),
        server("web", Some("http"), false),
        server("events", Some("sse"), false),
        server("owned", Some("http"), true),
    ];
    assert_eq!(oauth_probe_servers(&servers), ["web", "events"]);
}

#[test]
fn model_unavailable_errors() {
    assert!(is_model_unavailable_error(r#"Model "gpt-9" is not available"#));
    assert!(is_model_unavailable_error(r#"Error: model "x" IS NOT AVAILABLE for this account"#));
    assert!(is_model_unavailable_error(r#"Model "" x Model "y" is not available"#), "later match");
    assert!(!is_model_unavailable_error(r#"Model "" is not available"#), "empty name");
    assert!(!is_model_unavailable_error("Model gpt-9 is not available"));
    assert!(!is_model_unavailable_error(r#"Model "a"b" is not available"#));
    assert!(!is_model_unavailable_error("rate limited"));
}

#[test]
fn a_lost_cli_default_moves_later_turns_to_auto() {
    let mut fallback = ModelFallback::new();
    assert!(!fallback.start_on_auto(None, false));
    let error = r#"Model "old" is not available"#;
    assert!(fallback.retry_on_auto(None, false, None, error));
    assert!(fallback.start_on_auto(None, false));
    assert!(!fallback.start_on_auto(Some("old"), true), "only the CLI default was seen");
}

#[test]
fn a_lost_repo_default_moves_only_that_model() {
    let mut fallback = ModelFallback::new();
    let error = r#"Model "m1" is not available"#;
    assert!(fallback.retry_on_auto(Some("m1"), true, Some("m1"), error));
    assert!(fallback.start_on_auto(Some("m1"), true));
    assert!(!fallback.start_on_auto(Some("m2"), true));
    assert!(!fallback.start_on_auto(Some("m1"), false), "picked for the chat: never swapped");
    assert!(!fallback.start_on_auto(None, false));
}

#[test]
fn no_retry_for_picked_models_auto_or_other_errors() {
    let mut fallback = ModelFallback::new();
    let error = r#"Model "m" is not available"#;
    assert!(!fallback.retry_on_auto(Some("m"), false, Some("m"), error), "user's pick fails");
    assert!(!fallback.retry_on_auto(None, false, Some(AUTO_MODEL), error), "already on Auto");
    assert!(!fallback.retry_on_auto(None, false, None, "network down"));
    assert!(!fallback.start_on_auto(None, false) && !fallback.start_on_auto(Some("m"), true));
}

#[test]
fn answer_outcomes() {
    assert_eq!(answer_outcome(false, 0), AnswerOutcome::Reply);
    assert_eq!(answer_outcome(true, 2), AnswerOutcome::ToolsOnly);
    assert_eq!(answer_outcome(true, 0), AnswerOutcome::NoResponse);
}

mod read_only_writes {
    use super::super::read_only_write_root;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn refuses_writes_inside_a_read_only_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_string_lossy().into_owned();
        let repo = format!("{root}/repo");
        let ro = format!("{root}/ro");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&ro).unwrap();
        let writable = v(&[&repo]);
        let read_only = v(&[&ro]);
        let hit = |targets: &[&str]| {
            read_only_write_root(&v(targets), &writable, &read_only).map(str::to_owned)
        };

        assert_eq!(hit(&[&format!("{ro}/new.txt")]), Some(ro.clone()));
        assert_eq!(hit(&[&format!("{ro}/deep/er/new.txt")]), Some(ro.clone()));
        assert_eq!(hit(&[&ro]), Some(ro.clone()));
        assert_eq!(hit(&[&format!("{repo}/a.txt")]), None);
        // A move out of the read-only root touches it too.
        assert_eq!(hit(&[&format!("{repo}/a.txt"), &format!("{ro}/a.txt")]), Some(ro.clone()));
        // `..` can't climb out of the check, and a sibling with a shared prefix is not inside.
        assert_eq!(hit(&[&format!("{repo}/../ro/x.txt")]), Some(ro.clone()));
        assert_eq!(hit(&[&format!("{ro}-other/x.txt")]), None);
        assert_eq!(hit(&[""]), None);
        assert_eq!(read_only_write_root(&v(&[&format!("{ro}/x")]), &writable, &[]), None);
    }

    #[test]
    fn a_more_specific_root_wins() {
        let root = "/work";
        // Read-only inside a writable parent: still read-only.
        assert_eq!(
            read_only_write_root(&v(&["/work/docs/a.md"]), &v(&[root]), &v(&["/work/docs"])),
            Some("/work/docs")
        );
        // Writable inside a read-only parent: writable.
        assert_eq!(
            read_only_write_root(&v(&["/work/out/a.md"]), &v(&["/work/out"]), &v(&[root])),
            None
        );
        assert_eq!(
            read_only_write_root(&v(&["/work/src/a.md"]), &v(&["/work/out"]), &v(&[root])),
            Some(root)
        );
        // The same folder listed both ways stays read-only.
        assert_eq!(read_only_write_root(&v(&["/work/a"]), &v(&[root]), &v(&[root])), Some(root));
    }

    #[cfg(unix)]
    #[test]
    fn compares_through_real_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let real_ro = tmp.path().join("real-ro");
        std::fs::create_dir_all(&real_ro).unwrap();
        let link = tmp.path().join("link-ro");
        std::os::unix::fs::symlink(&real_ro, &link).unwrap();
        let link = link.to_string_lossy().into_owned();
        let real = std::fs::canonicalize(&real_ro).unwrap().to_string_lossy().into_owned();
        // Root named through a link, target through the real path (the CLI's `resolvedPath`).
        assert_eq!(
            read_only_write_root(&v(&[&format!("{real}/new/file.txt")]), &[], &v(&[&link])),
            Some(link.as_str())
        );
        // And the other way round.
        assert_eq!(
            read_only_write_root(&v(&[&format!("{link}/file.txt")]), &[], &v(&[&real])),
            Some(real.as_str())
        );
    }
}
