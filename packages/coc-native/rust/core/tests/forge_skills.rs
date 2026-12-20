use coc_native_core::forge_skills::*;
use serde_json::json;

#[test]
fn version_prefers_top_level_then_metadata() {
    assert_eq!(
        parse_version_from_frontmatter("---\nname: a\nversion: \"1.2\"\n---\nx"),
        Some("1.2".into())
    );
    assert_eq!(
        parse_version_from_frontmatter("---\nmetadata:\n  version: '0.0.1'\n---\n"),
        Some("0.0.1".into())
    );
    assert_eq!(
        parse_version_from_frontmatter("---\r\nmetadata:\r\n  version: 3\r\nversion: 9\r\n---"),
        Some("9".into())
    );
    assert_eq!(parse_version_from_frontmatter("no frontmatter\nversion: 1"), None);
}

#[test]
fn sections_are_line_anchored_and_trimmed() {
    let content =
        "intro\r\n## Section: one \r\nA\r\n## Section: two\r\n\r\nB\r\ntext ## Section: no\r\n";
    assert_eq!(extract_skill_section(content, "one"), Some("A".into()));
    assert_eq!(extract_skill_section(content, " two "), Some("B\ntext ## Section: no".into()));
    assert_eq!(extract_skill_section(content, "three"), None);
}

#[test]
fn frontmatter_strip_and_metadata() {
    let text = "---\nname: \"x\"\ndescription: hi there\nvariables: [a, 'b', \"\"]\noutput: [r]\nmetadata:\n  version: 2\n---\n\n body \n";
    assert_eq!(strip_frontmatter(text), ("body".to_string(), true));
    assert_eq!(strip_frontmatter("  plain "), ("plain".to_string(), false));
    assert_eq!(
        parse_skill_metadata(text),
        json!({"name": "x", "description": "hi there", "version": "2", "variables": ["a", "b"], "output": ["r"]})
    );
    assert_eq!(parse_skill_metadata("none"), json!({}));
}

#[test]
fn description_skips_headings_and_truncates() {
    assert_eq!(extract_description_from_markdown("# T\n\n```\nreal"), Some("real".into()));
    assert_eq!(extract_description_from_markdown("## Only"), Some("Only".into()));
    assert_eq!(extract_description_from_markdown(" \n"), None);
    let long = "x".repeat(120);
    assert_eq!(extract_description_from_markdown(&long), Some(format!("{}...", "x".repeat(97))));
}

#[test]
fn urls() {
    assert_eq!(
        parse_github_url("https://github.com/o/r/tree/dev/a/b/"),
        Some(["o".into(), "r".into(), "dev".into(), "a/b".into()])
    );
    assert_eq!(parse_github_url("github.com/o/r/blob/main/a/SKILL.md").unwrap()[3], "a");
    assert_eq!(parse_github_url("github.com/o/r/x/y").unwrap()[3], "x/y");
    assert_eq!(parse_github_url("github.com/o"), None);
    assert_eq!(parse_clawhub_url("https://clawhub.ai/o/s/"), Some(["o".into(), "s".into()]));
    assert_eq!(parse_clawhub_url("clawhub.ai/o"), None);
    assert!(
        is_local_path("C:\\x")
            && is_local_path("~/a")
            && is_local_path("\\\\srv")
            && is_local_path("../a")
    );
    assert!(!is_local_path("foo/bar") && !is_local_path("C:x"));
}

#[test]
fn github_links_skip_clawhub_footer() {
    let html = r#"<a href="https://github.com/openclaw/clawhub">x</a> <a href="https://github.com/a/b.git">y</a> http://github.com/c/d/tree"#;
    assert_eq!(
        find_github_repos(html),
        vec![["a".to_string(), "b".to_string()], ["c".into(), "d".into()]]
    );
}
