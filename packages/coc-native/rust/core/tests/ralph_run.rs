//! Replays `fixtures/ralph_run/golden.json` (what coc's pre-port TypeScript
//! did after a Ralph task finished: every call on its host, in order, and the
//! session files) against `core::ralph::{run, tasks}`.

use std::fs;
use std::sync::LazyLock;

use coc_native_core::forge_skills::node_path;
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::run::{self, RunError, RunHost};
use coc_native_core::ralph::session_store::{self, StoreError, StoreErrorKind};
use coc_native_core::ralph::tasks;
use serde_json::json;

fn golden() -> Js {
    Js::parse_with_undefined(include_str!("fixtures/ralph_run/golden.json")).unwrap()
}

fn list(value: &Js) -> Vec<Js> {
    let Js::Arr(items) = value else { panic!("not a list: {value:?}") };
    items.clone()
}

/// The recorded refusal of one host call, if any.
fn refusal(message: &Js) -> Result<(), String> {
    if message.is_nullish() {
        Ok(())
    } else {
        Err(message.js_string())
    }
}

/// Answers a run as the scenario's recorded host did, and records its calls.
struct Replay {
    scenario: Js,
    root: String,
    now: String,
    calls: Vec<Js>,
    error: Option<String>,
}

impl Replay {
    fn call(&mut self, kind: &str, args: Vec<Js>) {
        let mut entry = vec![Js::str(kind)];
        entry.extend(args.iter().map(|arg| scrub(arg, &self.root)));
        self.calls.push(Js::Arr(entry));
    }
}

static ROOT_PATH: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"<root>[^\s`'),]*").unwrap());

/// `<root>` paths inside strings as POSIX spells them.
fn scrub(value: &Js, root: &str) -> Js {
    match value {
        Js::Str(text) => {
            let text = text.replace(root, "<root>").replace(&root.replace('\\', "/"), "<root>");
            Js::Str(
                ROOT_PATH.replace_all(&text, |m: &regex::Captures| m[0].replace('\\', "/")).into(),
            )
        }
        Js::Arr(items) => Js::Arr(items.iter().map(|item| scrub(item, root)).collect()),
        Js::Obj(entries) => {
            Js::Obj(entries.iter().map(|(key, item)| (key.clone(), scrub(item, root))).collect())
        }
        other => other.clone(),
    }
}

impl RunHost for Replay {
    fn store(&mut self, op: &Js) -> Result<Js, StoreError> {
        refusal(&self.scenario.prop("fail").prop(&op.prop("op").js_string()))
            .map_err(|message| StoreError { kind: StoreErrorKind::Plain, message })?;
        let answer = session_store::run(&self.root, op, &self.now)?;
        if run::writes_record(op) {
            let reason = match answer.prop("completion").prop("reason") {
                Js::Undef => Js::Null,
                reason => reason,
            };
            self.call("changed", vec![answer.prop("phase"), reason]);
        }
        Ok(answer)
    }
    fn log(&mut self, level: &'static str, message: String) {
        self.call("log", vec![Js::str(level), Js::Str(message)]);
    }
    fn enqueue(&mut self, task: Js) -> Result<Js, String> {
        self.call("enqueue", vec![task]);
        let answer = self.scenario.prop("enqueue");
        refusal(&answer.prop("error")).map(|()| answer.prop("id"))
    }
    fn publish_complete(&mut self, event: Js) -> Result<(), RunError> {
        self.call("complete", vec![event]);
        refusal(&self.scenario.prop("publishError")).map_err(|message| {
            self.error = Some(message);
            RunError::Host
        })
    }
    fn publish_awaiting_input(&mut self, event: Js) -> Result<(), String> {
        self.call("awaiting", vec![event]);
        refusal(&self.scenario.prop("awaitingError"))
    }
    fn mark_awaiting_input(&mut self, process_id: &Js) -> Result<(), String> {
        self.call("markAwaiting", vec![process_id.clone()]);
        refusal(&self.scenario.prop("phaseError"))
    }
    fn request_repair(&mut self, prompt: &Js) -> Result<bool, String> {
        let repair = self.scenario.prop("repair");
        if repair.is_nullish() {
            return Ok(false);
        }
        self.call("repair", vec![prompt.clone()]);
        refusal(&repair.prop("error")).map(|()| repair.truthy())
    }
    fn head_sha(&mut self, cwd: &str) -> Option<String> {
        self.call("headSha", vec![Js::str(cwd)]);
        match self.scenario.prop("headSha") {
            Js::Str(sha) => Some(sha),
            _ => None,
        }
    }
    fn json_error(&mut self, _raw: &str) -> String {
        // The engine's wording, as recorded in the golden's logs.
        "Unexpected token '}', \"{\"status\": }\" is not valid JSON".into()
    }
}

/// The fields coc passes to a run, from the scenario's recorded input.
fn job(scenario: &Js, root: &str) -> Js {
    let mut job = scenario.prop("input");
    job.set("kind", scenario.prop("kind"));
    if !job.prop("noDataDir").truthy() {
        job.set("dataDir", Js::str(root));
    }
    let cap = scenario.prop("maxRalphIterations");
    job.set("additionalIterations", if cap.is_nullish() { Js::Num(20.0) } else { cap });
    job
}

/// A call as JSON text in key order. The TypeScript built the `complete`
/// event in several places, each with its own order; only its fields count.
fn comparable(call: &Js) -> String {
    let text = call.to_json();
    if text.starts_with(r#"["complete""#) {
        return serde_json::from_str::<serde_json::Value>(&text).unwrap().to_string();
    }
    text
}

#[test]
fn runs_match_the_typescript() {
    let golden = golden();
    let now = golden.prop("now").js_string();
    for scenario in list(&golden.prop("runs")) {
        let name =
            format!("{}: {}", scenario.prop("kind").js_string(), scenario.prop("name").js_string());
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_string_lossy().into_owned();
        let dir = node_path::join(&[&root, "repos", "ws-1", "ralph-sessions", "s"]);
        fs::create_dir_all(&dir).unwrap();
        let file = |name: &str| node_path::join(&[&dir, name]);
        if let Some(text) =
            Some(scenario.prop("session")).filter(Js::truthy).and_then(|s| s.to_pretty_json())
        {
            fs::write(file("session.json"), text).unwrap();
        }
        if let Js::Str(text) = scenario.prop("progress") {
            fs::write(file("progress.md"), text).unwrap();
        }

        let mut host = Replay {
            scenario: scenario.clone(),
            root: root.clone(),
            now: now.clone(),
            calls: Vec::new(),
            error: None,
        };
        let repeat = scenario.prop("repeat").to_number().max(1.0) as usize;
        for _ in 0..repeat {
            if let Err(RunError::Store(error)) = run::run(&mut host, &job(&scenario, &root), &now) {
                host.error = Some(error.message);
            }
        }

        let expected = list(&scenario.prop("calls"));
        for (i, (got, want)) in host.calls.iter().zip(&expected).enumerate() {
            assert_eq!(comparable(got), comparable(want), "{name}: call {i}");
        }
        assert_eq!(host.calls.len(), expected.len(), "{name}: calls");
        assert_eq!(Js::opt_str(host.error.as_deref()), scenario.prop("error"), "{name}: error");
        for wanted in ["progress.md", "session.json"] {
            let got = fs::read_to_string(file(wanted)).ok();
            assert_eq!(
                Js::opt_str(got.as_deref()),
                scenario.prop("files").prop(wanted),
                "{name}: {wanted}"
            );
        }
    }
}

type Builder = fn(&Js) -> Result<Js, String>;

#[test]
fn tasks_match_the_typescript() {
    let golden = golden();
    let builders: [(&str, Builder); 2] =
        [("tasks", tasks::build_iteration_task), ("submitTasks", tasks::build_submit_task)];
    for (section, build) in builders {
        for case in list(&golden.prop(section)) {
            let task = build(&case.prop("input")).unwrap();
            assert_eq!(scrub(&task, "<root>").to_json(), case.prop("task").to_json(), "{section}");
        }
    }
    for case in list(&golden.prop("submitPlans")) {
        assert_eq!(tasks::plan_submit(&case.prop("record")).to_json(), case.prop("plan").to_json());
    }
}

#[test]
fn a_submit_ends_at_the_last_finished_iteration() {
    let end = |iterations: serde_json::Value| {
        let record = json!({ "iterations": iterations }).to_string();
        let record = Js::parse(&record).unwrap();
        tasks::plan_submit(&record).prop("endSha").to_json()
    };
    assert_eq!(
        end(json!([
            { "status": "completed", "headSha": "aaa" },
            { "status": "failed", "headSha": "bad-1" },
            { "status": "cancelled", "headSha": "bad-2" },
            { "status": "running", "headSha": "bad-3" },
        ])),
        json!("aaa").to_string()
    );
    assert_eq!(end(json!([{ "status": "completed" }])), Js::Undef.to_json());
}
