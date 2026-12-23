//! Replays `fixtures/queue_support/golden.json`, recorded from coc's
//! pre-port queue helpers (see `generate-golden.cjs`): the implement-plan
//! PR-submit prompt, result parser and plan reference, `resolveTaskPrompt`
//! over files on disk, and `ImageBlobStore.loadImages`.

use std::fs;

use base64::Engine;
use coc_native_core::queue_support::image_blobs::load_images;
use coc_native_core::queue_support::pr_submit::{
    build_prompt, parse_result, plan_reference, validate, PromptInput, SubmitResult,
};
use coc_native_core::queue_support::task_prompt::resolve_task_prompt;
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    let text = include_str!("fixtures/queue_support/golden.json");
    Json::parse(text).expect("golden.json parses")
}

fn cases<'a>(golden: &'a Json, key: &str) -> &'a [Json] {
    golden.get(key).and_then(Json::as_array).expect(key)
}

fn s(value: &Json, key: &str) -> String {
    value.get(key).and_then(Json::as_str).expect(key).to_owned()
}

fn result_json(result: &SubmitResult) -> Json {
    let mut entries = vec![("status".to_owned(), Json::Str(result.status.into()))];
    if let Some(url) = &result.pr_url {
        entries.push(("prUrl".into(), Json::Str(url.clone())));
    }
    if let Some(n) = result.pr_number {
        entries.push(("prNumber".into(), Json::Num(n)));
    }
    if let Some(shas) = &result.commit_shas {
        entries
            .push(("commitShas".into(), Json::Arr(shas.iter().cloned().map(Json::Str).collect())));
    }
    if let Some(error) = &result.error {
        entries.push(("error".into(), Json::Str(error.clone())));
    }
    Json::Obj(entries)
}

fn decode(text: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(text).expect("base64")
}

#[test]
fn build_prompt_matches_golden() {
    let golden = golden();
    for case in cases(&golden, "buildPrompt") {
        let input = case.get("input").unwrap();
        let built = build_prompt(&PromptInput {
            baseline_sha: s(input, "baselineSha"),
            end_sha: s(input, "endSha"),
            commit_shas: input
                .get("commitShas")
                .and_then(Json::as_array)
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect(),
            plan_reference: s(input, "planReference"),
        });
        assert_eq!(built, s(case, "output"));
    }
}

#[test]
fn parse_result_matches_golden() {
    let golden = golden();
    for case in cases(&golden, "parseResult") {
        let response = s(case, "response");
        let expected = case.get("output").unwrap();
        let actual = match parse_result(&response) {
            Ok(result) => result,
            // V8 words a malformed block; the wrapper asks `JSON.parse`.
            Err(malformed)
                if expected
                    .get("error")
                    .and_then(Json::as_str)
                    .is_some_and(|e| e.starts_with("Malformed JSON: ")) =>
            {
                assert!(!malformed.raw.is_empty());
                continue;
            }
            // `JSON.parse` reads an out-of-range number as Infinity, which the
            // wrapper hands over as `null` (`JSON.stringify`).
            Err(malformed) if malformed.raw.contains("1e400") => {
                validate(&Json::parse(&malformed.raw.replace("1e400", "null")).unwrap())
            }
            Err(malformed) => {
                panic!("unexpected malformed block {:?} for {response:?}", malformed.raw)
            }
        };
        assert_eq!(result_json(&actual).stringify(), expected.stringify(), "response {response:?}");
    }
}

#[test]
fn plan_reference_matches_golden() {
    let golden = golden();
    for case in cases(&golden, "planReference") {
        let payload = case.get("payload").unwrap();
        assert_eq!(
            plan_reference(payload.get("context"), payload.get("prompt")),
            s(case, "output"),
            "payload {}",
            payload.stringify()
        );
    }
}

fn substitute(value: &Json, dir: &str) -> Json {
    match value {
        Json::Str(text) => Json::Str(text.replace("<dir>", dir)),
        Json::Arr(items) => Json::Arr(items.iter().map(|v| substitute(v, dir)).collect()),
        Json::Obj(entries) => {
            Json::Obj(entries.iter().map(|(k, v)| (k.clone(), substitute(v, dir))).collect())
        }
        other => other.clone(),
    }
}

fn canonical_dir(dir: &tempfile::TempDir) -> String {
    let path = fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
    path.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(path)
}

#[test]
fn resolve_task_prompt_matches_golden() {
    let golden = golden();
    for case in cases(&golden, "resolveTaskPrompt") {
        let tmp = tempfile::tempdir().unwrap();
        let dir = canonical_dir(&tmp);
        for sub in case.get("dirs").and_then(Json::as_array).unwrap() {
            fs::create_dir(tmp.path().join(sub.as_str().unwrap())).unwrap();
        }
        if let Some(Json::Obj(files)) = case.get("files") {
            for (name, content) in files {
                fs::write(tmp.path().join(name), decode(content.as_str().unwrap())).unwrap();
            }
        }
        let task = substitute(case.get("task").unwrap(), &dir);
        let row = resolve_task_prompt(
            &s(case, "taskId"),
            task.get("type").and_then(Json::as_str),
            task.get("payload"),
        );
        let actual = row
            .stringify()
            .replace(&Json::Str(dir.clone()).stringify().trim_matches('"').to_owned(), "<dir>");
        assert_eq!(actual, case.get("output").unwrap().stringify(), "task {}", s(case, "taskId"));
    }
}

/// Win32 flavour: drive-letter paths cross verbatim (no joining or
/// normalizing), whichever host reads them.
#[test]
fn resolve_task_prompt_keeps_windows_paths_verbatim() {
    let payload = Json::parse(
        r#"{"planFilePath":"Z:\\no-such\\plan.md","promptFilePath":"Z:/no-such/p.txt","prompt":"x"}"#,
    )
    .unwrap();
    let row = resolve_task_prompt("t", Some("chat"), Some(&payload));
    assert_eq!(
        row.stringify(),
        r#"{"taskId":"t","type":"chat","planFilePath":"Z:\\no-such\\plan.md","promptFilePath":"Z:/no-such/p.txt","resolvedPrompt":"=== Prompt ===\nx"}"#
    );
}

#[test]
fn load_images_matches_golden() {
    let golden = golden();
    for case in cases(&golden, "loadImages") {
        let tmp = tempfile::tempdir().unwrap();
        let path = match case.get("content") {
            Some(Json::Str(text)) if text == "dir" => tmp.path().to_path_buf(),
            Some(Json::Str(text)) => {
                let file = tmp.path().join("x.images.json");
                fs::write(&file, decode(text)).unwrap();
                file
            }
            _ => tmp.path().join("missing.images.json"),
        };
        let loaded = Json::Arr(load_images(&path.to_string_lossy()));
        assert_eq!(loaded.stringify(), case.get("output").unwrap().stringify());
    }
}
