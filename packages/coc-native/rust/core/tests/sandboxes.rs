//! Replays `fixtures/sandboxes/golden.json` (what coc's TypeScript sandbox
//! code answered, and which host operations it called) against `sandboxes`,
//! and covers what works on the file system.

use std::fs;
use std::path::Path;
use std::sync::Mutex;

use coc_native_core::llm_tools::{Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::{run, run_ready};
use regex::{Captures, Regex};

/// Answers operations from `answers` and records the calls.
struct FixedHost {
    answers: Js,
    calls: Mutex<Vec<Js>>,
}

impl FixedHost {
    fn new(answers: Js) -> Self {
        FixedHost { answers, calls: Mutex::default() }
    }
}

impl Host for FixedHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let answer = self.answers.prop(op);
        let call = Js::obj(vec![("op", Js::str(op)), ("args", Js::Arr(args))]);
        self.calls.lock().unwrap().push(call);
        let result = match answer.get("$throw") {
            Some(message) => Err(ToolError::new(message.js_string())),
            None => Ok(answer),
        };
        Box::pin(std::future::ready(result))
    }
}

fn canonical(value: &Js) -> String {
    let text = value.stringify().unwrap_or_default();
    serde_json::from_str::<serde_json::Value>(&text).map(|v| v.to_string()).unwrap_or_default()
}

#[test]
fn operations_match_the_typescript() {
    let text = include_str!("fixtures/sandboxes/golden.json");
    let runs = Regex::new(r"<([a-z])\*(\d+)>").unwrap();
    let text = runs.replace_all(text, |run: &Captures| run[1].repeat(run[2].parse().unwrap()));
    let golden = Js::parse(&text).expect("golden.json is valid");
    let ctx = Js::obj(vec![("now", golden.prop("now"))]);
    let Js::Arr(cases) = golden.prop("cases") else { panic!("no cases") };
    assert!(cases.len() > 400);
    let mut wrong = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let op = case.prop("op").js_string();
        let host = FixedHost::new(case.prop("host"));
        let result = run_ready(&op, &case.prop("args"), &ctx, &host).expect("answers at once");
        let fails = case.prop("fails").truthy();
        let (value, error) = match result {
            Ok(value) => (value, Js::Undef),
            Err(_) if fails => continue,
            Err(err) => (Js::Undef, Js::Str(err.message)),
        };
        let calls = Js::Arr(host.calls.into_inner().unwrap());
        let refused = |fails: bool| Js::Bool(fails);
        for (what, got, expected) in [
            ("refusal", canonical(&refused(false)), canonical(&refused(fails))),
            // The order of the keys shows in what the parent chat reads.
            ("result", value.stringify().unwrap_or_default(), {
                case.prop("result").stringify().unwrap_or_default()
            }),
            ("error", canonical(&error), canonical(&case.prop("error"))),
            ("calls", canonical(&calls), canonical(&case.prop("calls"))),
        ] {
            if got != expected {
                let args = canonical(&case.prop("args"));
                wrong.push(format!(
                    "{what} of case {index}: {op} {args:.300}\n  got {got:.600}\n  was {expected:.600}"
                ));
            }
        }
    }
    let first = wrong.iter().take(8).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} differ:\n{first}", wrong.len());
}

fn path(parts: &Path) -> String {
    parts.to_string_lossy().into_owned()
}

fn ready(op: &str, args: Js, host: &impl Host) -> Result<Js, String> {
    run_ready(op, &args, &Js::Undef, host).expect("answers at once").map_err(|err| err.message)
}

fn write(file: &Path, text: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}

fn sandbox(root: &Path) -> Js {
    Js::obj(vec![("id", Js::str("sb1")), ("rootPath", Js::Str(path(root)))])
}

fn execution(root: &Path, previous: Option<&str>) -> Result<Js, String> {
    let args = vec![
        ("cwd", Js::Str(path(root))),
        ("sandbox", sandbox(root)),
        ("previous", Js::opt_str(previous)),
    ];
    ready("paths.sandbox", Js::obj(args), &FixedHost::new(Js::Undef))
}

#[test]
fn a_saved_path_moves_with_its_sandbox_and_never_leaves_it() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("new").join("sb1");
    write(&root.join("app/src/a.txt"), "x");
    let saved = |inside: &str| path(&temp.path().join("old").join("sb1").join(inside));
    assert_eq!(execution(&root, None).unwrap(), Js::Str(path(&root)));
    assert_eq!(execution(&root, Some("")).unwrap(), Js::Str(path(&root)));
    let inside = root.join("app").join("src");
    assert_eq!(execution(&root, Some(&saved("app/src"))).unwrap(), Js::Str(path(&inside)));
    let refused = |inside: &str, why: &str| {
        let error = execution(&root, Some(inside)).unwrap_err();
        assert!(error.contains(why), "{inside}: {error}");
    };
    refused(&path(&temp.path().join("other")), "does not belong to this sandbox");
    refused(&saved("app/src/a.txt"), "is not a directory");
    refused(&saved("gone"), "ENOENT");
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_sandbox_is_refused() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("sb1");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(temp.path().join("secret")).unwrap();
    std::os::unix::fs::symlink(temp.path().join("secret"), root.join("app")).unwrap();
    let error = execution(&root, Some(&path(&root.join("app")))).unwrap_err();
    assert!(error.contains("outside this sandbox"), "{error}");
    let linked = temp.path().join("linked").join("sb1");
    fs::create_dir_all(linked.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&root, &linked).unwrap();
    assert_eq!(execution(&linked, None).unwrap_err(), "The sandbox root is a symbolic link");
}

fn select(root: &Path, repo: &Path) -> Js {
    let repo = Js::obj(vec![("name", Js::str("app")), ("path", Js::Str(path(repo)))]);
    let mut record = sandbox(root);
    record.set("status", Js::str("ready"));
    record.set("repos", Js::Arr(vec![repo]));
    ready("pullRequests.selectRepo", Js::obj(vec![("record", record)]), &FixedHost::new(Js::Undef))
        .unwrap()
}

#[test]
fn a_pull_request_repo_must_be_checked_out_inside_the_sandbox() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("sb1");
    fs::create_dir_all(root.join("app")).unwrap();
    fs::create_dir_all(temp.path().join("elsewhere")).unwrap();
    assert!(select(&root, &root.join("app")).prop("ok").truthy());
    for outside in [root.clone(), temp.path().join("elsewhere"), root.join("gone")] {
        let refused = select(&root, &outside);
        assert!(!refused.prop("ok").truthy());
        assert_eq!(refused.prop("code"), Js::str("invalid-repository"));
    }
}

/// Writes the plugin a download would extract, or fails.
struct Downloads {
    calls: Mutex<usize>,
    fails: bool,
}

impl Host for Downloads {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        assert_eq!(op, "plugins.download");
        *self.calls.lock().unwrap() += 1;
        let dir = args[1].js_string();
        // What came before a failure must not be used either.
        write(&Path::new(&dir).join("skills/x/SKILL.md"), "x");
        let result = if self.fails { Err(ToolError::new("offline")) } else { Ok(Js::Undef) };
        Box::pin(std::future::ready(result))
    }
}

fn snapshot(enabled: bool) -> Js {
    let text = format!(
        r#"{{"globalEnabled":{enabled},"globalDisabledSkills":["off"],
            "globalSkills":[{{"name":"tool","files":[{{"path":"bin/run","content":"eA==","executable":true}}]}}],
            "plugins":[{{"id":"example@market","source":{{"kind":"github","host":"github.com","owner":"team","repo":"market","sha":"{}"}}}}]}}"#,
        "1".repeat(40)
    );
    Js::parse(&text).unwrap()
}

#[test]
fn a_plugin_snapshot_is_kept_and_unpacked_once() {
    let temp = tempfile::tempdir().unwrap();
    let args = |id: &str, extra: Vec<(&str, Js)>| {
        let mut args =
            Js::obj(vec![("dataDir", Js::Str(path(temp.path()))), ("workspaceId", Js::str(id))]);
        extra.into_iter().for_each(|(key, value)| args.set(key, value));
        args
    };
    let save = |id: &str, value: Js| {
        ready("plugins.save", args(id, vec![("snapshot", value)]), &FixedHost::new(Js::Undef))
    };
    assert_eq!(save("project", snapshot(true)).unwrap_err(), "Invalid sandbox workspace id");
    assert!(save("sandbox-a/../b", snapshot(true)).is_err());
    save("sandbox-a", snapshot(true)).unwrap();
    // A retry never replaces the first request's policy.
    save("sandbox-a", snapshot(false)).unwrap();
    let root = temp.path().join("repos").join("sandbox-a").join("sandbox-plugins");
    let names = |dir: &Path| {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    };
    assert_eq!(names(&root), ["snapshot.json"]);

    let prepare = |host: &Downloads| ready("plugins.prepare", args("sandbox-a", vec![]), host);
    let failing = Downloads { calls: Mutex::default(), fails: true };
    assert_eq!(prepare(&failing).unwrap_err(), "offline");
    assert_eq!(names(&root), ["snapshot.json"]);
    // Files left by an unpacking that never finished are replaced.
    write(&root.join("prepared").join("global").join("stale"), "x");
    let host = Downloads { calls: Mutex::default(), fails: false };
    let prepared = prepare(&host).unwrap();
    assert_eq!(prepare(&host).unwrap(), prepared);
    assert_eq!(*host.calls.lock().unwrap(), 1);
    assert_eq!(names(&root), ["prepared", "snapshot.json"]);
    assert_eq!(names(&root.join("prepared").join("global")), ["tool"]);
    assert!(prepared.prop("globalEnabled").truthy());
    let Js::Arr(plugins) = prepared.prop("plugins") else { panic!("no plugins") };
    assert_eq!(plugins[0].prop("hasSkills"), Js::Bool(true));
    let tool = root.join("prepared/global/tool/bin/run");
    assert_eq!(fs::read_to_string(&tool).unwrap(), "x");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&tool).unwrap().permissions().mode() & 0o111, 0o111);
        let saved = fs::metadata(root.join("snapshot.json")).unwrap();
        assert_eq!(saved.permissions().mode() & 0o777, 0o600);
    }
    let none = ready("plugins.prepare", args("sandbox-other", vec![]), &host).unwrap();
    assert_eq!(none, Js::Undef);
}

#[tokio::test]
async fn an_unknown_operation_is_refused() {
    let host = FixedHost::new(Js::Undef);
    let error = run("nope", &Js::Undef, &Js::Undef, &host).await.unwrap_err();
    assert_eq!(error.message, "unknown sandbox operation nope");
}

#[test]
fn a_marker_whose_owner_cannot_be_named_stays_as_written() {
    // The TypeScript failed the whole report on it.
    let report = Js::parse(
        r#"{"serverIdentity":"s","summary":"See canvas://plan.","link":{"workspaceId":"","processId":"p"}}"#,
    )
    .unwrap();
    let result = ready("reports.result", report, &FixedHost::new(Js::Undef)).unwrap();
    assert_eq!(result.prop("summary"), Js::str("See canvas://plan."));
    assert_eq!(result.prop("links"), Js::Arr(vec![]));
}
