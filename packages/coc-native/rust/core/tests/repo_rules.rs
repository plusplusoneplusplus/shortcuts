//! Replays `fixtures/repo_rules/golden.json` (what coc's pre-port TypeScript
//! decided) against `core::repos::rules`.

use coc_native_core::ralph::json::Js;
use coc_native_core::repos::rules::run;

fn golden(key: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/repo_rules/golden.json")).unwrap();
    match golden.prop(key) {
        Js::Arr(rows) if !rows.is_empty() => rows,
        _ => panic!("no {key}"),
    }
}

fn arr(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => panic!("not an array"),
    }
}

fn ask(op: &str, case: &Js, patch: Vec<(&str, Js)>) -> Js {
    run(&case.spread(patch).spread(vec![("op", Js::str(op))])).unwrap()
}

/// Text with object keys sorted and `undefined` keys left out.
fn text(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> =
                    entries.iter().map(|(k, v)| (k.clone(), sort(v))).collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    sort(value).stringify().unwrap_or_else(|| "null".into())
}

/// Every recorded `cases` row passed as is answers its `answer` field.
fn replay(cases: &str, op: &str, answer: &str) {
    for case in golden(cases) {
        assert_eq!(text(&ask(op, &case, vec![])), text(&case.prop(answer)), "{}", text(&case));
    }
}

#[test]
fn cached_reads_are_used_the_same_way() {
    replay("cacheReads", "cacheRead", "state");
    replay("details", "detailLifetime", "lifetime");
    replay("checks", "checksLifetime", "lifetime");
}

#[test]
fn list_pages_hold_the_same_pull_requests() {
    let author = |pr: &Js, key: &str| pr.prop("author").prop(key);
    let prs: Vec<Js> = golden("list")
        .iter()
        .map(|pr| {
            let (name, id) = (author(pr, "displayName"), author(pr, "id"));
            pr.spread(vec![("authorName", name), ("authorId", id)])
        })
        .collect();
    for case in golden("pages") {
        let shown = ask("listPage", &case.prop("page"), vec![("prs", Js::Arr(prs.clone()))]);
        assert_eq!(text(&shown), text(&case.prop("shown")), "{}", text(&case.prop("page")));
    }
}

#[test]
fn provider_failures_answer_the_same_status() {
    for case in golden("errors") {
        let failure = case.prop("failure");
        let status = [
            failure.prop("status"),
            failure.prop("statusCode"),
            failure.prop("cause").prop("statusCode"),
        ]
        .into_iter()
        .find(|status| !status.is_nullish())
        .unwrap_or(Js::Null);
        for write in [false, true] {
            let patch = vec![
                ("write", Js::Bool(write)),
                ("isError", Js::Bool(failure.prop("thrown").is_nullish())),
                ("status", status.clone()),
            ];
            let expected = case.prop(if write { "write" } else { "read" });
            let answer = ask("errorStatus", &failure, patch);
            assert_eq!(text(&answer), text(&expected), "{}", text(&case));
        }
    }
    replay("missing", "missingCommit", "missing");
}

#[test]
fn merges_are_refused_for_the_same_reasons() {
    for case in golden("merges") {
        let state = case.prop("pr").prop("mergeability").prop("state");
        let patch = vec![
            ("prId", Js::str("7")),
            ("pr", case.prop("pr").spread(vec![("mergeState", state)])),
            ("expectedHeadSha", case.prop("expected")),
        ];
        let refusal = ask("mergeRefusal", &case, patch);
        assert_eq!(text(&refusal), text(&case.prop("refusal")), "{}", text(&case));
    }
    replay("viewers", "viewerIsAuthor", "isAuthor");
}

#[test]
fn checks_snapshots_match() {
    for case in golden("snapshots") {
        let answer = ask("checksSnapshot", &case, vec![]);
        let kept = answer.prop("stable").truthy();
        let checks = if kept { case.prop("checks") } else { Js::Arr(vec![]) };
        let snapshot = answer.prop("snapshot").spread(vec![("checks", checks)]);
        assert_eq!(text(&snapshot), text(&case.prop("snapshot")));
    }
}

#[test]
fn patches_belong_to_the_same_source() {
    for case in golden("patches") {
        match run(&case.spread(vec![("op", Js::str("patchSource"))])) {
            Ok(source) => assert_eq!(text(&source), text(&case.prop("source"))),
            Err(error) => assert_eq!(Js::Str(error), case.prop("error"), "{}", text(&case)),
        }
    }
}

#[test]
fn file_rules_match() {
    for case in golden("replaces") {
        let files = arr(&case.prop("files"));
        let lines = |file: &Js| {
            let targets = arr(&file.prop("targets"));
            Js::Arr(targets.iter().map(|target| target.prop("line")).collect())
        };
        let files = files.iter().map(|file| file.spread(vec![("lines", lines(file))])).collect();
        let problem = ask("replaceProblem", &case, vec![("files", Js::Arr(files))]);
        assert_eq!(text(&problem), text(&case.prop("problem")), "{}", text(&case));
    }
    replay("replaceErrors", "replaceErrorKind", "kind");
    replay("explorer", "explorerChange", "change");
}
