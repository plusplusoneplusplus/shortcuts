//! Voice dictation (`COC_STORE_OWNER_VOICE=server`): whisper.cpp's install and
//! model downloads, the warm `whisper-server`, and the corrections learned on
//! this machine. The logic is `coc_native_core::voice`, which the addon runs
//! when Node owns it. One process must have it: running downloads and the warm
//! server live in memory, and the learned fixes are read once and kept.
//!
//! `register` answers the voice methods of `ServerService`. The configuration
//! and the data folder come from Node on every call (`voice-context`). The AI
//! model for the last pass of `FixDictation` is asked here ([`Transforms`]) when
//! this process starts the agents' tools, else by Node (`dictation-ai`). Node
//! uses the same operations over the internal channel for `GetServer` with
//! `read_mask` `voice` and for the calls the registry leaves to it.
//!
//! Node's side is coc's `server/voice/{voice-ops,front-voice}.ts`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::{
    DeleteVoiceModelRequest, DeleteVoiceModelResponse, FixDictationRequest, FixDictationResponse,
    InstallVoiceRequest, InstallVoiceResponse, RecordDictationFixRequest,
    RecordDictationFixResponse, TranscribeVoiceRequest, TranscribeVoiceResponse,
    Voice as VoiceMessage, VoiceDownload, VoiceInstall, VoiceModel,
};
use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::voice::engine::{self, TranscribeError, VoiceConfig};
use coc_native_core::voice::{
    apply_dictation_edits, apply_dictation_fixes, build_dictation_fix_prompt, install, models,
    parse_dictation_edits, whisper, DictationFixStore, DICTATION_AI_MAX_TEXT_CHARS,
    DICTATION_AI_TIMEOUT_MS,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::internal::{self, ChannelError, ErrorCode};
use crate::json;
use crate::rpc::{self, Upstream};
use crate::services::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::transforms::{Transform, Transforms};

/// Node's `voice-context` query: the live configuration and the data folder.
const CONTEXT_QUERY: &str = "voice-context";
/// Node's `dictation-ai` query: a small AI model's reply to a prompt.
const AI_QUERY: &str = "dictation-ai";
/// The model asked here (coc's `ONE_SHOT_DEFAULT_MODEL`).
const AI_MODEL: &str = "gpt-6-luna";
/// 25 MB is about 13 minutes of 16 kHz 16-bit mono audio.
const MAX_AUDIO: usize = 25 * 1024 * 1024;
/// The largest `TranscribeVoice` body read here: [`MAX_AUDIO`] as base64, with
/// room for the text around it. Node refuses the longer ones.
const MAX_TRANSCRIBE_BODY: u64 = 36 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    data_dir: String,
    config: Config,
}

/// `voice` in the CoC config.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    enabled: Option<bool>,
    engine: Option<String>,
    model: Option<String>,
    whisper_path: Option<String>,
    language: Option<String>,
    foundry_model: Option<String>,
    ai_fixes: Option<bool>,
}

impl From<Config> for VoiceConfig {
    fn from(config: Config) -> Self {
        let Config { enabled, engine, model, whisper_path, language, foundry_model, ai_fixes: _ } =
            config;
        Self { enabled, engine, model, whisper_path, language, foundry_model }
    }
}

/// Why an operation failed, as Node's `VoiceOpError` names it.
#[derive(Clone, Copy)]
enum Kind {
    Disabled,
    Invalid,
    Busy,
    Downloading,
    Engine,
    Failed,
}

impl Kind {
    fn describe(self) -> (&'static str, Code) {
        match self {
            Kind::Disabled => ("disabled", Code::FailedPrecondition),
            Kind::Invalid => ("invalid", Code::InvalidArgument),
            Kind::Busy => ("busy", Code::AlreadyExists),
            Kind::Downloading => ("downloading", Code::FailedPrecondition),
            Kind::Engine => ("engine", Code::Unavailable),
            Kind::Failed => ("failed", Code::Internal),
        }
    }
}

struct Refusal {
    kind: Kind,
    message: String,
}

fn refuse<T>(kind: Kind, message: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal { kind, message: message.into() })
}

impl From<Refusal> for Answer {
    fn from(refusal: Refusal) -> Self {
        ConnectError::new(refusal.kind.describe().1, refusal.message).into()
    }
}

/// Dictated text with the learned fixes and the context's terms applied.
struct Fixed {
    text: String,
    terms: Vec<String>,
    /// What the AI model should know for its pass; `None` when there is none.
    known: Option<Vec<String>>,
}

/// The voice engines and the learned fixes of this process.
#[derive(Clone, Default)]
pub struct Voice {
    /// By data folder; there is one outside tests.
    fixes: Arc<Mutex<HashMap<String, DictationFixStore>>>,
    /// Where models come from instead of whisper.cpp's model host, for tests.
    model_host: Option<String>,
}

impl Voice {
    pub fn with_model_host(url: String) -> Self {
        Self { model_host: Some(url), ..Self::default() }
    }

    /// Stops the warm `whisper-server`, so that it never outlives this process.
    pub fn stop(&self) {
        engine::shared_whisper_server_pool().stop();
    }

    fn with_fixes<T>(&self, data_dir: &str, work: impl FnOnce(&mut DictationFixStore) -> T) -> T {
        let mut stores = self.fixes.lock().unwrap_or_else(PoisonError::into_inner);
        let open = || DictationFixStore::for_data_dir(Path::new(data_dir));
        work(stores.entry(data_dir.to_owned()).or_insert_with(open))
    }

    /// [`Self::status`] with `voice` of the live config.
    pub async fn status_with(&self, data_dir: String, config: &Js) -> Result<VoiceMessage, Answer> {
        let what = "reading the voice status";
        let config = config.stringify().unwrap_or_else(|| "{}".to_owned());
        let config = serde_json::from_str(&config).map_err(|error| failed(what, error))?;
        let voice = self.clone();
        let work = move || voice.status(Context { data_dir, config });
        tokio::task::spawn_blocking(work).await.map_err(|error| failed(what, error))
    }

    fn status(&self, context: Context) -> VoiceMessage {
        let config = context.config.into();
        let status = engine::voice_status(&context.data_dir, &config);
        let list = engine::list_voice_models(&context.data_dir, &config, install::host_platform());
        VoiceMessage {
            enabled: status.enabled,
            engine: status.engine,
            ready: status.ready,
            live: status.live,
            model: status.model,
            model_downloaded: status.model_downloaded.unwrap_or_default(),
            download: status.download.map(download),
            problem: status.problem.or(list.problem).unwrap_or_default(),
            binary: list.binary.unwrap_or_default(),
            installer: list.installer,
            homebrew_install_command: list.homebrew_install_command.unwrap_or_default(),
            install: list.install.map(|install| VoiceInstall {
                status: install.status.into(),
                step: install.step,
                received_bytes: bytes(install.received_bytes),
                total_bytes: bytes(install.total_bytes),
                error: install.error.unwrap_or_default(),
            }),
            models: list
                .models
                .into_iter()
                .map(|model| VoiceModel {
                    id: model.id,
                    size_mb: model.size_mb as i32,
                    english_only: model.english_only,
                    note: model.note,
                    recommended: model.recommended,
                    downloaded: model.downloaded,
                    size_bytes: bytes(model.size_bytes),
                    download: model.download.map(download),
                    error: model.error.unwrap_or_default(),
                })
                .collect(),
        }
    }

    /// Downloads `model` in the background, or with none installs whisper.cpp.
    fn install(&self, context: Context, model: &str) -> Result<VoiceMessage, Refusal> {
        let data_dir = &context.data_dir;
        if model.is_empty() {
            if install::start_whisper_install(data_dir, Default::default()).is_none() {
                return refuse(Kind::Busy, "whisper.cpp is already installing");
            }
        } else if whisper::is_whisper_model(model) {
            models::start_whisper_model_download(data_dir, model, self.model_host.as_deref());
        } else {
            return refuse(Kind::Invalid, "Unknown model");
        }
        Ok(self.status(context))
    }

    fn delete_model(&self, context: Context, model: &str) -> Result<VoiceMessage, Refusal> {
        if !whisper::is_whisper_model(model) {
            return refuse(Kind::Invalid, "Unknown model");
        }
        if !models::delete_whisper_model(&context.data_dir, model) {
            return refuse(Kind::Downloading, "The model is downloading");
        }
        Ok(self.status(context))
    }

    fn transcribe(
        &self,
        context: Context,
        wav: &[u8],
        before: &str,
        around: &str,
    ) -> Result<String, Refusal> {
        let Context { data_dir, config } = context;
        if config.enabled != Some(true) {
            return refuse(Kind::Disabled, "Voice dictation is disabled");
        }
        if wav.len() > MAX_AUDIO {
            return refuse(Kind::Invalid, "Recording is too long");
        }
        if !whisper::is_wav(wav) {
            return refuse(Kind::Invalid, "Expected a WAV recording");
        }
        let (prompt, terms) = engine::transcribe_prompt(Some(before), Some(around));
        let heard = engine::transcribe_with_engine(
            &data_dir,
            &config.into(),
            wav,
            prompt.as_deref(),
            &engine::shared_whisper_server_pool(),
            self.model_host.as_deref(),
        );
        let heard = match heard {
            Ok(heard) => heard,
            Err(TranscribeError::User(message)) => return refuse(Kind::Engine, message),
            Err(TranscribeError::Failed(error)) => {
                eprintln!("[coc-server] voice transcription failed: {error}");
                return refuse(Kind::Failed, format!("Transcription failed: {error}"));
            }
        };
        if let Some(error) = heard.server_error {
            eprintln!("[coc-server] whisper-server failed; using whisper-cli: {error}");
        }
        let fixes = self.with_fixes(&data_dir, DictationFixStore::active);
        Ok(apply_dictation_fixes(&heard.text, &terms, &fixes))
    }

    /// Everything of `FixDictation` but the AI model's pass.
    fn fix(&self, context: Context, text: String, around: &str) -> Fixed {
        let terms = engine::context_terms(Some(around));
        if js_trim(&text).is_empty() {
            return Fixed { text, terms, known: None };
        }
        let fixes = self.with_fixes(&context.data_dir, DictationFixStore::active);
        let text = apply_dictation_fixes(&text, &terms, &fixes);
        let known = (context.config.ai_fixes != Some(false)).then(|| {
            let mut known: Vec<String> = Vec::new();
            for word in fixes.into_iter().map(|fix| fix.meant).chain(terms.iter().cloned()) {
                if !known.contains(&word) {
                    known.push(word);
                }
            }
            known
        });
        Fixed { text, terms, known }
    }

    /// Counts the user's corrections; 0 when they could not be saved.
    fn record_fix(&self, context: Context, dictated: &str, sent: &str) -> usize {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let record = |fixes: &mut DictationFixStore| fixes.record(dictated, sent, now as f64);
        match self.with_fixes(&context.data_dir, record) {
            Ok(fixes) => fixes.len(),
            Err(error) => {
                eprintln!("[coc-server] could not save dictation fixes: {error}");
                0
            }
        }
    }

    /// Serve the operations on the internal channel. The body has the context
    /// beside the arguments; a refusal is an answer: `{ error: { kind, message } }`.
    pub fn register(&self, registry: &mut internal::Registry) {
        for (op, operation) in OPERATIONS {
            let voice = self.clone();
            registry.register(StoreId::Voice.as_str(), op, move |body| {
                let voice = voice.clone();
                async move {
                    let context = Context::deserialize(&body).map_err(|error| {
                        let message = format!("not a voice call: {error}");
                        ChannelError::new(ErrorCode::InvalidArgument, message)
                    })?;
                    let run = move || operation(&voice, context, &body);
                    let done = tokio::task::spawn_blocking(run).await;
                    let done = done.map_err(|error| {
                        ChannelError::new(ErrorCode::Internal, error.to_string())
                    })?;
                    Ok(match done {
                        Ok(value) => json!({ "value": value }),
                        Err(Refusal { kind, message }) => {
                            json!({ "error": { "kind": kind.describe().0, "message": message } })
                        }
                    })
                }
            });
        }
    }
}

type Operation = fn(&Voice, Context, &Value) -> Result<Value, Refusal>;

/// Node calls these; a `Voice` is answered as its JSON text.
const OPERATIONS: [(&str, Operation); 6] = [
    ("status", |voice, context, _| Ok(json::encode(&voice.status(context)).into())),
    ("install", |voice, context, body| {
        voice.install(context, text(body, "model")).map(|voice| json::encode(&voice).into())
    }),
    ("delete-model", |voice, context, body| {
        voice.delete_model(context, text(body, "model")).map(|voice| json::encode(&voice).into())
    }),
    ("transcribe", |voice, context, body| {
        let Ok(wav) = BASE64_STANDARD.decode(text(body, "audio")) else {
            return refuse(Kind::Invalid, "the audio is not base64");
        };
        let heard = voice.transcribe(context, &wav, text(body, "prompt"), text(body, "context"))?;
        Ok(heard.into())
    }),
    ("fix", |voice, context, body| {
        let fixed = voice.fix(context, text(body, "text").to_owned(), text(body, "context"));
        Ok(json!({ "text": fixed.text, "terms": fixed.terms, "known": fixed.known }))
    }),
    ("record-fix", |voice, context, body| {
        Ok(voice.record_fix(context, text(body, "dictated"), text(body, "sent")).into())
    }),
];

/// A text argument; one that was left out is empty, as in the RPCs.
fn text<'a>(body: &'a Value, key: &str) -> &'a str {
    body[key].as_str().unwrap_or_default()
}

fn bytes(count: Option<f64>) -> i64 {
    count.unwrap_or_default() as i64
}

fn download(progress: models::DownloadProgress) -> VoiceDownload {
    VoiceDownload {
        received_bytes: bytes(Some(progress.received_bytes)),
        total_bytes: bytes(progress.total_bytes),
    }
}

/// Serve the voice methods of `coc.v1.ServerService`.
pub fn register(
    registry: &mut Registry,
    node: &Upstream,
    voice: &Voice,
    transforms: Option<Transforms>,
) {
    let service = Service { node: node.clone(), voice: voice.clone(), transforms };
    macro_rules! serve {
        ($method:literal, $handler:ident) => {
            let handler = service.clone();
            registry.register_unary(concat!("coc.v1.ServerService/", $method), move |request| {
                let service = handler.clone();
                async move { service.$handler(request).await }
            });
        };
    }
    serve!("InstallVoice", install);
    serve!("DeleteVoiceModel", delete_model);
    serve!("TranscribeVoice", transcribe);
    serve!("FixDictation", fix);
    serve!("RecordDictationFix", record_fix);
    registry.allow_body("coc.v1.ServerService/TranscribeVoice", MAX_TRANSCRIBE_BODY);
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    voice: Voice,
    /// `None` when Node starts the agents' tools, and asks the AI model.
    transforms: Option<Transforms>,
}

impl Service {
    /// Runs `work` with the live configuration, off the async threads.
    async fn run<T: Send + 'static>(
        &self,
        what: &'static str,
        work: impl FnOnce(&Voice, Context) -> T + Send + 'static,
    ) -> Result<T, Answer> {
        let context = rpc::query_as(&self.node, CONTEXT_QUERY, &json!({}))
            .await
            .map_err(|error| node_query_failed(what, error))?;
        let voice = self.voice.clone();
        let done = tokio::task::spawn_blocking(move || work(&voice, context)).await;
        done.map_err(|error| failed(what, error))
    }

    async fn install(&self, req: InstallVoiceRequest) -> Result<InstallVoiceResponse, Answer> {
        let install = move |voice: &Voice, context| voice.install(context, &req.model);
        let voice = self.run("starting the voice install", install).await??;
        Ok(InstallVoiceResponse { voice: Some(voice) })
    }

    async fn delete_model(
        &self,
        req: DeleteVoiceModelRequest,
    ) -> Result<DeleteVoiceModelResponse, Answer> {
        let delete = move |voice: &Voice, context| voice.delete_model(context, &req.model);
        let voice = self.run("deleting the voice model", delete).await??;
        Ok(DeleteVoiceModelResponse { voice: Some(voice) })
    }

    async fn transcribe(
        &self,
        req: TranscribeVoiceRequest,
    ) -> Result<TranscribeVoiceResponse, Answer> {
        let transcribe = move |voice: &Voice, context| {
            voice.transcribe(context, &req.audio, &req.prompt, &req.context)
        };
        let text = self.run("transcribing the recording", transcribe).await??;
        Ok(TranscribeVoiceResponse { text })
    }

    async fn fix(&self, req: FixDictationRequest) -> Result<FixDictationResponse, Answer> {
        let around = req.context.clone();
        let fix = move |voice: &Voice, context| voice.fix(context, req.text, &around);
        let Fixed { mut text, terms, known } = self.run("fixing the dictation", fix).await?;
        if let Some(known) = known {
            text = self.ask_ai(text, &req.context, &known).await;
        }
        Ok(FixDictationResponse { text, terms })
    }

    /// `text` with the words the AI model says were misheard fixed. The method's
    /// contract is `text` itself when the model has no answer in time.
    async fn ask_ai(&self, text: String, around: &str, known: &[String]) -> String {
        if text.encode_utf16().count() > DICTATION_AI_MAX_TEXT_CHARS {
            return text;
        }
        let around = Some(around).filter(|around| !around.is_empty());
        let prompt = build_dictation_fix_prompt(&text, around, known);
        let limit = Duration::from_millis(DICTATION_AI_TIMEOUT_MS.into());
        if let Some(transforms) = &self.transforms {
            let asked = Transform { prompt, model: AI_MODEL.to_owned(), folder: None, limit };
            return match transforms.run(&self.node, asked).await {
                Ok(said) => apply_dictation_edits(&text, &parse_dictation_edits(&said.text)),
                Err(error) => {
                    eprintln!("[coc-server] no AI fixes for the dictation: {error}");
                    text
                }
            };
        }
        let prompt = json!({ "prompt": prompt });
        let asked = rpc::query(&self.node, AI_QUERY, &prompt);
        match tokio::time::timeout(limit, asked).await {
            Ok(Ok(answer)) => match answer["reply"].as_str() {
                Some(reply) => apply_dictation_edits(&text, &parse_dictation_edits(reply)),
                None => text,
            },
            Ok(Err(error)) => {
                eprintln!("[coc-server] asking the AI model for dictation fixes failed: {error}");
                text
            }
            Err(_) => text,
        }
    }

    async fn record_fix(
        &self,
        req: RecordDictationFixRequest,
    ) -> Result<RecordDictationFixResponse, Answer> {
        let record =
            move |voice: &Voice, context| voice.record_fix(context, &req.dictated, &req.sent);
        let recorded = self.run("saving the dictation fixes", record).await?;
        Ok(RecordDictationFixResponse { recorded: recorded as i32 })
    }
}
