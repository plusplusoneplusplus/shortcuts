//! Text rules of coc's Teams and WhatsApp bridges
//! (`packages/coc/src/server/messaging`).
//!
//! - [`teams`]: outbound HTML with CoC's attribution, question posts, and
//!   answers split into bounded, independently valid replies.
//! - [`whatsapp`]: Markdown tables as phone-readable text and labeled chunks.
//! - [`questions`]: how a chat reply answers a relayed `ask_user` question,
//!   and the question's layout.
//! - [`relay`]: the failure text that is safe to send to a chat.
//! - [`request_answer`]: a request's answer or failure in its chat's turns.
//! - [`topics`]: the topic, repo and remote-server lists, and what a `select`
//!   argument names.
//! - [`status`]: quota, Git status and compaction replies.
//! - [`notices`]: completion notices of jobs started from a chat.
//! - [`control`]: which bridge controls a conversation.
//! - [`whatsapp_state`], [`teams_state`]: the selections, bindings and request
//!   receipts each bridge saves; [`whatsapp_receipts`] is what coc-server keeps
//!   of WhatsApp's.
//! - [`teams_receipts`], [`teams_delivery`]: the requests the Teams answer relay
//!   took on, the chat each thread continues, and sending the answers.
//! - [`teams_chats`]: the Messages view's settings, and its ids in the local store.
//! - [`teams_reactions`], [`teams_own_commands`], [`teams_history`]: requests made
//!   with the Robot reaction or an own `@coc` message, and the chat history
//!   sent along with them.
//! - [`attempts`]: the Teams connection history.
//! - [`job_ledger`]: which completion notices are owed, sent or done.
//! - [`job_notices`]: the notices coc-server owes each job, as saved.
//! - [`echo`]: telling CoC's own messages from requests.
//! - [`incoming_images`]: saving a message's images for its chat turn.
//! - [`pending_images`]: images waiting for their instructions.
//! - `markdown`: the marked 12 lexer the first two render from.
//!
//! Synchronous; only the saved state touches files or the database. Lengths and split points are UTF-16 code units or
//! UTF-8 bytes exactly where the TypeScript this replaced counted them;
//! `tests/messaging*.rs` and `tests/teams_*.rs` replay its answers.

pub mod attempts;
pub mod control;
pub mod echo;
pub mod files;
mod grammar;
pub mod incoming_images;
pub mod job_ledger;
pub mod job_notices;
mod js;
mod markdown;
pub mod notices;
pub mod pending_images;
pub mod questions;
pub mod relay;
pub mod request_answer;
mod saved_rows;
pub mod status;
pub mod teams;
pub mod teams_chats;
pub mod teams_delivery;
pub mod teams_history;
pub mod teams_own_commands;
pub mod teams_reactions;
pub mod teams_receipts;
pub mod teams_rich_text;
pub mod teams_state;
pub mod topics;
pub mod whatsapp;
pub mod whatsapp_receipts;
pub mod whatsapp_state;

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
