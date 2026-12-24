//! With `COC_STORE_OWNER_VOICE=server` and
//! `COC_SERVICE_OWNER_SERVER_SERVICE=server` the front answers the voice
//! methods of `ServerService`, and gives Node the same operations. The engines
//! themselves are tested in coc-native-core.

mod common;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_native_core::voice::whisper::whisper_model_path;
use coc_server::voice::Voice;
use common::Front;
use serde_json::{json, Value};

fn wav(length: usize) -> String {
    let mut wav = vec![0u8; length];
    wav[..4].copy_from_slice(b"RIFF");
    wav[8..12].copy_from_slice(b"WAVE");
    BASE64_STANDARD.encode(wav)
}

fn context(dir: &tempfile::TempDir, config: Value) -> Value {
    json!({ "dataDir": dir.path(), "config": config })
}

/// A host that is not there, so no test reaches the real one.
fn offline() -> Voice {
    Voice::with_model_host("http://127.0.0.1:1".into())
}

#[tokio::test]
async fn refuses_a_clip_as_node_does() {
    let dir = tempfile::tempdir().unwrap();
    let on = context(&dir, json!({ "enabled": true, "whisperPath": "/no/such/whisper" }));
    let front = Front::with_voice(offline(), on, "").await;
    let transcribe =
        |audio: String| front.rpc("ServerService/TranscribeVoice", json!({ "audio": audio }));
    let not_wav = transcribe(BASE64_STANDARD.encode([1u8; 64])).await;
    assert_eq!(
        not_wav,
        json!({ "code": "invalid_argument", "message": "Expected a WAV recording" })
    );
    // Far over the limit of the other methods, and still answered here.
    let no_engine = transcribe(wav(1024 * 1024)).await;
    assert_eq!(no_engine["code"], "unavailable");
    let too_long = transcribe(wav(25 * 1024 * 1024 + 1)).await;
    assert_eq!(too_long["message"], "Recording is too long");
    assert!(front.node_got().iter().all(|(path, _)| path.ends_with("/query/voice-context")));
    // Longer than anything read here.
    assert_eq!(transcribe(wav(28 * 1024 * 1024)).await, json!("node"));

    let off = Front::with_voice(offline(), context(&dir, json!({})), "").await;
    let disabled = off.rpc("ServerService/TranscribeVoice", json!({ "audio": wav(64) })).await;
    assert_eq!(
        disabled,
        json!({ "code": "failed_precondition", "message": "Voice dictation is disabled" })
    );
}

#[cfg(unix)]
#[tokio::test]
async fn transcribes_with_the_learned_fixes_and_the_terms_around() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let cli = dir.path().join("whisper-cli");
    std::fs::write(&cli, "#!/bin/sh\necho 'push the cock app to get hub'\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    let model = whisper_model_path(&dir.path().to_string_lossy(), "tiny.en");
    std::fs::create_dir_all(std::path::Path::new(&model).parent().unwrap()).unwrap();
    std::fs::write(&model, "model").unwrap();
    let config = json!({ "enabled": true, "whisperPath": cli, "model": "tiny.en" });
    let context = context(&dir, config);
    let front = Front::with_voice(offline(), context.clone(), "").await;

    // One correction comes from the page, the other through Node.
    let sent = json!({ "dictated": "open the cock app", "sent": "open the CoC app" });
    let recorded = front.rpc("ServerService/RecordDictationFix", sent).await;
    assert_eq!(recorded, json!({ "recorded": 1 }));
    let clip = json!({ "audio": wav(64), "context": "The PR is on GitHub." });
    let once = front.rpc("ServerService/TranscribeVoice", clip.clone()).await;
    assert_eq!(once, json!({ "text": "push the cock app to GitHub" }));
    let mut again = context.clone();
    again["dictated"] = "the cock server".into();
    again["sent"] = "the CoC server".into();
    let recorded = front.store("voice/record-fix", again).await;
    assert_eq!(recorded, json!({ "result": { "value": 1 } }));
    let mut through_node = context;
    through_node["audio"] = wav(64).into();
    let twice = front.store("voice/transcribe", through_node).await;
    assert_eq!(twice, json!({ "result": { "value": "push the CoC app to get hub" } }));
}

#[tokio::test]
async fn asks_nodes_ai_model_for_the_last_fixes() {
    let dir = tempfile::tempdir().unwrap();
    let reply = r#"[{"find":"sink","replace":"sync"}]"#;
    let front = Front::with_voice(offline(), context(&dir, json!({})), reply).await;
    let fix = |text: &str| {
        let request = json!({ "text": text, "context": "The PR is on GitHub." });
        front.rpc("ServerService/FixDictation", request)
    };
    let fixed = fix("sink it to get hub").await;
    assert_eq!(fixed, json!({ "text": "sync it to GitHub", "terms": ["GitHub"] }));
    let asked = front.node_got().pop().unwrap();
    assert!(asked.0.ends_with("/query/dictation-ai"));
    assert!(asked.1.contains("<terms>GitHub</terms>"), "{}", asked.1);

    // Nothing to fix, too much to fix in time, and an AI model that is gone.
    assert_eq!(fix(" ").await, json!({ "text": " ", "terms": ["GitHub"] }));
    let long = "sink ".repeat(1201);
    assert_eq!(fix(&long).await["text"], long);
    let asked = front.node_got();
    assert!(asked.iter().all(|(path, _)| path.ends_with("/query/voice-context")));

    let no_ai = context(&dir, json!({ "aiFixes": false }));
    let front = Front::with_voice(offline(), no_ai, reply).await;
    let request = json!({ "text": "sink it" });
    let fixed = front.rpc("ServerService/FixDictation", request).await;
    assert_eq!(fixed, json!({ "text": "sink it" }));
}

#[tokio::test]
async fn asks_copilot_itself_when_it_starts_the_agents_tools() {
    let dir = tempfile::tempdir().unwrap();
    let reply = r#"[{"find":"sink","replace":"sync"}]"#;
    let request = json!({ "text": "sink it to get hub", "context": "The PR is on GitHub." });
    for (reply, text) in [(reply, "sync it to GitHub"), ("no idea", "sink it to GitHub")] {
        let front = Front::with_voice_and_cli(offline(), context(&dir, json!({})), reply).await;
        let fixed = front.rpc("ServerService/FixDictation", request.clone()).await;
        assert_eq!(fixed, json!({ "text": text, "terms": ["GitHub"] }));
        assert!(front.node_got().iter().all(|(path, _)| !path.ends_with("/dictation-ai")));
    }
}

#[tokio::test]
async fn installs_and_deletes_models_and_shows_node_the_same_state() {
    let dir = tempfile::tempdir().unwrap();
    let config = json!({ "enabled": true, "model": "tiny", "whisperPath": "/no/such/whisper" });
    let context = context(&dir, config);
    let front = Front::with_voice(offline(), context.clone(), "").await;
    let unknown = json!({ "code": "invalid_argument", "message": "Unknown model" });
    for method in ["InstallVoice", "DeleteVoiceModel"] {
        let method = format!("ServerService/{method}");
        assert_eq!(front.rpc(&method, json!({ "model": "huge" })).await, unknown);
    }
    let refused = front.store("voice/delete-model", {
        let mut body = context.clone();
        body["model"] = "huge".into();
        body
    });
    let refused = refused.await;
    assert_eq!(
        refused["result"]["error"],
        json!({ "kind": "invalid", "message": "Unknown model" })
    );

    let started = front.rpc("ServerService/InstallVoice", json!({ "model": "tiny" })).await;
    assert_eq!(started["voice"]["model"], "tiny");
    // The host is not there: Node sees why the download that started here failed.
    let mut error = Value::Null;
    for _ in 0..100 {
        let status = front.store("voice/status", context.clone()).await;
        let voice: Value =
            serde_json::from_str(status["result"]["value"].as_str().unwrap()).unwrap();
        let models = voice["models"].as_array().unwrap();
        error = models.iter().find(|model| model["id"] == "tiny").unwrap()["error"].clone();
        if !error.is_null() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(error.is_string(), "{error}");

    let model = whisper_model_path(&dir.path().to_string_lossy(), "tiny");
    std::fs::create_dir_all(std::path::Path::new(&model).parent().unwrap()).unwrap();
    std::fs::write(&model, "model").unwrap();
    let deleted = front.rpc("ServerService/DeleteVoiceModel", json!({ "model": "tiny" })).await;
    assert!(deleted["voice"]["modelDownloaded"].is_null());
    assert!(!std::path::Path::new(&model).exists());
}

#[tokio::test]
async fn says_so_when_node_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::with_voice(offline(), context(&dir, json!({})), "").await;
    front.set_node_down(true);
    let answer = front.rpc("ServerService/FixDictation", json!({ "text": "x" })).await;
    assert_eq!(answer["code"], "unavailable");
}
