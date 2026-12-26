//! Every host operation that a turn's tools may ask for (`llm_tools`, and what
//! `agent_tools` passes on to the Node server) is answered when no Node server
//! runs, or is a known gap. Without an answer the agent is told that the
//! server "runs without Node", although the work may be done (an artifact that
//! was saved twice).
//!
//! The operations are read from the source, so a new tool can't be forgotten.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use regex::Regex;

/// Operations without an answer here, and why that is right.
const GAPS: [(&str, &str); 5] = [
    (
        "askUser.wait",
        "askUser.turn says `sensitive: false` here, so a secret question is refused before it \
         would wait; the page that takes a secret needs Node",
    ),
    (
        "chats.children",
        "never asked: the turns here have `can.summaries`, so project_threads reads \
         chats.summaries",
    ),
    (
        "chats.summarize",
        "never asked: search_conversations has `can.summarize: false` here, nothing summarizes \
         its hits without Node",
    ),
    (
        "pageComments.list",
        "never asked: reply_page_comment runs in agent_tools/documents.rs (page_service), not \
         in llm_tools",
    ),
    ("pageComments.save", "never asked: see pageComments.list"),
];

/// Dotted texts in `llm_tools` that are no operation.
const NOT_OPERATIONS: [&str; 2] = ["browser.cookies", "definitions.json"];

/// The files whose `match` answers operations without Node: the agents' own
/// tools ([`coc_server::agent_tools`]), and what Node would answer for them
/// (`own_turn_tools`, `own_pull_requests`, `own_projects`).
fn answering(server: &Path) -> Vec<PathBuf> {
    let src = server.join("src");
    let mut files = rust_files(&src.join("agent_tools"));
    let own = ["agent_tools.rs", "own_turn_tools.rs", "own_pull_requests.rs", "own_projects.rs"];
    files.extend(own.map(|file| src.join(file)));
    files
}

fn rust_files(folder: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(rust_files(&path));
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            files.push(path);
        }
    }
    files.sort();
    files
}

fn read(file: &Path) -> String {
    std::fs::read_to_string(file).unwrap()
}

/// The operations the tools ask for, with a file that asks.
fn asked(server: &Path) -> BTreeMap<String, PathBuf> {
    let dotted = Regex::new(r#""([a-z][A-Za-z]*\.[a-z][A-Za-z]*)""#).unwrap();
    let mut asked = BTreeMap::new();
    for file in rust_files(&server.join("../core/src/llm_tools")) {
        let text = read(&file);
        for found in dotted.captures_iter(&text) {
            let whole = found.get(0).unwrap();
            let (before, after) =
                (text[..whole.start()].trim_end(), text[whole.end()..].trim_start());
            // An arm of `run`: what a tool or the server runs, not what it asks.
            if after.starts_with("=>") || after.starts_with('|') || before.ends_with('|') {
                continue;
            }
            let name = &found[1];
            let domain = ["com", "us"].iter().any(|end| name.ends_with(&format!(".{end}")));
            if !domain && !NOT_OPERATIONS.contains(&name) {
                asked.entry(name.to_owned()).or_insert_with(|| file.clone());
            }
        }
    }
    // What the agents' tools pass on by name.
    let passed = Regex::new(r#"\.node\(\s*"([a-z][A-Za-z]*\.[a-z][A-Za-z]*)""#).unwrap();
    for file in rust_files(&server.join("src/agent_tools")) {
        for found in passed.captures_iter(&read(&file)) {
            asked.entry(found[1].to_owned()).or_insert_with(|| file.clone());
        }
    }
    asked
}

/// The file whose `match` answers `op`.
fn answered_in(op: &str, files: &[(PathBuf, String)]) -> Option<PathBuf> {
    let op = regex::escape(op);
    let arms = [
        format!(r#""{op}"\s*(=>|\|)"#),
        format!(r#"\|\s*"{op}""#),
        format!(r#"(^|[^\w])\("{op}","#),
        format!(r#"op == "{op}""#),
    ];
    let arms: Vec<Regex> =
        arms.iter().map(|arm| Regex::new(&format!("(?m){arm}")).unwrap()).collect();
    let found = files.iter().find(|(_, text)| arms.iter().any(|arm| arm.is_match(text)));
    found.map(|(file, _)| file.clone())
}

#[test]
fn every_operation_of_a_turns_tools_is_answered_without_node_or_a_known_gap() {
    let server = Path::new(env!("CARGO_MANIFEST_DIR"));
    let files: Vec<(PathBuf, String)> =
        answering(server).into_iter().map(|file| (file.clone(), read(&file))).collect();
    let asked = asked(server);
    // The scan still finds what it is about.
    for op in ["canvas.updated", "canvas.create", "pad.updated", "kusto.query", "chats.cancel"] {
        assert!(asked.contains_key(op), "{op} is no longer found among {asked:?}");
    }
    let mut missing = Vec::new();
    for (op, file) in &asked {
        let gap = GAPS.iter().any(|(gap, _)| gap == op);
        match (answered_in(op, &files), gap) {
            (Some(_), false) | (None, true) => {}
            (None, false) => missing.push(format!("{op} (asked in {})", file.display())),
            (Some(answer), true) => missing.push(format!(
                "{op} is answered in {} now: take it off the known gaps",
                answer.display()
            )),
        }
    }
    assert!(missing.is_empty(), "no answer without Node: {missing:#?}");
    for (gap, _) in GAPS {
        assert!(asked.contains_key(gap), "{gap} is no longer asked: take it off the known gaps");
    }
}
