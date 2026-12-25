use super::*;

fn input() -> ThreadInput {
    ThreadInput { home_dir: "/home/u".into(), platform: "linux".into(), ..Default::default() }
}

#[test]
fn plans_defaults_with_coc_home_only() {
    let plan = plan_thread(&input());
    assert_eq!(
        plan,
        ThreadPlan {
            model: None,
            working_directory: None,
            additional_directories: vec!["/home/u/.coc".into()],
            model_reasoning_effort: None,
        }
    );
}

#[test]
fn normalizes_model_and_keeps_effort_and_working_directory() {
    let plan = plan_thread(&ThreadInput {
        model: Some("claude-sonnet-4.6".into()),
        reasoning_effort: Some("high".into()),
        working_directory: Some("/repo".into()),
        ..input()
    });
    assert_eq!(plan.model, None);
    assert_eq!(plan.model_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(plan.working_directory.as_deref(), Some("/repo"));
    let plan = plan_thread(&ThreadInput { model: Some("gpt-5.5".into()), ..input() });
    assert_eq!(plan.model.as_deref(), Some("gpt-5.5"));
    let plan = plan_thread(&ThreadInput {
        reasoning_effort: Some(String::new()),
        working_directory: Some(String::new()),
        ..input()
    });
    assert_eq!(plan.model_reasoning_effort, None);
    assert_eq!(plan.working_directory, None);
}

#[test]
fn orders_skill_link_and_extra_folders_verbatim() {
    let plan = plan_thread(&ThreadInput {
        skill_directories: vec!["skills".into(), String::new()],
        linked_skill_targets: vec!["/real/a".into()],
        additional_directories: vec!["/x/../y".into()],
        ..input()
    });
    assert_eq!(plan.additional_directories, ["skills", "/real/a", "/x/../y", "/home/u/.coc"]);
}

#[test]
fn does_not_add_coc_home_twice() {
    let plan = plan_thread(&ThreadInput {
        additional_directories: vec!["/home/u/.coc/".into()],
        home_dir: "/home/u/".into(),
        ..input()
    });
    assert_eq!(plan.additional_directories, ["/home/u/.coc/"]);
}

#[test]
fn compares_coc_home_case_insensitively_on_windows() {
    let win = ThreadInput {
        home_dir: r"C:\Users\u".into(),
        platform: "win32".into(),
        additional_directories: vec![r"c:\users\U\.COC".into()],
        ..Default::default()
    };
    assert_eq!(plan_thread(&win).additional_directories, [r"c:\users\U\.COC"]);
    let other = ThreadInput { additional_directories: vec![r"D:\w".into()], ..win };
    assert_eq!(plan_thread(&other).additional_directories, [r"D:\w", r"C:\Users\u\.coc"]);
}

#[test]
fn turn_input_prepends_system_message_and_keeps_codex_images() {
    let files =
        vec!["a.png".to_owned(), "b.svg".to_owned(), "c.WEBP".to_owned(), "d.txt".to_owned()];
    let turn = turn_input("hi", Some("be brief"), &files);
    assert_eq!(turn.text, "[System instructions]:\nbe brief\n\nhi");
    assert_eq!(turn.image_paths, ["a.png", "c.WEBP"]);
    let plain = turn_input("hi", Some(""), &[]);
    assert_eq!(plain, TurnInput { text: "hi".into(), image_paths: vec![] });
    assert_eq!(turn_input("", None, &[]).text, "");
}

#[test]
fn linked_skill_targets_of_missing_folder_is_empty() {
    assert!(linked_skill_targets("/definitely/not/here").is_empty());
}

#[cfg(unix)]
#[test]
fn linked_skill_targets_follow_symlinks_only() {
    let dir = tempfile::tempdir().unwrap();
    let real_a = dir.path().join("real-a");
    let real_b = dir.path().join("real-b");
    std::fs::create_dir(&real_a).unwrap();
    std::fs::create_dir(&real_b).unwrap();
    let skills = dir.path().join("skills");
    std::fs::create_dir(&skills).unwrap();
    std::fs::create_dir(skills.join("plain")).unwrap();
    std::os::unix::fs::symlink(&real_b, skills.join("b")).unwrap();
    std::os::unix::fs::symlink(&real_a, skills.join("a")).unwrap();
    std::os::unix::fs::symlink(dir.path().join("gone"), skills.join("dangling")).unwrap();
    let real =
        |p: &std::path::Path| std::fs::canonicalize(p).unwrap().to_string_lossy().into_owned();
    assert_eq!(linked_skill_targets(skills.to_str().unwrap()), [real(&real_a), real(&real_b)]);
}

#[test]
fn display_path_drops_verbatim_prefixes() {
    assert_eq!(display_path(Path::new(r"\\?\C:\a")), r"C:\a");
    assert_eq!(display_path(Path::new(r"\\?\UNC\srv\share")), r"\\srv\share");
    assert_eq!(display_path(Path::new("/a/b")), "/a/b");
}

#[test]
fn a_request_that_only_reads_keeps_the_shell_and_no_way_out() {
    let config = read_only_config("[mcp_servers.github]\ncommand = \"x\"\n");
    let features = config.prop("features");
    assert!(features.prop("shell_tool").truthy() && features.prop("unified_exec").truthy());
    assert!(!features.prop("browser_use").truthy() && !features.prop("hooks").truthy());
    assert_eq!(config.prop("web_search"), Js::str("disabled"));
    assert_eq!(config.prop("mcp_servers").prop("github").prop("enabled"), Js::Bool(false));
}
