use super::*;

const SRC: &str = "11111111-1111-4111-8111-111111111111";

fn u(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012}")
}

struct Fixture {
    _root: tempfile::TempDir,
    root: PathBuf,
    project: PathBuf,
    store: ForkStore,
}

fn fixture() -> Fixture {
    let root_dir = tempfile::tempdir().unwrap();
    let root = root_dir.path().to_path_buf();
    let project = root.join("claude").join("projects").join("-work-repo");
    fs::create_dir_all(&project).unwrap();
    let store = ForkStore::new(root.join("coc"), root.join("claude"));
    Fixture { _root: root_dir, root, project, store }
}

impl Fixture {
    fn transcript(&self, id: &str, entries: &[serde_json::Value]) -> PathBuf {
        let file = self.project.join(format!("{id}.jsonl"));
        let text: Vec<String> = entries.iter().map(|e| e.to_string()).collect();
        fs::write(&file, text.join("\n") + "\n").unwrap();
        file
    }
    fn forks(&self) -> PathBuf {
        self.root.join("coc").join("claude").join("forks")
    }
}

fn linear() -> Vec<serde_json::Value> {
    use serde_json::json;
    vec![
        json!({ "type": "queue-operation" }),
        json!({ "type": "user", "uuid": "u1", "parentUuid": null }),
        json!({ "type": "attachment", "uuid": "att1", "parentUuid": "u1" }),
        json!({ "type": "assistant", "uuid": "a1", "parentUuid": "att1" }),
        json!({ "type": "last-prompt" }),
        json!({ "type": "user", "uuid": "u2", "parentUuid": "a1" }),
        json!({ "type": "attachment", "uuid": "att2", "parentUuid": "u2" }),
        json!({ "type": "assistant", "uuid": "a2", "parentUuid": "att2" }),
        json!({ "type": "cost-state" }),
    ]
}

fn plain(id: &str) -> ResumeOptions {
    ResumeOptions {
        resume: id.into(),
        fork_session: false,
        resume_session_at: None,
        session_id: None,
    }
}

fn forked(source: &str, at: Option<&str>, id: &str) -> ResumeOptions {
    ResumeOptions {
        resume: source.into(),
        fork_session: true,
        resume_session_at: at.map(str::to_string),
        session_id: Some(id.into()),
    }
}

#[test]
fn session_ids_are_uuids_only() {
    assert!(is_session_id(SRC));
    assert!(is_session_id(&u(1)));
    for bad in [
        "",
        "../../etc/passwd",
        "11111111-1111-4111-8111-11111111111",
        "11111111x1111-4111-8111-111111111111",
    ] {
        assert!(!is_session_id(bad), "{bad}");
    }
}

#[test]
fn finds_a_transcript_in_any_project_folder() {
    let f = fixture();
    let file = f.transcript(SRC, &linear());
    assert_eq!(f.store.transcript_path(SRC), Some(file));
    assert_eq!(f.store.transcript_path(&u(9)), None);
    assert_eq!(f.store.transcript_path("../../etc/passwd"), None);
    assert_eq!(ForkStore::new(f.root.join("x"), f.root.join("none")).transcript_path(SRC), None);
}

#[test]
fn resumes_without_a_pending_fork_plainly() {
    let f = fixture();
    f.transcript(SRC, &linear());
    assert_eq!(f.store.resume_options(SRC), plain(SRC));
}

#[test]
fn plans_a_rewind_at_the_message_before_the_anchor() {
    let f = fixture();
    f.transcript(SRC, &linear());
    let plan = f.store.plan_rewind(SRC, "u2").unwrap();
    assert_eq!(plan.fork.source_session_id, SRC);
    assert_eq!(plan.fork.resume_session_at.as_deref(), Some("a1"));
    assert_eq!(plan.events_removed, 2);
    assert_eq!(plan.fork.created_at.len(), 24, "{}", plan.fork.created_at);
    assert!(plan.fork.created_at.ends_with('Z'));
}

#[test]
fn records_a_rewind_the_next_run_writes_with_fork_flags() {
    let f = fixture();
    f.transcript(SRC, &linear());
    let plan = f.store.plan_rewind(SRC, "u2").unwrap();
    let id = f.store.record(plan.fork).unwrap();
    assert!(is_session_id(&id));
    assert_eq!(f.store.resume_options(&id), forked(SRC, Some("a1"), &id));
    let record = f.forks().join(format!("{id}.json"));
    let text = fs::read_to_string(&record).unwrap();
    assert!(text.starts_with(r#"{"sourceSessionId":"#), "{text}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&record).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(f.forks()).unwrap().permissions().mode() & 0o777, 0o700);
    }
}

#[test]
fn drops_the_record_once_the_cli_wrote_the_fork() {
    let f = fixture();
    f.transcript(SRC, &linear());
    let id = f.store.record(f.store.plan_rewind(SRC, "u2").unwrap().fork).unwrap();
    f.transcript(&id, &linear()[..4]);
    assert_eq!(f.store.resume_options(&id), plain(&id));
    assert!(!f.forks().join(format!("{id}.json")).exists());
}

#[test]
fn rewinds_an_unrun_fork_against_its_source_cut_at_the_fork_point() {
    use serde_json::json;
    let f = fixture();
    let mut entries = linear();
    entries.push(json!({ "type": "user", "uuid": "u3", "parentUuid": "a2" }));
    entries.push(json!({ "type": "assistant", "uuid": "a3", "parentUuid": "u3" }));
    f.transcript(SRC, &entries);
    let first = f.store.record(f.store.plan_rewind(SRC, "u3").unwrap().fork).unwrap();
    let error = f.store.plan_rewind(&first, "u3").unwrap_err();
    assert!(error.contains("no transcript entry 'u3'"), "{error}");
    let plan = f.store.plan_rewind(&first, "u2").unwrap();
    assert_eq!(plan.fork.source_session_id, SRC);
    assert_eq!(plan.fork.resume_session_at.as_deref(), Some("a1"));
    assert_eq!(plan.events_removed, 2);
}

#[test]
fn refuses_first_message_unknown_anchor_missing_and_invalid_sessions() {
    let f = fixture();
    f.transcript(SRC, &linear());
    let err = |id: &str, at: &str| f.store.plan_rewind(id, at).unwrap_err();
    assert!(err(SRC, "u1").contains("first transcript entry"));
    assert!(err(SRC, "nope").contains("no transcript entry 'nope'"));
    assert!(err(&u(5), "u2").contains("has no transcript on this machine"));
    assert_eq!(err("not-a-uuid", "u2"), "Invalid Claude session id 'not-a-uuid'.");
    assert!(!f.forks().exists());
}

#[test]
fn follows_the_current_branch() {
    use serde_json::json;
    let f = fixture();
    f.transcript(
        SRC,
        &[
            json!({ "type": "user", "uuid": "u1", "parentUuid": null }),
            json!({ "type": "assistant", "uuid": "a1", "parentUuid": "u1" }),
            json!({ "type": "user", "uuid": "old", "parentUuid": "a1" }),
            json!({ "type": "assistant", "uuid": "oldA", "parentUuid": "old" }),
            json!({ "type": "user", "uuid": "u2", "parentUuid": "a1" }),
            json!({ "type": "assistant", "uuid": "a2", "parentUuid": "u2" }),
            json!({ "type": "assistant", "uuid": "side", "parentUuid": "a2", "isSidechain": true }),
        ],
    );
    assert!(f.store.plan_rewind(SRC, "old").unwrap_err().contains("no transcript entry 'old'"));
    assert_eq!(
        f.store.plan_rewind(SRC, "u2").unwrap().fork.resume_session_at.as_deref(),
        Some("a1")
    );
}

#[test]
fn skips_torn_lines_and_survives_a_parent_cycle() {
    use serde_json::json;
    let f = fixture();
    let file = f.transcript(
        SRC,
        &[
            json!({ "type": "user", "uuid": "u1", "parentUuid": "a2" }),
            json!({ "type": "assistant", "uuid": "a1", "parentUuid": "u1" }),
            json!({ "type": "user", "uuid": "u2", "parentUuid": "a1" }),
            json!({ "type": "assistant", "uuid": "a2", "parentUuid": "u2" }),
        ],
    );
    let mut text = fs::read_to_string(&file).unwrap();
    text.push_str(r#"{"type":"user","uuid":"torn""#);
    fs::write(&file, text).unwrap();
    assert_eq!(
        f.store.plan_rewind(SRC, "u2").unwrap().fork.resume_session_at.as_deref(),
        Some("a1")
    );
}

#[test]
fn forks_a_whole_session_or_a_pending_fork_from_its_source_and_cut() {
    let f = fixture();
    f.transcript(SRC, &linear());
    let whole = f.store.fork(SRC, None).unwrap();
    assert_eq!(f.store.resume_options(&whole), forked(SRC, None, &whole));
    let cut = f.store.record(f.store.plan_rewind(SRC, "u2").unwrap().fork).unwrap();
    let again = f.store.fork(&cut, None).unwrap();
    assert_eq!(f.store.resume_options(&again), forked(SRC, Some("a1"), &again));
    let explicit = f.store.fork(SRC, Some("a2")).unwrap();
    assert_eq!(f.store.resume_options(&explicit), forked(SRC, Some("a2"), &explicit));
    let emptied = f.store.fork(&cut, Some("")).unwrap();
    assert_eq!(f.store.resume_options(&emptied), forked(SRC, None, &emptied));
}

#[test]
fn ignores_a_damaged_record() {
    let f = fixture();
    let id = u(7);
    fs::create_dir_all(f.forks()).unwrap();
    fs::write(f.forks().join(format!("{id}.json")), r#"{"sourceSessionId":"../x"}"#).unwrap();
    assert_eq!(f.store.resume_options(&id), plain(&id));
    fs::write(f.forks().join(format!("{id}.json")), "not json").unwrap();
    assert_eq!(f.store.resume_options(&id), plain(&id));
}
