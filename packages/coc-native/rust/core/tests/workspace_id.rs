//! Replays `fixtures/workspace_id/golden.json`: forge's pre-port
//! `computeWorkspaceId` with Node's POSIX and Windows `path.resolve`.

use coc_native_core::workspace_id::{compute_workspace_id, compute_workspace_id_for};
use serde::Deserialize;

const GOLDEN: &str = include_str!("fixtures/workspace_id/golden.json");

#[derive(Deserialize)]
struct Case {
    hostname: Option<String>,
    #[serde(rename = "rootPath")]
    root_path: String,
    id: String,
}

#[derive(Deserialize)]
struct Golden {
    posix: Vec<Case>,
    win32: Vec<Case>,
}

fn hostname(case: &Case) -> Option<&str> {
    case.hostname.as_deref().filter(|name| *name != "<undefined>")
}

#[test]
fn replays_pre_port_workspace_ids() {
    let golden: Golden = serde_json::from_str(GOLDEN).unwrap();
    let mut failures = Vec::new();
    for (win32, cases) in [(false, &golden.posix), (true, &golden.win32)] {
        assert!(cases.len() > 300);
        for case in cases {
            let id = compute_workspace_id_for(win32, hostname(case), &case.root_path);
            if id != case.id {
                failures.push(format!(
                    "win32={win32} {:?} {:?}: {id} != {}",
                    case.hostname, case.root_path, case.id
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{} mismatches:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn uses_this_platform_path_rules() {
    let golden: Golden = serde_json::from_str(GOLDEN).unwrap();
    let cases = if cfg!(windows) { &golden.win32 } else { &golden.posix };
    for case in cases {
        assert_eq!(compute_workspace_id(hostname(case), &case.root_path), case.id);
    }
}
