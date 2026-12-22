//! Replays `fixtures/codex_service/golden.json` (what coc's TypeScript Codex
//! service did) against `codex::{file_diffs, options, compaction_watch}` and
//! `agent_rules`.

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;

use coc_native_core::agent_rules::run;
use coc_native_core::codex::compaction_watch::CompactionWatch;
use coc_native_core::codex::file_diffs::FileDiffTracker;
use coc_native_core::codex::options::text_only_config;
use coc_native_core::ralph::json::Js;

fn golden(section: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/codex_service/golden.json")).unwrap();
    let cases = list(golden.prop(section));
    assert!(!cases.is_empty(), "no {section} in golden.json");
    cases
}

fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        other => panic!("not a list: {}", other.to_json()),
    }
}

fn text(value: Js) -> String {
    optional_text(value).expect("a string")
}

fn optional_text(value: Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

#[test]
fn rules_match_the_typescript() {
    for case in golden("rules") {
        let (op, args) = (text(case.prop("op")), case.prop("args"));
        let answer = run(&op, &args).unwrap().stringify();
        assert_eq!(answer, case.prop("answer").stringify(), "{op} {}", args.to_json());
    }
}

#[test]
fn text_only_configs_turn_off_every_configured_server() {
    for case in golden("configs") {
        let toml = text(case.prop("toml"));
        assert_eq!(text_only_config(&toml).to_json(), case.prop("answer").to_json(), "{toml}");
    }
}

fn git(root: &Path, args: &[&str]) {
    let identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    let output = Command::new("git").current_dir(root).args(identity).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn write(root: &Path, files: &Js) {
    for (name, content) in files.spread_entries() {
        let file = root.join(name);
        match optional_text(content) {
            Some(content) => {
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, content).unwrap();
            }
            None => fs::remove_file(file).unwrap(),
        }
    }
}

/// Blob ids are abbreviated by the machine's git settings.
fn without_blob_ids(diff: String) -> String {
    let lines: Vec<&str> = diff
        .split('\n')
        .map(|line| if line.starts_with("index ") { "index" } else { line })
        .collect();
    lines.join("\n")
}

#[test]
fn turns_are_diffed_as_the_typescript_did() {
    for turn in golden("diffs") {
        let name = text(turn.prop("name"));
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("repo");
        fs::create_dir_all(root.join("sub")).unwrap();
        let plain = turn.prop("plain").truthy();
        if !plain {
            git(&root, &["init", "-q"]);
            git(&root, &["config", "core.autocrlf", "false"]);
        }
        write(&root, &turn.prop("committed"));
        if !plain && !turn.prop("committed").spread_entries().is_empty() {
            git(&root, &["add", "-A"]);
            git(&root, &["commit", "-qm", "base"]);
        }
        write(&root, &turn.prop("dirty"));
        if turn.prop("staged").truthy() {
            git(&root, &["add", "-A"]);
        }
        let cwd = root.join(optional_text(turn.prop("cwd")).unwrap_or_default());
        let mut tracker = FileDiffTracker::new(Some(cwd.to_string_lossy().into_owned()));
        tracker.start();
        for (index, step) in list(turn.prop("steps")).into_iter().enumerate() {
            write(&root, &step.prop("write"));
            let paths: Vec<String> = list(step.prop("paths"))
                .into_iter()
                .map(|path| {
                    text(path)
                        .replace("{root}", &root.to_string_lossy())
                        .replace("{outside}", &base.path().to_string_lossy())
                })
                .collect();
            let diff = tracker.diff(&paths).map(without_blob_ids);
            assert_eq!(diff, optional_text(step.prop("diff")), "{name}, step {index}");
        }
    }
}

#[test]
fn no_folder_means_no_diffs() {
    for cwd in [None, Some(String::new())] {
        let mut tracker = FileDiffTracker::new(cwd);
        tracker.start();
        assert_eq!(tracker.diff(&["a.txt".to_owned()]), None);
    }
}

#[test]
fn compactions_are_reported_as_the_typescript_did() {
    let dir = tempfile::tempdir().unwrap();
    for (index, case) in golden("watches").into_iter().enumerate() {
        let name = text(case.prop("name"));
        let file = dir.path().join(format!("{index}.jsonl"));
        let rollout = || file.exists().then_some(file.as_path());
        if let Some(before) = optional_text(case.prop("before")) {
            fs::write(&file, before).unwrap();
        }
        let mut watch = CompactionWatch::default();
        watch.begin(rollout(), case.prop("resumed").truthy());
        let scans = list(case.prop("scans"));
        for (append, expected) in list(case.prop("appends")).into_iter().zip(scans) {
            if let Some(append) = optional_text(append) {
                let mut out = fs::OpenOptions::new().create(true).append(true).open(&file).unwrap();
                out.write_all(append.as_bytes()).unwrap();
            }
            let path = if watch.needs_rollout() { rollout() } else { None };
            let found = watch.scan(path).into_iter().map(|found| {
                let mut event = vec![("offset", Js::Num(found.offset as f64))];
                event.extend(found.tokens_before.map(|tokens| ("before", Js::Num(tokens))));
                event.extend(found.tokens_after.map(|tokens| ("after", Js::Num(tokens))));
                Js::obj(event)
            });
            assert_eq!(Js::Arr(found.collect()).to_json(), expected.to_json(), "{name}");
        }
    }
}
