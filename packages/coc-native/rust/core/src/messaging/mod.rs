//! Text rules of coc's Teams and WhatsApp bridges
//! (`packages/coc/src/server/messaging`).
//!
//! - [`teams`]: outbound HTML with CoC's attribution, question posts, and
//!   answers split into bounded, independently valid replies.
//! - [`whatsapp`]: Markdown tables as phone-readable text and labeled chunks.
//! - [`questions`]: how a chat reply answers a relayed `ask_user` question,
//!   and the question's layout.
//! - [`relay`]: the failure text that is safe to send to a chat.
//! - [`topics`]: the topic, repo and remote-server lists, and what a `select`
//!   argument names.
//! - [`status`]: quota, Git status and compaction replies.
//! - [`notices`]: completion notices of jobs started from a chat.
//! - [`control`]: which bridge controls a conversation.
//! - `markdown`: the marked 12 lexer the first two render from.
//!
//! Pure and synchronous. Lengths and split points are UTF-16 code units or
//! UTF-8 bytes exactly where the TypeScript this replaced counted them;
//! `tests/messaging.rs` and `tests/messaging_commands.rs` replay its answers.

pub mod control;
mod grammar;
mod js;
mod markdown;
pub mod notices;
pub mod questions;
pub mod relay;
pub mod status;
pub mod teams;
pub mod topics;
pub mod whatsapp;

/// Block tokens of `text` with every quotation replaced by a line break, so a
/// quoted command is never taken for the sender's own.
pub fn without_blockquotes(text: &str) -> String {
    let tokens = markdown::lex(&js::units(text), false);
    let quoted = |token: &markdown::Token| token.kind == markdown::Kind::Blockquote;
    let mut out = js::Units::new();
    for token in &tokens {
        if quoted(token) {
            out.push(js::NL);
        } else {
            out.extend_from_slice(&token.raw);
        }
    }
    let out = js::string(&out);
    if tokens.first().is_some_and(quoted) {
        crate::connector::js::trim_start(&out).to_owned()
    } else {
        out
    }
}
