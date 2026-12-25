//! Past bugs found in real repositories.

use std::path::Path;
use std::process::Command;

use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::review_testing::cases::{self, Cases};
use coc_native_core::review_testing::folder;
use coc_native_core::review_testing::history::History;

#[path = "support/chat_database.rs"]
mod chat_database;

struct Repo(tempfile::TempDir);

impl Repo {
    fn new() -> Self {
        let repo = Self(tempfile::tempdir().unwrap());
        repo.git(&["init", "-q", "-b", "main"]);
        repo.commit("Start", &[("README.md", "hi\n")]);
        repo
    }

    fn path(&self) -> &Path {
        self.0.path()
    }

    fn git(&self, args: &[&str]) -> String {
        let names =
            ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false"];
        let output = Command::new("git").current_dir(self.path()).args(names).args(args).output();
        let output = output.unwrap();
        assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    fn commit(&self, message: &str, files: &[(&str, &str)]) {
        for (name, text) in files {
            let file = self.path().join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        self.git(&["add", "."]);
        self.git(&["commit", "-qm", message]);
    }

    /// (cause, fix) of every bug that is found.
    fn bugs(&self) -> Vec<(u32, u32)> {
        let git = self.open();
        let history = History::read(&git).unwrap();
        let traced = history.fixes().into_iter().filter_map(|fix| history.trace(fix).unwrap());
        traced.map(|bug| (bug.cause.number, bug.fix.number)).collect()
    }

    fn open(&self) -> RepoGit<'static> {
        RepoGit::open(self.path().to_string_lossy(), None)
    }
}

#[test]
fn a_fix_points_at_the_pull_request_that_wrote_what_it_removed() {
    let repo = Repo::new();
    repo.commit("Add totals (#1)", &[("src/a b.ts", "one();\nsum(1);\ntwo();\n")]);
    repo.commit("Add names (#2)", &[("src/names.ts", "name();\n")]);
    repo.commit("Fix totals (#3)", &[("src/a b.ts", "one();\nsum(2);\ntwo();\n")]);
    repo.commit("Fix a fix (#4)", &[("src/a b.ts", "one();\nsum(3);\ntwo();\n")]);
    assert_eq!(repo.bugs(), [(3, 4), (1, 3)]);

    let git = repo.open();
    let history = History::read(&git).unwrap();
    let bug = history.trace(history.fixes()[1]).unwrap().unwrap();
    assert_eq!((bug.cause.title.as_str(), bug.share), ("Add totals", 1.0));
    assert_eq!(repo.git(&["rev-parse", &format!("{}^", bug.cause.commit)]), bug.cause.base);
}

#[test]
fn a_merged_branch_counts_as_one_pull_request() {
    let repo = Repo::new();
    repo.git(&["checkout", "-qb", "work"]);
    repo.commit("wip", &[("a.rs", "one();\n")]);
    repo.commit("more", &[("a.rs", "one();\nbad();\n")]);
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&[
        "merge",
        "-q",
        "--no-ff",
        "-m",
        "Merge pull request #5 from me/work\n\nAdd a",
        "work",
    ]);
    repo.commit("Merged PR 6: Fix a", &[("a.rs", "one();\ngood();\n")]);
    assert_eq!(repo.bugs(), [(5, 6)]);
}

#[test]
fn a_fix_without_one_clear_cause_is_left_out() {
    let repo = Repo::new();
    repo.commit("One (#1)", &[("a.ts", "one();\n")]);
    repo.commit("Two (#2)", &[("b.ts", "two();\n")]);
    repo.commit("Direct push", &[("c.ts", "three();\n")]);
    repo.commit("Test (#3)", &[("a.test.ts", "expect(1);\n")]);
    let import: String = (0..3100).map(|line| format!("line{line}();\n")).collect();
    repo.commit("Import (#4)", &[("big.ts", &import)]);
    // Half each, no pull request, a test only, nothing removed, a huge change.
    repo.commit("Fix both (#5)", &[("a.ts", "1();\n"), ("b.ts", "2();\n")]);
    repo.commit("Fix three (#6)", &[("c.ts", "3();\n")]);
    repo.commit("Fix test (#7)", &[("a.test.ts", "expect(2);\n")]);
    repo.commit("Fix by adding (#8)", &[("d.ts", "four();\n")]);
    repo.commit("Fix import (#9)", &[("big.ts", &import.replace("line7();", "seven();"))]);
    assert_eq!(repo.bugs(), []);
}

#[test]
fn clean_pull_requests_are_as_large_and_were_never_fixed() {
    let repo = Repo::new();
    let lines = |name: &str, count: usize| format!("{name}();\n").repeat(count);
    repo.commit("Large (#1)", &[("large.ts", &lines("l", 90))]);
    repo.commit("Small (#2)", &[("small.ts", &lines("s", 4))]);
    repo.commit("Near (#3)", &[("near.ts", &lines("n", 11))]);
    repo.commit("Broken (#4)", &[("broken.ts", &lines("b", 10))]);
    repo.commit("Texts (#5)", &[("texts.md", &lines("t", 10))]);
    repo.commit("Also broken (#6)", &[("also.ts", &lines("a", 10))]);
    repo.commit("Fix it (#7)", &[("broken.ts", &lines("x", 10)), ("also.ts", "ok();\n")]);
    let git = repo.open();
    let history = History::read(&git).unwrap();
    let of = |number| history.merged.iter().find(|merged| merged.number == number).unwrap().clone();
    let clean = |causes: &[_]| -> Vec<u32> {
        history.clean_ones(causes).unwrap().iter().map(|merged| merged.number).collect()
    };
    assert_eq!(clean(&[of(4)]), [3]);
    assert_eq!(clean(&[of(4), of(6), of(4), of(4)]), [3, 2, 1]);
}

#[test]
fn a_clone_with_part_of_the_history_is_refused() {
    let repo = Repo::new();
    repo.commit("One (#1)", &[("a.ts", "one();\n")]);
    let clone = tempfile::tempdir().unwrap();
    let from = format!("file://{}", repo.path().to_string_lossy().replace('\\', "/"));
    let into = clone.path().join("c");
    repo.git(&["clone", "-q", "--depth", "1", &from, &into.to_string_lossy()]);
    let git = RepoGit::open(into.to_string_lossy(), None);
    let refused = History::read(&git).err().unwrap();
    assert!(refused.contains("git fetch --unshallow"), "{refused}");
}

#[test]
fn picked_cases_are_kept_per_repo() {
    let repo = Repo::new();
    repo.commit("One (#1)", &[("a.ts", "one();\n")]);
    repo.commit("Fix one (#2)", &[("a.ts", "1();\n")]);
    let git = repo.open();
    let history = History::read(&git).unwrap();
    let bug = history.trace(history.fixes()[0]).unwrap().unwrap();
    let picked = Cases { clean: vec![bug.fix.clone()], bugs: vec![bug] };

    let database = chat_database::open();
    cases::put(&database, "gh_a", &picked, 1).unwrap();
    assert_eq!(cases::get(&database, "gh_a").unwrap(), picked);
    assert_eq!(cases::get(&database, "gh_b").unwrap(), Cases::default());
}

#[test]
fn a_reviewer_sees_the_code_of_then_and_nothing_later() {
    let repo = Repo::new();
    repo.commit("Rules", &[("REVIEW.md", "Old rules\n"), ("src/kept.ts", "kept();\n")]);
    repo.commit("One (#1)", &[("src/a b.ts", "bad();\n"), ("REVIEW.md", "New rules\n")]);
    repo.commit("Fix one (#2)", &[("src/a b.ts", "good();\n"), ("later.ts", "later();\n")]);
    std::fs::write(repo.path().join("src/kept.ts"), "not committed").unwrap();
    let git = repo.open();
    let history = History::read(&git).unwrap();
    let bug = history.trace(history.fixes()[0]).unwrap().unwrap();
    let parent = tempfile::tempdir().unwrap();
    let parent = parent.path().join("reviews");

    let made = folder::for_review(&git, &bug.cause, &[], &parent).unwrap();
    let names = |folder: &Path| {
        let entries = std::fs::read_dir(folder).unwrap();
        let mut names: Vec<_> =
            entries.map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    };
    let read = |name: &str| std::fs::read_to_string(made.path().join(name)).unwrap();
    assert_eq!(names(made.path()), ["REVIEW.md", "change.diff", "code"]);
    assert_eq!(names(&made.path().join("code")), ["README.md", "REVIEW.md", "src"]);
    assert_eq!((read("code/src/a b.ts").trim(), read("REVIEW.md").trim()), ("bad();", "Old rules"));
    assert_eq!(read("code/src/kept.ts").trim(), "kept();");
    assert!(read("change.diff").contains("+bad();"));
    drop(made);
    assert!(names(&parent).is_empty());
    assert_eq!(repo.git(&["status", "--porcelain"]), "M src/kept.ts", "the repo is as it was");

    let check = folder::for_check(&git, &bug.cause, &bug.fix, "[]", &parent).unwrap();
    assert_eq!(names(check.path()), ["change.diff", "findings.json", "fix.diff"]);
}

#[test]
fn rules_are_learned_tested_and_committed_without_touching_the_checkout() {
    let repo = Repo::new();
    repo.commit("One (#1)", &[("a.ts", "bad();\n")]);
    repo.commit("Fix one (#2)", &[("a.ts", "good();\n"), ("REVIEW.md", "# Rules\n\n- Old\n")]);
    std::fs::write(repo.path().join("a.ts"), "not committed").unwrap();
    let git = repo.open();
    let history = History::read(&git).unwrap();
    let bug = history.trace(history.fixes()[0]).unwrap().unwrap();
    let parent = tempfile::tempdir().unwrap();
    let rules = ["Look at a.".to_owned()];

    let learn = folder::for_rules(&git, std::slice::from_ref(&bug), parent.path()).unwrap();
    let read = |name: &str| std::fs::read_to_string(learn.path().join(name)).unwrap();
    assert!(read("1/change.diff").contains("+bad();") && read("1/fix.diff").contains("-bad();"));
    assert!(read("REVIEW.md").contains("- Old"));

    let made = folder::for_review(&git, &bug.cause, &rules, parent.path()).unwrap();
    let given = std::fs::read_to_string(made.path().join("REVIEW.md")).unwrap();
    assert_eq!(given, "# Review rules\n\n- Look at a.\n", "the old code had no rules");

    // The committer is whoever the repo's Git says.
    repo.git(&["config", "user.name", "T"]);
    repo.git(&["config", "user.email", "t@example.com"]);
    let commit = folder::commit_rules(&git, &rules, "Add review rules", parent.path()).unwrap();
    assert_eq!(
        repo.git(&["show", &format!("{commit}:REVIEW.md")]),
        "# Rules\n\n- Old\n- Look at a."
    );
    assert_eq!(repo.git(&["diff", "--name-only", "main", &commit]), "REVIEW.md");
    assert_eq!(repo.git(&["log", "-1", "--format=%s %P", &commit]).split(' ').next(), Some("Add"));
    assert_eq!(repo.git(&["status", "--porcelain"]), "M a.ts");
}
