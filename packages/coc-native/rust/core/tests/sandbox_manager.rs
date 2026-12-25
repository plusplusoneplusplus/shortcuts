//! Replays `fixtures/sandbox_manager/golden.json`, recorded from the
//! pre-port TypeScript `SandboxManager` by `generate-golden.cjs`. The golden
//! uses POSIX paths, so it runs on Unix.
#![cfg(unix)]

use std::fs;
use std::path::Path;

use coc_native_core::sandbox_manager::{self as m, SetupInfo, StatusInput, StatusRecord};
use serde_json::{json, Value};

fn golden() -> Value {
    let text = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sandbox_manager/golden.json"),
    )
    .unwrap();
    serde_json::from_str(&text).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn opt_str(v: &Value) -> Option<&str> {
    v.as_str()
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64()
}

fn urls(record: &Value) -> Vec<String> {
    record["repos"].as_array().unwrap().iter().map(|r| s(&r["url"]).to_owned()).collect()
}

#[test]
fn location_matches_golden() {
    for case in golden()["location"].as_array().unwrap() {
        let got = m::resolve_location(
            "/data/coc",
            opt_str(&case["location"]),
            Path::new("/home/golden"),
            Path::new("/cwd"),
        );
        assert_eq!(got, s(&case["resolved"]), "{case}");
    }
}

#[test]
fn clone_path_matches_golden() {
    for case in golden()["clonePath"].as_array().unwrap() {
        let got = m::clone_path("/loc", s(&case["url"]));
        match case.get("path") {
            Some(path) => assert_eq!(got.unwrap(), s(path), "{case}"),
            None => assert_eq!(got.unwrap_err(), s(&case["error"]), "{case}"),
        }
    }
}

#[test]
fn repo_limits_match_golden() {
    for case in golden()["repoLimits"].as_array().unwrap() {
        let got: Vec<Value> =
            m::repo_limits(s(&case["text"])).into_iter().map(|(k, v)| json!([k, v])).collect();
        let want: Vec<Value> = case["limits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| json!([pair[0], pair[1].as_f64().unwrap()]))
            .collect();
        assert_eq!(got, want, "{case}");
    }
}

#[test]
fn a_tiny_checkout_is_left_out_of_the_disk_message() {
    let gb = 1024f64.powi(3);
    let tiny = m::disk_shortfall(Some(4.2 * gb), 0.0, 1.0, 5.0 * gb, "/loc");
    assert_eq!(
        tiny.as_deref(),
        Some("Not enough disk space: 4.2 GB is free at /loc, but 5.0 GB must stay free (Admin > Sandboxes)")
    );
    let edge = m::disk_shortfall(Some(4.2 * gb), 0.0, 0.01 * gb, 5.0 * gb, "/loc");
    assert_eq!(
        edge.as_deref(),
        Some("Not enough disk space: the checkouts need 0.01 GB, 4.2 GB is free at /loc, and 5.0 GB must stay free (Admin > Sandboxes)")
    );
}

#[test]
fn checkout_bytes_match_golden() {
    for case in golden()["checkoutBytes"].as_array().unwrap() {
        assert_eq!(m::checkout_bytes(s(&case["text"])), case["bytes"].as_f64().unwrap(), "{case}");
    }
}

#[test]
fn disk_reservations_match_golden() {
    for case in golden()["reserve"].as_array().unwrap() {
        let got = m::disk_shortfall(
            num(&case["free"]),
            num(&case["held"]).unwrap(),
            num(&case["bytes"]).unwrap(),
            num(&case["reserve"]).unwrap(),
            "/loc",
        );
        assert_eq!(got.as_deref(), opt_str(&case["error"]), "{case}");
    }
}

fn opt(opts: &Value, key: &str) -> Option<f64> {
    opts.get(key).and_then(Value::as_f64)
}

#[test]
fn admission_matches_golden() {
    let g = golden();
    let fleets = g["fleets"].as_array().unwrap();
    for case in g["admission"].as_array().unwrap() {
        let records = fleets[case["fleet"].as_u64().unwrap() as usize].as_array().unwrap();
        let active: Vec<Vec<String>> = records
            .iter()
            .filter(|r| r["status"] != "removed" && r["status"] != "parked")
            .map(urls)
            .collect();
        let opts = &case["opts"];
        let requested: Vec<String> =
            case["requested"].as_array().unwrap().iter().map(|u| s(u).to_owned()).collect();
        let got = m::admission_error(
            &active,
            opt(opts, "maxSandboxes").unwrap_or(3.0),
            opt(opts, "maxPerRepo").unwrap_or(5.0),
            opts.get("repoLimits").and_then(Value::as_str).unwrap_or(""),
            &requested,
        );
        // The TypeScript rules compared fractional limits as is; the proved
        // ones (which CoC already used) round them down.
        if opts.get("repoLimits").and_then(Value::as_str).is_some_and(|t| t.contains("2.5"))
            || opt(opts, "maxSandboxes") == Some(2.5)
        {
            continue;
        }
        assert_eq!(got.as_deref(), opt_str(&case["error"]), "{case}");
        if case.get("error").is_some() {
            assert_eq!(case["status"], 429);
        }
    }
}

#[test]
fn status_matches_golden() {
    let g = golden();
    let fleets = g["fleets"].as_array().unwrap();
    for case in g["status"].as_array().unwrap() {
        let records: Vec<&Value> = fleets[case["fleet"].as_u64().unwrap() as usize]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["status"] != "removed")
            .collect();
        let opts = &case["opts"];
        let want = &case["status"];
        let summary = m::status_summary(StatusInput {
            enabled: opts["enabled"].as_bool().unwrap(),
            free_bytes: opt(opts, "freeBytes"),
            min_free_bytes: opt(opts, "minFreeBytes").unwrap_or(0.0).max(0.0),
            max_sandboxes: opt(opts, "maxSandboxes").unwrap_or(3.0),
            max_per_repo: opt(opts, "maxPerRepo").unwrap_or(5.0),
            repo_limits: opts.get("repoLimits").and_then(Value::as_str).unwrap_or("").to_owned(),
            records: records
                .iter()
                .map(|r| StatusRecord { status: s(&r["status"]).to_owned(), urls: urls(r) })
                .collect(),
            cached: Vec::new(),
            auth_hosts: Vec::new(),
        });
        assert_eq!(summary.state, s(&want["state"]), "{case}");
        assert_eq!(summary.active, want["capacity"]["active"].as_f64().unwrap());
        assert_eq!(summary.preparing, want["capacity"]["preparing"].as_f64().unwrap());
        assert_eq!(summary.parked, want["capacity"]["parked"].as_f64().unwrap());
        let usage: Vec<Value> = summary
            .usage
            .iter()
            .map(|u| json!({ "repo": u.repo, "active": u.active, "limit": u.limit }))
            .collect();
        let want_usage: Vec<Value> = want["perRepo"]["usage"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| json!({ "repo": u["repo"], "active": u["active"].as_f64(), "limit": u["limit"].as_f64() }))
            .collect();
        assert_eq!(usage, want_usage, "{case}");
        let (max_busy, min_avail) = m::host_limits(
            opt(opts, "cpus").unwrap_or(8.0),
            opt(opts, "maxBusy"),
            opt(opts, "minAvail"),
        );
        assert_eq!(max_busy, want["host"]["maxBusy"].as_f64().unwrap(), "{case}");
        assert_eq!(min_avail, want["host"]["minAvailableMemBytes"].as_f64().unwrap(), "{case}");
    }
}

#[test]
fn status_sorts_hosts_by_code_units_and_repos_by_locale() {
    let summary = m::status_summary(StatusInput {
        enabled: true,
        free_bytes: None,
        min_free_bytes: 0.0,
        max_sandboxes: 3.0,
        max_per_repo: 5.0,
        repo_limits: String::new(),
        records: Vec::new(),
        cached: ["h.test/a_b/x", "h.test/a-b/x", "Z.test/q/r", "a.test/q/r"]
            .iter()
            .map(|repo| m::CachedRepo { repo: (*repo).into(), last_fetch_at: None })
            .collect(),
        auth_hosts: vec!["z.test".into(), "a.test".into()],
    });
    let repos: Vec<&str> = summary.cached.iter().map(|c| c.repo.as_str()).collect();
    assert_eq!(repos, ["a.test/q/r", "h.test/a_b/x", "h.test/a-b/x", "Z.test/q/r"]);
    assert_eq!(summary.hosts, ["Z.test", "a.test", "h.test", "z.test"]);
}

#[test]
fn network_env_matches_golden() {
    for case in golden()["networkEnv"].as_array().unwrap() {
        if case["env"] == "unparsed" {
            continue;
        }
        let url = s(&case["url"]);
        let parsed = coc_native_core::sandbox_repo_url::parse(url).unwrap();
        let header = opt_str(&case["header"]).filter(|h| !h.is_empty());
        let got = match header {
            Some(header) if m::wants_auth_header(&parsed.url) => {
                let mut map = serde_json::Map::new();
                for (k, v) in m::git_auth_env(&parsed.host, header) {
                    map.insert(k, Value::String(v));
                }
                Value::Object(map)
            }
            _ => Value::Null,
        };
        assert_eq!(got, case["env"], "{case}");
    }
}

#[test]
fn sweep_matches_golden() {
    let g = golden();
    let records = g["sweepRecords"].as_array().unwrap();
    let resolved: Vec<&str> = g["sweepResolved"].as_array().unwrap().iter().map(s).collect();
    const NOW: &str = "2026-12-01T00:00:00.000Z";
    for case in g["sweep"].as_array().unwrap() {
        let idle_days = case["idleDays"].as_f64().unwrap();
        let park_days = case["parkDays"].as_f64();
        let mut released = Vec::new();
        for record in records {
            let id = s(&record["id"]);
            let status = s(&record["status"]);
            if status == "removed" || status == "preparing" {
                continue;
            }
            let updated = s(&record["updatedAt"]);
            if status == "parked" {
                if m::parked_expired(opt_str(&record["parkedAt"]), updated, NOW, park_days) {
                    released.push(id);
                }
                continue;
            }
            let activity = match &g["sweepActivity"][id] {
                Value::String(t) if t == "Infinity" => f64::INFINITY,
                Value::Number(n) => n.as_f64().unwrap(),
                _ => 0.0,
            };
            if m::sandbox_idle(updated, activity, NOW, idle_days) || resolved.contains(&id) {
                released.push(id);
            }
        }
        let want: Vec<&str> = case["released"].as_array().unwrap().iter().map(s).collect();
        assert_eq!(released, want, "{case}");
    }
}

fn setup_json(setup: Option<SetupInfo>) -> Value {
    serde_json::to_value(setup).unwrap()
}

#[test]
fn setup_outcomes_match_golden() {
    let g = golden();
    let spares = g["spareCases"].as_array().unwrap();
    for case in g["setup"].as_array().unwrap() {
        let command = opt_str(&case["command"]);
        let copy_error =
            case["copyFails"].as_bool().unwrap().then(|| m::copy_error_message("EACCES: denied"));
        let si = case["spare"].as_u64().unwrap() as usize;
        let spare = &spares[si];
        let environment = (si == 1 || si >= 3).then_some("env");
        let spare_setup: Option<SetupInfo> =
            spare.get("setup").map(|v| serde_json::from_value(v.clone()).unwrap());
        let warm = m::reusable_warm_setup(
            spare_setup.as_ref(),
            spare.get("baseSha").and_then(Value::as_str),
            spare.get("environmentId").and_then(Value::as_str),
            Some("b1"),
            command,
            environment,
        );
        let run = &case["run"];
        let (ok, output) = if run == "throw" {
            (false, "spawn failed".to_owned())
        } else {
            (run["ok"].as_bool().unwrap(), s(&run["output"]).to_owned())
        };
        let ran = command.is_some() && warm.is_none();
        let got = m::setup_outcome(
            command,
            copy_error.as_deref(),
            warm.as_ref(),
            ran.then_some((ok, output.as_str())),
        );
        assert_eq!(setup_json(got), case["setup"], "{case}");
    }
}

#[test]
fn copy_candidates_match_golden() {
    let listings: [Vec<String>; 3] = [
        [
            "node_modules/",
            ".env",
            "dist/",
            "a/.git/x",
            ".git/",
            "sub/node_modules/",
            "build//",
            "",
            "notes.txt",
            "deep/a/b.log",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect(),
        (0..205).map(|i| format!("f{i}.log")).collect(),
        ["exists.env", "new.env", "nested/.env.local"].iter().map(|s| (*s).to_owned()).collect(),
    ];
    for case in golden()["copy"].as_array().unwrap() {
        let listing = &listings[case["listing"].as_u64().unwrap() as usize];
        let patterns: Vec<String> =
            case["patterns"].as_array().unwrap().iter().map(|p| s(p).to_owned()).collect();
        let text = format!("{}\0", listing.join("\0"));
        // The copy skips what already exists (`exists.env`) and stops at 200.
        let copied: Vec<String> = m::copy_candidates(&text, &patterns)
            .into_iter()
            .filter(|rel| rel != "exists.env")
            .take(m::MAX_COPIED)
            .collect();
        let want: Vec<String> =
            case["copied"].as_array().unwrap().iter().map(|c| s(c).to_owned()).collect();
        assert_eq!(copied, want, "{case}");
    }
}

#[test]
fn titles_match_golden() {
    for case in golden()["title"].as_array().unwrap() {
        let title = opt_str(&case["title"]);
        assert_eq!(m::record_title(title, "App"), s(&case["recordTitle"]), "{case}");
    }
}

#[test]
fn spare_state_files_round_trip_and_bad_ones_are_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let location = dir.path().to_string_lossy().into_owned();
    let clone = m::clone_path(&location, "https://h.test/a/app.git").unwrap();
    let file = m::warm_state_path(&location, &clone);
    let checkout = dir.path().join("sb0a1b/app");
    fs::create_dir_all(&checkout).unwrap();
    let spare = m::WarmSpare {
        id: "sb0a1b".into(),
        url: "https://h.test/a/app.git".into(),
        name: "app".into(),
        path: checkout.to_string_lossy().into_owned(),
        state: "ready".into(),
        environment_id: None,
        created_at: "2026-12-01T00:00:00.000Z".into(),
        base_sha: Some("abc".into()),
        setup: Some(SetupInfo { command: "make".into(), ok: true, output: None }),
    };
    m::write_spare(&file, &spare).unwrap();
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        format!(
            r#"{{"id":"sb0a1b","url":"https://h.test/a/app.git","name":"app","path":"{}","state":"ready","createdAt":"2026-12-01T00:00:00.000Z","baseSha":"abc","setup":{{"command":"make","ok":true}}}}"#,
            spare.path
        )
    );
    assert_eq!(m::read_spare(&file), Some(spare.clone()));
    let planned = vec![("https://h.test/a/app.git".to_owned(), "app".to_owned())];
    let candidates = m::spare_candidates(&location, &planned, &[]);
    assert_eq!(candidates.len(), 1);
    assert!(m::spare_candidates(&location, &planned, std::slice::from_ref(&file)).is_empty());
    assert_eq!(
        m::spare_root(&location, &spare).as_deref(),
        Some(dir.path().join("sb0a1b").to_str().unwrap())
    );
    fs::write(Path::new(&file).with_file_name("bad.json"), "{\"id\":1}").unwrap();
    assert_eq!(m::list_spares(&location).len(), 1);
    assert!(!Path::new(&file).with_file_name("bad.json").exists());
    assert!(m::claim_spare_file(&file));
    assert!(m::read_spare(&file).is_none());
}

#[test]
fn trash_entries_name_only_sandbox_folders() {
    let dir = tempfile::tempdir().unwrap();
    let location = dir.path().to_string_lossy().into_owned();
    assert!(m::trash_entries(&location).unwrap().is_empty());
    let trash = dir.path().join(m::TRASH_DIR);
    for name in ["sb0af-1700", "unrelated", "sbzz-1"] {
        fs::create_dir_all(trash.join(name)).unwrap();
    }
    fs::write(trash.join("sb01-2"), "file").unwrap();
    let entries = m::trash_entries(&location).unwrap();
    assert_eq!(
        entries,
        vec![("sb0af".to_owned(), trash.join("sb0af-1700").to_string_lossy().into_owned())]
    );
}

#[test]
fn disk_free_bytes_reads_the_nearest_existing_ancestor() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("a/b/c");
    let free = m::disk_free_bytes(missing.to_str().unwrap()).unwrap().unwrap();
    assert!(free > 0.0);
}

#[test]
fn worktrees_outside_the_root_are_left_out_and_unregistered_checkouts_refused() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("sb1");
    let mine = root.join("app");
    let other = dir.path().join("sb2/app");
    fs::create_dir_all(&mine).unwrap();
    fs::create_dir_all(&other).unwrap();
    fs::write(mine.join(".git"), "gitdir: x").unwrap();
    let porcelain = format!(
        "worktree {}\nbare\n\nworktree {}\nHEAD abc\nbranch refs/heads/coc/x\n\nworktree {}\nHEAD abc\ndetached\n",
        dir.path().join("clone.git").display(),
        mine.display(),
        other.display()
    );
    let (listed, real) =
        m::sandbox_worktrees(&porcelain, root.to_str().unwrap(), mine.to_str().unwrap(), "app")
            .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].branch.as_deref(), Some("coc/x"));
    assert_eq!(real, fs::canonicalize(&mine).unwrap().to_string_lossy());
    fs::remove_file(mine.join(".git")).unwrap();
    let error =
        m::sandbox_worktrees(&porcelain, root.to_str().unwrap(), mine.to_str().unwrap(), "app")
            .unwrap_err();
    assert!(error.contains("missing Git metadata"));
}
