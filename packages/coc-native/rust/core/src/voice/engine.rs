//! The voice service's decisions: engine status, the model list, which
//! engine transcribes a clip (warm whisper-server first, whisper-cli as the
//! fallback, or Foundry Local), and the prompt whisper gets.

use std::fs;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use super::dictation::{extract_dictation_terms, whisper_prompt_with_terms, MAX_DICTATION_TERMS};
use super::foundry::{discover_foundry_endpoint, transcribe_with_foundry};
use super::install::{
    whisper_install_state, whisper_installer, InstallState, HOMEBREW_INSTALL_COMMAND,
};
use super::models::{download_error, download_progress, ensure_whisper_model, DownloadProgress};
use super::proc::{self, RunOutcome, Tail};
use super::server::{ServerKey, WhisperServerPool, WHISPER_SERVER_IDLE_MS};
use super::whisper::{
    clean_whisper_output, find_managed_whisper_binary, find_whisper_binary,
    find_whisper_server_binary, is_whisper_model, trim_voice_prompt, whisper_language,
    whisper_model_path, DEFAULT_WHISPER_MODEL, MAX_VOICE_PROMPT_CHARS, WHISPER_MODEL_INFO,
};

/// `voice` in the CoC config.
#[derive(Clone, Debug, Default)]
pub struct VoiceConfig {
    pub enabled: Option<bool>,
    /// `whisper-cpp` (default) or `foundry-local`.
    pub engine: Option<String>,
    pub model: Option<String>,
    pub whisper_path: Option<String>,
    pub language: Option<String>,
    pub foundry_model: Option<String>,
}

impl VoiceConfig {
    fn is_foundry(&self) -> bool {
        self.engine.as_deref() == Some("foundry-local")
    }

    fn engine(&self) -> String {
        self.engine.clone().unwrap_or_else(|| "whisper-cpp".into())
    }

    fn model(&self) -> &str {
        self.model.as_deref().filter(|m| is_whisper_model(m)).unwrap_or(DEFAULT_WHISPER_MODEL)
    }

    fn foundry_model(&self) -> String {
        self.foundry_model.clone().unwrap_or_else(|| "whisper-tiny".into())
    }

    fn whisper_path(&self) -> Option<&str> {
        self.whisper_path.as_deref().filter(|p| !p.is_empty())
    }
}

pub const WHISPER_INSTALL_HINT: &str = "whisper.cpp was not found. Install it with one click in Admin > Voice, or set voice.whisperPath in the CoC config.";
pub const FOUNDRY_NOT_RUNNING: &str =
    "Foundry Local is not running on this machine. Start it with: foundry service start";

/// whisper-cli from voice.whisperPath, PATH and common dirs, else a CoC-managed install.
fn resolve_whisper_binary(data_dir: &str, config: &VoiceConfig) -> Option<String> {
    find_whisper_binary(config.whisper_path()).or_else(|| {
        if config.whisper_path().is_some() {
            None
        } else {
            find_managed_whisper_binary(data_dir, cfg!(windows))
        }
    })
}

/// What `Server.voice` reports.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct VoiceStatus {
    pub enabled: bool,
    pub engine: String,
    pub ready: bool,
    pub model_downloaded: Option<bool>,
    pub download: Option<DownloadProgress>,
    pub model: String,
    pub problem: Option<String>,
    pub live: bool,
}

pub fn voice_status(data_dir: &str, config: &VoiceConfig) -> VoiceStatus {
    let enabled = config.enabled == Some(true);
    if config.is_foundry() {
        let endpoint = if enabled { discover_foundry_endpoint() } else { None };
        return VoiceStatus {
            enabled,
            engine: "foundry-local".into(),
            ready: endpoint.is_some(),
            model: config.foundry_model(),
            live: false,
            problem: (enabled && endpoint.is_none()).then(|| FOUNDRY_NOT_RUNNING.into()),
            ..Default::default()
        };
    }
    let model = config.model();
    let binary = resolve_whisper_binary(data_dir, config);
    VoiceStatus {
        enabled,
        engine: "whisper-cpp".into(),
        ready: binary.is_some(),
        live: find_whisper_server_binary(binary.as_deref()).is_some(),
        model: model.into(),
        model_downloaded: Some(fs::metadata(whisper_model_path(data_dir, model)).is_ok()),
        download: download_progress(data_dir, model),
        problem: binary.is_none().then(|| WHISPER_INSTALL_HINT.into()),
    }
}

/// One model row of Admin > Voice.
#[derive(Clone, Debug, PartialEq)]
pub struct VoiceModelEntry {
    pub id: String,
    pub size_mb: u32,
    pub english_only: bool,
    pub note: String,
    pub recommended: bool,
    pub downloaded: bool,
    pub size_bytes: Option<f64>,
    pub download: Option<DownloadProgress>,
    pub error: Option<String>,
}

/// The model list with the install state.
#[derive(Clone, Debug, PartialEq)]
pub struct VoiceModels {
    pub selected: String,
    pub engine: String,
    pub binary: Option<String>,
    pub problem: Option<String>,
    pub installer: String,
    pub homebrew_install_command: Option<String>,
    pub install: Option<InstallState>,
    pub models: Vec<VoiceModelEntry>,
}

/// `platform` is the install target's `process.platform`.
pub fn list_voice_models(data_dir: &str, config: &VoiceConfig, platform: &str) -> VoiceModels {
    let binary = resolve_whisper_binary(data_dir, config);
    let installer = whisper_installer(platform);
    VoiceModels {
        selected: config.model().into(),
        engine: config.engine(),
        problem: binary.is_none().then(|| WHISPER_INSTALL_HINT.into()),
        binary,
        installer: installer.into(),
        homebrew_install_command: (installer == "brew").then(|| HOMEBREW_INSTALL_COMMAND.into()),
        install: whisper_install_state(data_dir),
        models: WHISPER_MODEL_INFO
            .iter()
            .map(|info| {
                let size_bytes = fs::metadata(whisper_model_path(data_dir, info.id))
                    .ok()
                    .map(|m| m.len() as f64);
                VoiceModelEntry {
                    id: info.id.into(),
                    size_mb: info.size_mb,
                    english_only: info.english_only,
                    note: info.note.into(),
                    recommended: info.recommended,
                    downloaded: size_bytes.is_some(),
                    size_bytes,
                    download: download_progress(data_dir, info.id),
                    error: download_error(data_dir, info.id),
                }
            })
            .collect(),
    }
}

/// Terms put in whisper's glossary; the rest of the prompt is the text before the clip.
const GLOSSARY_TERMS: usize = 25;
/// Context longer than this is cut to its latest part before terms are pulled from it.
const MAX_CONTEXT_CHARS: usize = 50_000;

/// The terms of the text around a dictation (its latest 50,000 chars).
pub fn context_terms(context: Option<&str>) -> Vec<String> {
    extract_dictation_terms(
        super::js::tail16(context.unwrap_or(""), MAX_CONTEXT_CHARS),
        MAX_DICTATION_TERMS,
    )
}

/// Whisper's prompt for a clip: a glossary from the context, then the text
/// said or typed before the clip. Returns the prompt and the context terms.
pub fn transcribe_prompt(
    raw_prompt: Option<&str>,
    context: Option<&str>,
) -> (Option<String>, Vec<String>) {
    let terms = context_terms(context);
    let before = trim_voice_prompt(raw_prompt, 600);
    let glossary: Vec<String> = terms.iter().take(GLOSSARY_TERMS).cloned().collect();
    let prompt = trim_voice_prompt(
        whisper_prompt_with_terms(&glossary, before.as_deref()).as_deref(),
        MAX_VOICE_PROMPT_CHARS,
    );
    (prompt, terms)
}

/// Large models on a CPU can take a while on a long clip.
const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(300);

/// Transcribe one WAV clip with a local whisper.cpp process.
pub fn run_whisper(
    binary: &str,
    model_path: &str,
    language: &str,
    wav: &[u8],
    prompt: Option<&str>,
    timeout: Option<Duration>,
) -> Result<String, String> {
    let dir = tempfile::Builder::new().prefix("coc-voice-").tempdir().map_err(|e| e.to_string())?;
    let wav_path = dir.path().join("clip.wav");
    fs::write(&wav_path, wav).map_err(|e| e.to_string())?;
    let mut args: Vec<String> = vec![
        "-m".into(),
        model_path.into(),
        "-f".into(),
        wav_path.to_string_lossy().into_owned(),
        "-l".into(),
        language.into(),
        "-nt".into(),
        "-np".into(),
    ];
    if let Some(prompt) = prompt.filter(|p| !p.is_empty()) {
        args.push("--prompt".into());
        args.push(prompt.into());
    }
    match proc::run(
        binary,
        &args,
        None,
        timeout.unwrap_or(TRANSCRIBE_TIMEOUT),
        Tail::new(0),
        Tail::new(0),
    ) {
        RunOutcome::Exited { code: Some(0), stdout, .. } => Ok(clean_whisper_output(&stdout)),
        RunOutcome::Exited { code, stderr, .. } => Err(format!(
            "whisper.cpp exited with code {}: {}",
            proc::code_text(code),
            proc::last_lines(&stderr, 3)
        )),
        RunOutcome::TimedOut { .. } => Err("Transcription timed out".into()),
        RunOutcome::SpawnFailed(message) => Err(message),
    }
}

/// Why a transcription failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TranscribeError {
    /// The setup is wrong; the message says how to fix it.
    User(String),
    /// The engine failed.
    Failed(String),
}

/// A transcript, with the warm server's error when it failed and whisper-cli
/// was used instead (the caller logs it).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Transcript {
    pub text: String,
    pub server_error: Option<String>,
}

static SHARED_POOL: LazyLock<Arc<WhisperServerPool>> =
    LazyLock::new(|| WhisperServerPool::new(Duration::from_millis(WHISPER_SERVER_IDLE_MS)));

/// The process-wide warm-server pool.
pub fn shared_whisper_server_pool() -> Arc<WhisperServerPool> {
    Arc::clone(&SHARED_POOL)
}

/// Transcribe `wav` with the configured engine. `model_base_url` overrides
/// where a missing model is downloaded from.
pub fn transcribe_with_engine(
    data_dir: &str,
    config: &VoiceConfig,
    wav: &[u8],
    prompt: Option<&str>,
    pool: &WhisperServerPool,
    model_base_url: Option<&str>,
) -> Result<Transcript, TranscribeError> {
    if config.is_foundry() {
        let endpoint = discover_foundry_endpoint()
            .ok_or_else(|| TranscribeError::User(FOUNDRY_NOT_RUNNING.into()))?;
        return transcribe_with_foundry(&endpoint, &config.foundry_model(), wav, prompt)
            .map(|text| Transcript { text, server_error: None })
            .map_err(TranscribeError::Failed);
    }
    let binary = resolve_whisper_binary(data_dir, config)
        .ok_or_else(|| TranscribeError::User(WHISPER_INSTALL_HINT.into()))?;
    let model = config.model();
    let model_path =
        ensure_whisper_model(data_dir, model, model_base_url).map_err(TranscribeError::Failed)?;
    let language = whisper_language(model, config.language.as_deref());
    // Prefer the warm whisper-server (model stays loaded between clips); fall
    // back to a one-shot whisper-cli run when it is missing or fails.
    let mut server_error = None;
    if let Some(server) = find_whisper_server_binary(Some(&binary)) {
        let key = ServerKey {
            binary: server,
            model_path: model_path.clone(),
            language: language.clone(),
        };
        match pool.transcribe(&key, wav, prompt) {
            Ok(text) => return Ok(Transcript { text, server_error: None }),
            Err(error) => server_error = Some(error),
        }
    }
    run_whisper(&binary, &model_path, &language, wav, prompt, None)
        .map(|text| Transcript { text, server_error })
        .map_err(TranscribeError::Failed)
}
