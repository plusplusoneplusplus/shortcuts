//! N-API binding for voice dictation (`core::voice`): the dictation text
//! rules, the AI pass's prompt and edit checks, whisper.cpp model downloads
//! and install, the warm whisper-server pool and transcription. Text rules
//! are synchronous; anything that spawns, waits or downloads runs on a libuv
//! worker or a background thread. `src/voice.ts` wraps it.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_native_core::voice::{
    self, dictation_ai, engine, foundry, install, models, server, whisper,
};
use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::task::Blocking;

#[napi(object)]
#[derive(Clone)]
pub struct VoiceLearnedFix {
    pub heard: String,
    pub meant: String,
}

impl From<voice::LearnedFix> for VoiceLearnedFix {
    fn from(f: voice::LearnedFix) -> Self {
        Self { heard: f.heard, meant: f.meant }
    }
}

impl From<VoiceLearnedFix> for voice::LearnedFix {
    fn from(f: VoiceLearnedFix) -> Self {
        Self { heard: f.heard, meant: f.meant }
    }
}

#[napi(object)]
pub struct VoiceDictationEdit {
    pub find: String,
    pub replace: String,
}

/// A word speech engines tend to get wrong (GitHub, coc-ios, gpt4).
#[napi]
pub fn is_code_like_term(word: String) -> bool {
    voice::is_code_like_term(&word)
}

/// Names and code-like words in `context`, most frequent first (at most `max`, default 60).
#[napi]
pub fn extract_dictation_terms(context: String, max: Option<u32>) -> Vec<String> {
    voice::extract_dictation_terms(&context, max.map_or(voice::MAX_DICTATION_TERMS, |m| m as usize))
}

/// A rough sound-alike key: "get hub" and "GitHub" both give "gtb".
#[napi]
pub fn phonetic_key(text: String) -> String {
    voice::phonetic_key(&text)
}

/// Learned fixes, then code-like terms split into words or cased differently.
#[napi]
pub fn apply_dictation_fixes(
    text: String,
    terms: Vec<String>,
    fixes: Vec<VoiceLearnedFix>,
) -> String {
    let fixes: Vec<voice::LearnedFix> = fixes.into_iter().map(Into::into).collect();
    voice::apply_dictation_fixes(&text, &terms, &fixes)
}

/// Word runs the user changed between what was dictated and what was sent.
#[napi]
pub fn diff_dictation_fixes(dictated: String, sent: String) -> Vec<VoiceLearnedFix> {
    voice::diff_dictation_fixes(&dictated, &sent).into_iter().map(Into::into).collect()
}

/// Whisper's prompt: a glossary of the terms, then the text before the clip.
#[napi]
pub fn whisper_prompt_with_terms(terms: Vec<String>, prompt: Option<String>) -> Option<String> {
    voice::whisper_prompt_with_terms(&terms, prompt.as_deref())
}

/// The AI pass's prompt for `text`.
#[napi]
pub fn build_dictation_fix_prompt(
    text: String,
    context: Option<String>,
    terms: Vec<String>,
) -> String {
    voice::build_dictation_fix_prompt(&text, context.as_deref(), &terms)
}

/// The edits in the model's reply; none when it is not the JSON asked for.
#[napi]
pub fn parse_dictation_edits(reply: String) -> Vec<VoiceDictationEdit> {
    voice::parse_dictation_edits(&reply)
        .into_iter()
        .map(|e| VoiceDictationEdit { find: e.find, replace: e.replace })
        .collect()
}

/// Whether `meant` could have been heard as `heard`.
#[napi]
pub fn sounds_alike(heard: String, meant: String) -> bool {
    voice::sounds_alike(&heard, &meant)
}

/// `text` with the safe edits applied; the rest skipped.
#[napi]
pub fn apply_dictation_edits(text: String, edits: Vec<VoiceDictationEdit>) -> String {
    let edits: Vec<dictation_ai::DictationEdit> = edits
        .into_iter()
        .map(|e| dictation_ai::DictationEdit { find: e.find, replace: e.replace })
        .collect();
    voice::apply_dictation_edits(&text, &edits)
}

/// Learned fixes on this machine, kept in one JSON file.
#[napi]
pub struct DictationFixStore {
    store: Mutex<voice::DictationFixStore>,
}

#[napi]
impl DictationFixStore {
    #[napi(constructor)]
    pub fn new(file: String) -> Self {
        Self { store: Mutex::new(voice::DictationFixStore::new(PathBuf::from(file))) }
    }

    /// Fixes made often enough to apply, longest heard phrase first.
    #[napi]
    pub fn active(&self) -> Vec<VoiceLearnedFix> {
        self.store
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active()
            .into_iter()
            .map(Into::into)
            .collect()
    }

    /// Count the fixes between what was dictated and what was sent at `now`
    /// (ms); returns them. Throws when the file cannot be written.
    #[napi]
    pub fn record(&self, dictated: String, sent: String, now: f64) -> Result<Vec<VoiceLearnedFix>> {
        let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        store
            .record(&dictated, &sent, now)
            .map(|found| found.into_iter().map(Into::into).collect())
            .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }
}

#[napi]
pub fn clean_whisper_output(stdout: String) -> String {
    whisper::clean_whisper_output(&stdout)
}

#[napi]
pub fn whisper_language(model: String, language: Option<String>) -> String {
    whisper::whisper_language(&model, language.as_deref())
}

#[napi(object)]
pub struct WhisperModelInfo {
    pub id: String,
    #[napi(js_name = "sizeMB")]
    pub size_mb: u32,
    pub english_only: bool,
    pub note: String,
    pub recommended: Option<bool>,
}

/// The model catalog shown in Admin > Voice, fastest to most accurate.
#[napi]
pub fn whisper_model_catalog() -> Vec<WhisperModelInfo> {
    whisper::WHISPER_MODEL_INFO
        .iter()
        .map(|m| WhisperModelInfo {
            id: m.id.into(),
            size_mb: m.size_mb,
            english_only: m.english_only,
            note: m.note.into(),
            recommended: m.recommended.then_some(true),
        })
        .collect()
}

#[napi]
pub fn whisper_model_path(data_dir: String, model: String) -> String {
    whisper::whisper_model_path(&data_dir, &model)
}

/// The tail of `prompt` whisper can use (at most `max` chars, default 1000).
#[napi]
pub fn trim_voice_prompt(prompt: Option<String>, max: Option<u32>) -> Option<String> {
    whisper::trim_voice_prompt(
        prompt.as_deref(),
        max.map_or(whisper::MAX_VOICE_PROMPT_CHARS, |m| m as usize),
    )
}

#[napi]
pub fn is_wav(bytes: Buffer) -> bool {
    whisper::is_wav(&bytes)
}

#[napi]
pub fn parse_foundry_endpoint(output: String) -> Option<String> {
    whisper::parse_foundry_endpoint(&output)
}

#[napi]
pub fn pick_foundry_whisper_model(ids: Vec<String>, preferred: String) -> Option<String> {
    whisper::pick_foundry_whisper_model(&ids, &preferred)
}

/// The whisper.cpp CLI: the configured path, else on PATH or in common dirs.
#[napi]
pub fn find_whisper_binary(configured_path: Option<String>) -> Option<String> {
    whisper::find_whisper_binary(configured_path.as_deref())
}

/// `whisper-server` next to the whisper-cli binary, if it is there.
#[napi]
pub fn find_whisper_server_binary(cli_binary: Option<String>) -> Option<String> {
    whisper::find_whisper_server_binary(cli_binary.as_deref())
}

/// The whisper-cli inside a CoC-managed install, for `platform` (default this host).
#[napi]
pub fn find_managed_whisper_binary(data_dir: String, platform: Option<String>) -> Option<String> {
    let windows = platform.as_deref().unwrap_or(install::host_platform()) == "win32";
    whisper::find_managed_whisper_binary(&data_dir, windows)
}

/// `zip`, `brew` or `none` for `platform` (default this host).
#[napi]
pub fn whisper_installer(platform: Option<String>) -> String {
    install::whisper_installer(platform.as_deref().unwrap_or(install::host_platform())).into()
}

/// The terms of the text around a dictation.
#[napi]
pub fn voice_context_terms(context: Option<String>) -> Vec<String> {
    engine::context_terms(context.as_deref())
}

#[napi(object)]
pub struct VoiceTranscribePrompt {
    pub prompt: Option<String>,
    pub terms: Vec<String>,
}

/// Whisper's prompt for a clip (a glossary from `context`, then the text
/// before the clip), with the context terms.
#[napi]
pub fn voice_transcribe_prompt(
    raw_prompt: Option<String>,
    context: Option<String>,
) -> VoiceTranscribePrompt {
    let (prompt, terms) = engine::transcribe_prompt(raw_prompt.as_deref(), context.as_deref());
    VoiceTranscribePrompt { prompt, terms }
}

/// `voice` in the CoC config.
#[napi(object)]
#[derive(Clone, Default)]
pub struct VoiceEngineConfig {
    pub enabled: Option<bool>,
    pub engine: Option<String>,
    pub model: Option<String>,
    pub whisper_path: Option<String>,
    pub language: Option<String>,
    pub foundry_model: Option<String>,
}

impl From<VoiceEngineConfig> for engine::VoiceConfig {
    fn from(c: VoiceEngineConfig) -> Self {
        Self {
            enabled: c.enabled,
            engine: c.engine,
            model: c.model,
            whisper_path: c.whisper_path,
            language: c.language,
            foundry_model: c.foundry_model,
        }
    }
}

#[napi(object)]
pub struct WhisperDownloadProgress {
    pub received_bytes: f64,
    pub total_bytes: Option<f64>,
}

fn progress(p: models::DownloadProgress) -> WhisperDownloadProgress {
    WhisperDownloadProgress { received_bytes: p.received_bytes, total_bytes: p.total_bytes }
}

#[napi(object)]
pub struct VoiceEngineStatus {
    pub enabled: bool,
    pub engine: String,
    pub ready: bool,
    pub model_downloaded: Option<bool>,
    pub download: Option<WhisperDownloadProgress>,
    pub model: String,
    pub problem: Option<String>,
    pub live: bool,
}

/// Engine status (Foundry Local is probed with `foundry service status`).
#[napi(ts_return_type = "Promise<VoiceEngineStatus>")]
pub fn voice_status(
    data_dir: String,
    config: VoiceEngineConfig,
) -> AsyncTask<Blocking<VoiceEngineStatus>> {
    AsyncTask::new(Blocking::new(move || {
        let s = engine::voice_status(&data_dir, &config.into());
        Ok(VoiceEngineStatus {
            enabled: s.enabled,
            engine: s.engine,
            ready: s.ready,
            model_downloaded: s.model_downloaded,
            download: s.download.map(progress),
            model: s.model,
            problem: s.problem,
            live: s.live,
        })
    }))
}

#[napi(object)]
pub struct WhisperInstallState {
    pub status: String,
    pub step: String,
    pub received_bytes: Option<f64>,
    pub total_bytes: Option<f64>,
    pub error: Option<String>,
}

fn install_state(s: install::InstallState) -> WhisperInstallState {
    WhisperInstallState {
        status: s.status.into(),
        step: s.step,
        received_bytes: s.received_bytes,
        total_bytes: s.total_bytes,
        error: s.error,
    }
}

#[napi(object)]
pub struct VoiceModelEntry {
    pub id: String,
    #[napi(js_name = "sizeMB")]
    pub size_mb: u32,
    pub english_only: bool,
    pub note: String,
    pub recommended: bool,
    pub downloaded: bool,
    pub size_bytes: Option<f64>,
    pub download: Option<WhisperDownloadProgress>,
    pub error: Option<String>,
}

#[napi(object)]
pub struct VoiceModelsList {
    pub selected: String,
    pub engine: String,
    pub binary: Option<String>,
    pub problem: Option<String>,
    pub installer: String,
    pub homebrew_install_command: Option<String>,
    pub install: Option<WhisperInstallState>,
    pub models: Vec<VoiceModelEntry>,
}

/// The model list with downloads and the install state; `platform` is the
/// install target (default this host).
#[napi]
pub fn voice_models(
    data_dir: String,
    config: VoiceEngineConfig,
    platform: Option<String>,
) -> VoiceModelsList {
    let list = engine::list_voice_models(
        &data_dir,
        &config.into(),
        platform.as_deref().unwrap_or(install::host_platform()),
    );
    VoiceModelsList {
        selected: list.selected,
        engine: list.engine,
        binary: list.binary,
        problem: list.problem,
        installer: list.installer,
        homebrew_install_command: list.homebrew_install_command,
        install: list.install.map(install_state),
        models: list
            .models
            .into_iter()
            .map(|m| VoiceModelEntry {
                id: m.id,
                size_mb: m.size_mb,
                english_only: m.english_only,
                note: m.note,
                recommended: m.recommended,
                downloaded: m.downloaded,
                size_bytes: m.size_bytes,
                download: m.download.map(progress),
                error: m.error,
            })
            .collect(),
    }
}

/// Bytes received so far for a model that is downloading.
#[napi]
pub fn whisper_download_progress(
    data_dir: String,
    model: String,
) -> Option<WhisperDownloadProgress> {
    models::download_progress(&data_dir, &model).map(progress)
}

/// The last download error for a model.
#[napi]
pub fn whisper_download_error(data_dir: String, model: String) -> Option<String> {
    models::download_error(&data_dir, &model)
}

/// Start a model download in the background (`baseUrl` overrides the host).
#[napi]
pub fn start_whisper_model_download(data_dir: String, model: String, base_url: Option<String>) {
    models::start_whisper_model_download(&data_dir, &model, base_url.as_deref());
}

/// Delete a downloaded model file. False while it is downloading.
#[napi]
pub fn delete_whisper_model(data_dir: String, model: String) -> bool {
    models::delete_whisper_model(&data_dir, &model)
}

/// Test overrides for the one-click install.
#[napi(object)]
#[derive(Default)]
pub struct WhisperInstallOptions {
    /// `process.platform` to install for.
    pub platform: Option<String>,
    pub zip_url: Option<String>,
    /// The `brew` to run; an empty string means Homebrew is missing.
    pub brew: Option<String>,
    pub tar: Option<String>,
}

/// Start the one-click install in the background. False when one runs already.
#[napi]
pub fn start_whisper_install(data_dir: String, options: Option<WhisperInstallOptions>) -> bool {
    let o = options.unwrap_or_default();
    let options = install::InstallOptions {
        platform: o.platform,
        zip_url: o.zip_url,
        brew: o.brew.map(|b| (!b.is_empty()).then_some(b)),
        tar: o.tar,
    };
    install::start_whisper_install(&data_dir, options).is_some()
}

/// The current or last install for this data dir.
#[napi]
pub fn whisper_install_state(data_dir: String) -> Option<WhisperInstallState> {
    install::whisper_install_state(&data_dir).map(install_state)
}

#[napi(object)]
pub struct WhisperServerKey {
    pub binary: String,
    pub model_path: String,
    pub language: String,
}

#[napi(object)]
pub struct VoiceTranscript {
    /// The transcript, when it worked.
    pub text: Option<String>,
    /// The setup is wrong; says how to fix it.
    pub user_error: Option<String>,
    /// The engine failed.
    pub error: Option<String>,
    /// The warm server failed and whisper-cli was used instead.
    pub server_error: Option<String>,
}

/// Transcribe a WAV clip on Foundry Local at `endpoint` (loopback only).
#[napi(ts_return_type = "Promise<string>")]
pub fn transcribe_with_foundry(
    endpoint: String,
    model: String,
    wav: Buffer,
    prompt: Option<String>,
) -> AsyncTask<Blocking<String>> {
    let wav = wav.to_vec();
    AsyncTask::new(Blocking::new(move || {
        foundry::transcribe_with_foundry(&endpoint, &model, &wav, prompt.as_deref())
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }))
}

/// One warm whisper-server at a time, keyed by binary + model + language.
#[napi]
pub struct WhisperServerPool {
    pool: Arc<server::WhisperServerPool>,
}

#[napi]
impl WhisperServerPool {
    /// A private pool that stops its server after `idleMs` (default 3 min).
    #[napi(constructor)]
    pub fn new(idle_ms: Option<f64>) -> Self {
        let idle = idle_ms.map_or(server::WHISPER_SERVER_IDLE_MS, |ms| ms.max(0.0) as u64);
        Self { pool: server::WhisperServerPool::new(Duration::from_millis(idle)) }
    }

    /// The process-wide pool.
    #[napi(factory)]
    pub fn shared() -> Self {
        Self { pool: engine::shared_whisper_server_pool() }
    }

    #[napi(getter)]
    pub fn is_running(&self) -> bool {
        self.pool.is_running()
    }

    #[napi]
    pub fn stop(&self) {
        self.pool.stop();
    }

    /// Transcribe a WAV clip on the warm server, starting it when needed.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn transcribe(
        &self,
        key: WhisperServerKey,
        wav: Buffer,
        prompt: Option<String>,
    ) -> AsyncTask<Blocking<String>> {
        let pool = Arc::clone(&self.pool);
        let wav = wav.to_vec();
        AsyncTask::new(Blocking::new(move || {
            let key = server::ServerKey {
                binary: key.binary,
                model_path: key.model_path,
                language: key.language,
            };
            pool.transcribe(&key, &wav, prompt.as_deref())
                .map_err(|e| Error::new(Status::GenericFailure, e))
        }))
    }

    /// Transcribe with the configured engine, using this pool for the warm
    /// server. Never rejects: the outcome is in the result.
    #[napi(ts_return_type = "Promise<VoiceTranscript>")]
    pub fn transcribe_voice(
        &self,
        data_dir: String,
        config: VoiceEngineConfig,
        wav: Buffer,
        prompt: Option<String>,
        model_base_url: Option<String>,
    ) -> AsyncTask<Blocking<VoiceTranscript>> {
        let pool = Arc::clone(&self.pool);
        let wav = wav.to_vec();
        AsyncTask::new(Blocking::new(move || {
            let result = engine::transcribe_with_engine(
                &data_dir,
                &config.into(),
                &wav,
                prompt.as_deref(),
                &pool,
                model_base_url.as_deref(),
            );
            Ok(match result {
                Ok(t) => VoiceTranscript {
                    text: Some(t.text),
                    user_error: None,
                    error: None,
                    server_error: t.server_error,
                },
                Err(engine::TranscribeError::User(m)) => VoiceTranscript {
                    text: None,
                    user_error: Some(m),
                    error: None,
                    server_error: None,
                },
                Err(engine::TranscribeError::Failed(m)) => VoiceTranscript {
                    text: None,
                    user_error: None,
                    error: Some(m),
                    server_error: None,
                },
            })
        }))
    }
}
