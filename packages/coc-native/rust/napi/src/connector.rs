//! N-API binding for the messaging connectors' text logic: the shared command
//! grammar and help, and WhatsApp's message layouts and chunking.
//!
//! Synchronous: each call is a few anchored regexes or string joins over one
//! message, cheaper than an `AsyncTask` round trip, and the TypeScript it
//! replaced was synchronous too. Help crosses as styled segments because the
//! caller's formatters are JavaScript functions.

use coc_native_core::connector::commands::{
    help_command_segments, help_segments, parse_command, HelpCommand, HelpSegment, Platform,
    COMMAND_SPECS, MODE_SPECS,
};
use coc_native_core::connector::media;
use coc_native_core::connector::whatsapp::{
    chunk_text, format_outbound, format_question, strip_global_prefix, Outbound, Question,
};
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn platform(name: Option<String>) -> Option<Platform> {
    name.as_deref().and_then(Platform::from_name)
}

/// One parsed message, flattened; the wrapper rebuilds the tagged union.
#[napi(object)]
pub struct NativeMessagingCommand {
    /// `list-repos`, `select-repo`, …, `chat`, `chat-explicit` or `invalid`.
    #[napi(js_name = "type")]
    pub kind: String,
    pub args: String,
    /// `chat-explicit` only.
    pub chat_id: Option<String>,
    /// `chat`/`chat-explicit` with a mode prefix only.
    pub mode: Option<String>,
    /// `list-topics` only.
    pub verbose: Option<bool>,
}

/// Parse one inbound message with the shared grammar. `platform` (`teams` or
/// `whatsapp`) enables that connector's platform-limited commands;
/// `fixedTeamsChannel` applies with `teams` only.
#[napi]
pub fn parse_messaging_command(
    text: String,
    platform_name: Option<String>,
    fixed_teams_channel: Option<bool>,
) -> NativeMessagingCommand {
    let parsed =
        parse_command(&text, platform(platform_name), fixed_teams_channel.unwrap_or(false));
    NativeMessagingCommand {
        kind: parsed.kind,
        args: parsed.args,
        chat_id: parsed.chat_id,
        mode: parsed.mode,
        verbose: parsed.verbose,
    }
}

/// One control command's help entry.
#[napi(object)]
pub struct NativeMessagingCommandSpec {
    #[napi(js_name = "type")]
    pub kind: String,
    pub group: String,
    pub usage: String,
    pub summary: String,
    pub example: Option<String>,
    /// Only these connectors parse and advertise the command; all when unset.
    pub platforms: Option<Vec<String>>,
}

/// Every control command, in parse and help order.
#[napi]
pub fn messaging_command_specs() -> Vec<NativeMessagingCommandSpec> {
    COMMAND_SPECS
        .iter()
        .map(|spec| NativeMessagingCommandSpec {
            kind: spec.kind.into(),
            group: spec.group.into(),
            usage: spec.usage.into(),
            summary: spec.summary.into(),
            example: spec.example.map(Into::into),
            platforms: spec.platforms.map(|list| list.iter().map(|p| p.name().into()).collect()),
        })
        .collect()
}

/// A chat mode prefix and its help summary.
#[napi(object)]
pub struct NativeMessagingModeSpec {
    pub mode: String,
    pub summary: String,
}

/// The chat mode prefixes, in help order.
#[napi]
pub fn messaging_mode_specs() -> Vec<NativeMessagingModeSpec> {
    MODE_SPECS
        .iter()
        .map(|(mode, summary)| NativeMessagingModeSpec {
            mode: (*mode).into(),
            summary: (*summary).into(),
        })
        .collect()
}

/// One run of help text.
#[napi(object)]
pub struct NativeHelpSegment {
    /// `text` (literal), `escape`, `strong` or `code`.
    pub style: String,
    pub text: String,
    /// For `strong`/`code` without that formatter: apply `escape` rather than
    /// leaving the text as is.
    pub escape_fallback: bool,
}

fn segments(list: Vec<HelpSegment>) -> Vec<NativeHelpSegment> {
    list.into_iter()
        .map(|s| NativeHelpSegment {
            style: s.style.name().into(),
            text: s.text,
            escape_fallback: s.escape_fallback,
        })
        .collect()
}

/// The connectors' help as styled segments.
#[napi]
pub fn messaging_help_segments(
    platform_name: Option<String>,
    fixed_teams_channel: Option<bool>,
) -> Vec<NativeHelpSegment> {
    segments(help_segments(platform(platform_name), fixed_teams_channel.unwrap_or(false)))
}

/// A help entry supplied by a consumer with its own grammar.
#[napi(object)]
pub struct NativeHelpCommandSpec {
    pub group: String,
    pub usage: String,
    pub summary: String,
    pub example: Option<String>,
}

/// The grouped command layout for `specs`, as styled segments.
#[napi]
pub fn messaging_help_command_segments(
    specs: Vec<NativeHelpCommandSpec>,
) -> Vec<NativeHelpSegment> {
    let commands: Vec<HelpCommand> = specs
        .into_iter()
        .map(|s| HelpCommand {
            group: s.group,
            usage: s.usage,
            summary: s.summary,
            example: s.example,
        })
        .collect();
    segments(help_command_segments(&commands))
}

/// A container turn relayed to WhatsApp.
#[napi(object)]
pub struct NativeWhatsAppOutbound {
    pub role: String,
    pub agent: String,
    pub repo: String,
    pub title: String,
    pub content: String,
    pub user_name: Option<String>,
}

/// Bold sender, agent/repo/title lines, then the message.
#[napi]
pub fn format_whats_app_outbound(turn: NativeWhatsAppOutbound) -> String {
    format_outbound(&Outbound {
        role: &turn.role,
        agent: &turn.agent,
        repo: &turn.repo,
        title: &turn.title,
        content: &turn.content,
        user_name: turn.user_name.as_deref(),
    })
}

/// A question asked over WhatsApp.
#[napi(object)]
pub struct NativeWhatsAppQuestion {
    pub progress: Option<String>,
    pub question: String,
    pub options: Vec<String>,
    pub draft: Option<String>,
    pub hint: String,
}

/// Bold question lines, one option per line, an optional quoted draft, then
/// the reply hint.
#[napi]
pub fn format_whats_app_question(question: NativeWhatsAppQuestion) -> String {
    format_question(&Question {
        progress: question.progress.as_deref(),
        question: &question.question,
        options: &question.options,
        draft: question.draft.as_deref(),
        hint: &question.hint,
    })
}

/// Split into chunks of at most `limit` UTF-16 code units on natural
/// boundaries, keeping every character. Throws for a `limit` that is not an
/// integer of at least 2.
#[napi]
pub fn chunk_whats_app_text(text: String, limit: f64) -> Result<Vec<String>> {
    if !limit.is_finite() || limit.fract() != 0.0 || limit < 2.0 {
        return Err(Error::new(Status::InvalidArg, "Invalid WhatsApp chunk size"));
    }
    // Saturates: any limit past the text's length gives one chunk.
    Ok(chunk_text(&text, limit as usize))
}

/// The text after a leading `[global]` (any case) and whitespace, or `null`.
#[napi]
pub fn strip_whats_app_global_prefix(text: String) -> Option<String> {
    strip_global_prefix(&text).map(Into::into)
}

/// Whether the MIME type names a PNG, JPEG, GIF or WebP image (lowercase).
#[napi]
pub fn is_raster_image_mime_type(mime_type: String) -> bool {
    media::is_raster_image_mime_type(&mime_type)
}

/// Whether the bytes start with the signature of the declared raster type.
#[napi]
pub fn has_raster_image_signature(mime_type: String, data: Buffer) -> bool {
    media::has_raster_image_signature(&mime_type, &data)
}

/// `invalid` or `size-limit` for an outbound attachment that must not be
/// sent, `null` when it may be.
#[napi]
pub fn validate_whats_app_media(
    bytes: Buffer,
    filename: String,
    mime_type: String,
) -> Option<String> {
    media::validate_whatsapp_media(&bytes, &filename, &mime_type).map(Into::into)
}

/// The user-safe text of an image download error code, or `null`.
#[napi]
pub fn image_download_error_message(code: String) -> Option<String> {
    media::image_download_error_message(&code).map(Into::into)
}

/// The user-safe text of a WhatsApp attachment error code, or `null`.
#[napi]
pub fn whats_app_media_error_message(code: String) -> Option<String> {
    media::whatsapp_media_error_message(&code).map(Into::into)
}

/// The WhatsApp bot status for a connector status.
#[napi]
pub fn whats_app_bot_status(status: String) -> String {
    media::bot_status(&status).into()
}
