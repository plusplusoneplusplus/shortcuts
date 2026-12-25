//! Replays what coc's `server/git` TypeScript answered before it moved here
//! (`fixtures/git_rules/golden.json`).

use std::cell::RefCell;

use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::git_rules;
use coc_native_core::server_git::safe_pull::{check, pull, Outcome, Repository};

fn golden() -> Js {
    Js::parse(include_str!("fixtures/git_rules/golden.json")).expect("golden")
}

fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => panic!("a list, got {value:?}"),
    }
}

#[test]
fn answers_match_the_typescript() {
    let cases = list(golden().prop("cases"));
    assert!(cases.len() > 1000);
    for case in cases {
        let op = case.prop("op");
        let answer = git_rules::run(&op).expect("a known rule");
        let expected = case.prop("value").to_json();
        assert_eq!(answer.stringify(), Some(expected), "{}", op.to_json());
    }
    assert!(git_rules::run(&Js::obj(vec![("op", Js::str("nope"))])).is_err());
}

/// A repository that answers from a script and notes what it was asked.
struct Scripted {
    script: Js,
    operations: RefCell<Vec<Js>>,
    heads: RefCell<Vec<Js>>,
    calls: RefCell<Vec<Js>>,
}

impl Scripted {
    fn new(script: Js) -> Self {
        let queue = |key: &str| RefCell::new(list(script.prop(key)));
        let (operations, heads) = (queue("operations"), queue("heads"));
        Scripted { script, operations, heads, calls: RefCell::default() }
    }

    /// Notes the call; `{ throws }` is a command that could not run.
    fn answer(&self, call: &str, value: Js) -> Result<Js, String> {
        self.calls.borrow_mut().push(Js::str(call));
        match value.prop("throws") {
            Js::Str(message) => Err(message),
            _ => Ok(value),
        }
    }

    fn outcome(&self, call: &str) -> Result<Outcome, String> {
        let value = self.answer(call, self.script.prop(call))?;
        let error = Some(value.prop("error")).filter(Js::truthy).map(|error| error.js_string());
        Ok(Outcome { success: value.prop("success").truthy(), error, output: None })
    }
}

impl Repository for Scripted {
    fn change_stages(&self) -> Result<Vec<String>, String> {
        let stages = self.answer("changes", self.script.prop("changes"))?;
        Ok(list(stages).iter().map(Js::js_string).collect())
    }
    fn operation(&self) -> Result<String, String> {
        let next = self.operations.borrow_mut().remove(0);
        self.answer("operation", next).map(|operation| operation.js_string())
    }
    fn abort_rebase(&self) -> Result<Outcome, String> {
        self.outcome("abort")
    }
    fn pull(&self) -> Result<Outcome, String> {
        self.outcome("pull")
    }
    fn head(&self) -> Result<String, String> {
        let next = self.heads.borrow_mut().remove(0);
        self.answer("head", next).map(|head| head.js_string())
    }
}

#[test]
fn safe_pulls_match_the_typescript() {
    let pulls = list(golden().prop("pulls"));
    assert!(pulls.len() > 500);
    for case in pulls {
        let repo = Scripted::new(case.prop("script"));
        let (result, job) = match check(&repo) {
            Some(skip) => (skip.to_js(), Js::Null),
            None => {
                let (result, job) = pull(&repo);
                (result.to_js(), job.to_js())
            }
        };
        let name = case.prop("script").to_json();
        assert_eq!(result.stringify(), case.prop("result").stringify(), "{name}");
        assert_eq!(job.stringify(), case.prop("job").stringify(), "{name}");
        assert_eq!(Js::Arr(repo.calls.take()).to_json(), case.prop("calls").to_json(), "{name}");
    }
}
