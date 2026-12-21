use std::fs;
use std::path::Path;

use super::*;

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn s(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn folder(tmp: &Path, plugin: &Path, lost: &[&str]) -> EffectiveSkillsFolder {
    EffectiveSkillsFolder {
        root: s(&tmp.join("staged")),
        claude_plugin: Some(s(&tmp.join("staged-claude-plugin"))),
        shadowed_plugin_skills: lost.iter().map(|n| s(&plugin.join("skills").join(n))).collect(),
    }
}

#[test]
fn finds_the_staged_folder_by_its_marker() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("staged");
    write(
        &root.join(EFFECTIVE_SKILLS_MARKER),
        r#"{"claudePlugin":"/p","shadowedPluginSkills":["/a",3]}"#,
    );
    let other = s(&tmp.path().join("other"));
    assert_eq!(
        find_effective_skills_folder(&[other.clone(), s(&root)]),
        Some(EffectiveSkillsFolder {
            root: s(&root),
            claude_plugin: Some("/p".into()),
            shadowed_plugin_skills: vec!["/a".into()],
        })
    );
    assert_eq!(find_effective_skills_folder(&[other]), None);
    assert_eq!(find_effective_skills_folder(&[]), None);
}

#[test]
fn reads_odd_markers_like_json_parse() {
    let tmp = tempfile::tempdir().unwrap();
    let cases = [
        ("null", None),
        ("not json", None),
        ("\u{feff}{}", None),
        ("\"text\"", Some((None, vec![]))),
        ("{\"claudePlugin\":\"\",\"shadowedPluginSkills\":\"x\"}", Some((None, vec![]))),
        (
            "{\"claudePlugin\":7,\"shadowedPluginSkills\":[null,\"b\"]}",
            Some((None, vec!["b".to_owned()])),
        ),
    ];
    for (i, (text, expected)) in cases.into_iter().enumerate() {
        let root = tmp.path().join(format!("c{i}"));
        write(&root.join(EFFECTIVE_SKILLS_MARKER), text);
        let found = find_effective_skills_folder(&[s(&root)]);
        assert_eq!(
            found.map(|f| (f.claude_plugin, f.shadowed_plugin_skills)),
            expected,
            "marker {text:?}"
        );
    }
}

#[test]
fn mirrors_a_plugin_without_its_shadowed_skills_and_reuses_it() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    for name in ["keep", "lost"] {
        write(&plugin.join("skills").join(name).join("SKILL.md"), name);
    }
    write(&plugin.join(".claude-plugin").join("plugin.json"), "{}");
    let other = tmp.path().join("plug2");
    fs::create_dir_all(other.join("skills").join("x")).unwrap();
    let f = folder(tmp.path(), &plugin, &["lost"]);

    let result = without_shadowed_plugin_skills(&[s(&plugin), s(&other)], &f).unwrap();
    assert_eq!(result[1], s(&other));
    assert_ne!(result[0], s(&plugin));
    let mirror = Path::new(&result[0]);
    assert!(mirror.starts_with(tmp.path().join("staged-claude-plugin-mirrors")));
    assert!(result[0].ends_with("-plug"));
    let names: Vec<_> =
        fs::read_dir(mirror.join("skills")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, vec!["keep"]);
    assert_eq!(fs::read_to_string(mirror.join(".claude-plugin/plugin.json")).unwrap(), "{}");

    let keep = mirror.join("skills/keep/SKILL.md");
    let before = fs::metadata(&keep).unwrap().modified().unwrap();
    let again = without_shadowed_plugin_skills(&[s(&plugin), s(&other)], &f).unwrap();
    assert_eq!(again, result);
    assert_eq!(fs::metadata(&keep).unwrap().modified().unwrap(), before);
    let leftovers: Vec<_> = fs::read_dir(mirror.parent().unwrap())
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().contains(".tmp-"))
        .collect();
    assert!(leftovers.is_empty());
}

#[test]
fn leaves_everything_alone_without_a_plugin_or_hidden_skills() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    fs::create_dir_all(plugin.join("skills/keep")).unwrap();
    let dirs = vec![s(&plugin)];
    let mut f = folder(tmp.path(), &plugin, &["keep"]);
    f.claude_plugin = None;
    assert_eq!(without_shadowed_plugin_skills(&dirs, &f).unwrap(), dirs);
    let f = folder(tmp.path(), &plugin, &[]);
    assert_eq!(without_shadowed_plugin_skills(&dirs, &f).unwrap(), dirs);
    // A shadowed skill of another plugin hides nothing here.
    let f = folder(tmp.path(), &tmp.path().join("elsewhere"), &["keep"]);
    assert_eq!(without_shadowed_plugin_skills(&dirs, &f).unwrap(), dirs);
    // Shadowed paths compare after `path.resolve`.
    let f = EffectiveSkillsFolder {
        shadowed_plugin_skills: vec![format!("{}/skills/./x/../keep/", s(&plugin))],
        ..folder(tmp.path(), &plugin, &[])
    };
    assert_ne!(without_shadowed_plugin_skills(&dirs, &f).unwrap(), dirs);
}

#[test]
fn fails_instead_of_returning_the_original_when_the_copy_fails() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    fs::create_dir_all(plugin.join("skills/lost")).unwrap();
    // A file where the mirror folder must go makes the copy fail.
    write(&tmp.path().join("staged-claude-plugin-mirrors"), "blocker");
    let error =
        without_shadowed_plugin_skills(&[s(&plugin)], &folder(tmp.path(), &plugin, &["lost"]))
            .unwrap_err();
    assert!(error.contains("refusing to load it unfiltered"), "{error}");
    assert!(error.starts_with("Cannot build the skill-filtered copy of plugin"), "{error}");
}

#[test]
fn fails_when_the_skills_folder_cannot_be_read() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    write(&plugin.join("skills"), "not a directory");
    let f = folder(tmp.path(), &plugin, &["x"]);
    let error = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap_err();
    assert!(error.starts_with("Cannot read the skills of plugin"), "{error}");
    let none = s(&tmp.path().join("none"));
    assert_eq!(
        without_shadowed_plugin_skills(std::slice::from_ref(&none), &f).unwrap(),
        vec![none]
    );
}

#[test]
fn builds_a_new_mirror_when_the_plugin_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    fs::create_dir_all(plugin.join("skills/keep")).unwrap();
    fs::create_dir_all(plugin.join("skills/lost")).unwrap();
    let f = folder(tmp.path(), &plugin, &["lost"]);
    let first = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap();
    write(&plugin.join("agents/a.md"), "new");
    let second = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap();
    assert_ne!(first, second);
    assert_eq!(fs::read_to_string(Path::new(&second[0]).join("agents/a.md")).unwrap(), "new");
    assert!(!Path::new(&first[0]).join("agents").exists());
    // Changing a byte changes the mirror too.
    write(&plugin.join("agents/a.md"), "nex");
    let third = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap();
    assert_ne!(third, second);
}

#[test]
fn fingerprint_skips_git_and_node_modules_and_matches_the_typescript_hash() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    write(&plugin.join("b.txt"), "B");
    write(&plugin.join("a/x.md"), "X");
    let base = plugin_content_fingerprint(&plugin).unwrap();
    write(&plugin.join(".git/HEAD"), "ref");
    write(&plugin.join("node_modules/m/index.js"), "1");
    assert_eq!(plugin_content_fingerprint(&plugin).unwrap(), base);
    // sha256("d:a\0f:a/x.md\0X\0f:b.txt\0B\0"), as the TypeScript fingerprint hashed it.
    let mut hash = Sha256::new();
    hash.update(b"d:a\0f:a/x.md\0X\0f:b.txt\0B\0");
    assert_eq!(base, hex(&hash.finalize()));
}

#[test]
fn mirror_key_matches_the_typescript_key() {
    // createHash('sha256').update('/p').update('\0').update('f').update('\0')
    //   .update(['/p/skills/a', '/p/skills/b'].join('\0')).digest('hex').slice(0, 16)
    let key = mirror_key("/p", "f", &["/p/skills/a".into(), "/p/skills/b".into()]);
    let mut hash = Sha256::new();
    hash.update(b"/p\0f\0/p/skills/a\0/p/skills/b");
    assert_eq!(key, hex(&hash.finalize())[..16]);
    assert_eq!(key.len(), 16);
}

#[test]
fn sorts_like_javascript_strings() {
    // U+FF5E sorts after U+1F600 by UTF-8 bytes but before it by UTF-16 units.
    assert_eq!(js_order("\u{ff5e}", "\u{1f600}"), std::cmp::Ordering::Greater);
    assert_eq!(js_order("B", "a"), std::cmp::Ordering::Less);
}

#[cfg(unix)]
#[test]
fn follows_links_when_copying_and_fingerprinting() {
    let tmp = tempfile::tempdir().unwrap();
    let plugin = tmp.path().join("plug");
    let shared = tmp.path().join("shared");
    write(&shared.join("tool.md"), "T");
    fs::create_dir_all(plugin.join("skills/lost")).unwrap();
    std::os::unix::fs::symlink(&shared, plugin.join("skills/linked")).unwrap();
    // A link loop is read once.
    std::os::unix::fs::symlink(&plugin, plugin.join("self")).unwrap();
    plugin_content_fingerprint(&plugin).unwrap();
    let f = folder(tmp.path(), &plugin, &["lost"]);
    // The copy follows the loop and gives up instead of filling the disk.
    let error = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap_err();
    assert!(error.contains("refusing to load it unfiltered"), "{error}");
    fs::remove_file(plugin.join("self")).unwrap();
    let out = without_shadowed_plugin_skills(&[s(&plugin)], &f).unwrap();
    let linked = Path::new(&out[0]).join("skills/linked");
    assert!(!fs::symlink_metadata(&linked).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_to_string(linked.join("tool.md")).unwrap(), "T");
}
