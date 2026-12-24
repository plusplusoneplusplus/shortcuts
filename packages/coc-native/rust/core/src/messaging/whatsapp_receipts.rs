//! The WhatsApp bridge's receipts, one per request it took and per notice it
//! posted, and the account's selection: the Rust side of coc's
//! `server/messaging/whatsapp-bindings.ts`. The receipts of a workspace are in
//! its `whatsapp-native-bindings.json`.
//!
//! A receipt is written before what it stands for happens, so that a crash
//! never sends an answer twice. Unknown fields are kept.
//!
//! CoC no longer releases a chat from the bridge. Receipts an older version
//! released, or was releasing, only keep their messages known.

use super::saved_rows::{Row, SavedRows};
use super::whatsapp_state::{read_receipts, WhatsAppSelection};
use crate::ralph::json::Js;
use crate::storage_snapshot::layout::repo_data_path;

/// Question ids kept per receipt.
const MAX_QUESTION_IDS: usize = 50;

/// Names a receipt for as long as [`Receipts`] is open.
pub type ReceiptKey = super::saved_rows::RowKey;

/// One receipt, as saved.
#[derive(Clone, Debug, PartialEq)]
pub struct Receipt(pub Js);

impl Receipt {
    pub fn text(&self, key: &str) -> &str {
        self.optional(key).unwrap_or_default()
    }

    pub fn optional(&self, key: &str) -> Option<&str> {
        match self.0.get(key) {
            Some(Js::Str(text)) => Some(text),
            _ => None,
        }
    }

    pub fn flag(&self, key: &str) -> bool {
        self.0.prop(key).truthy()
    }

    /// Released from the bridge, or on its way.
    pub fn released(&self) -> bool {
        self.0.get("releaseState").is_some()
    }

    /// The next part of the answer to send.
    pub fn next_part(&self) -> usize {
        self.0.prop("nextPart").to_number() as usize
    }

    pub fn set(&mut self, key: &str, value: impl Into<String>) {
        self.0.set(key, Js::Str(value.into()));
    }

    fn holds(&self, key: &str, id: &str) -> bool {
        matches!(self.0.get(key), Some(Js::Arr(ids))
            if ids.iter().any(|own| matches!(own, Js::Str(own) if own == id)))
    }

    fn push(&mut self, key: &str, id: &str) {
        let mut ids = match self.0.prop(key) {
            Js::Arr(ids) => ids,
            _ => Vec::new(),
        };
        ids.push(Js::str(id));
        self.0.set(key, Js::Arr(ids));
    }

    /// A part of the answer was sent.
    pub fn sent(&mut self, id: &str, next_part: usize, last: bool) {
        self.push("outboundIds", id);
        self.0.set("nextPart", Js::Num(next_part as f64));
        self.set("status", if last { "delivered" } else { "queued" });
    }

    fn is_about(&self, message_id: &str) -> bool {
        self.text("inboundId") == message_id
            || self.holds("outboundIds", message_id)
            || self.holds("sourceMessageIds", message_id)
    }
}

impl Row for Receipt {
    fn from_saved(row: Js) -> Self {
        Self(row)
    }

    fn saved(&self) -> &Js {
        &self.0
    }
}

const FILE: &str = "whatsapp-native-bindings.json";

pub struct Receipts {
    selection: WhatsAppSelection,
    rows: SavedRows<Receipt>,
}

impl Receipts {
    pub fn open(data_dir: &str) -> Result<Self, String> {
        let file = crate::forge_skills::node_path::join(&[
            data_dir,
            "messaging",
            "whatsapp",
            "native",
            "state.json",
        ]);
        let selection = WhatsAppSelection::open(&file)?;
        let rows = SavedRows::new(data_dir, FILE, |data_dir, workspace_id| {
            read_receipts(&repo_data_path(data_dir, workspace_id, FILE), workspace_id)
        });
        Ok(Self { selection, rows })
    }

    pub fn selection(&mut self) -> &mut WhatsAppSelection {
        &mut self.selection
    }

    /// Reads a workspace's receipts, once.
    pub fn load(&mut self, workspace_id: &str) -> Result<(), String> {
        self.rows.of(workspace_id).map(drop)
    }

    pub fn entries(&self) -> impl Iterator<Item = (ReceiptKey, &Receipt)> {
        self.rows.entries()
    }

    pub fn get(&self, key: ReceiptKey) -> Option<&Receipt> {
        self.rows.get(key)
    }

    /// The receipt a message belongs to, be it a request, an answer or a notice.
    pub fn find(&self, message_id: &str) -> Option<(ReceiptKey, &Receipt)> {
        self.entries().find(|(_, row)| row.is_about(message_id))
    }

    pub fn is_question(&self, message_id: &str) -> bool {
        self.entries().any(|(_, row)| row.holds("questionIds", message_id))
    }

    /// CoC's own message, or one it handled.
    pub fn is_known(&self, message_id: &str) -> bool {
        self.selection.is_outbound(message_id) || self.find(message_id).is_some()
    }

    /// Changes a receipt and saves it. A change that can't be saved stays in
    /// memory, and the failure is the caller's.
    pub fn change(
        &mut self,
        key: ReceiptKey,
        change: impl FnOnce(&mut Receipt),
    ) -> Result<(), String> {
        self.rows.change(key, change)
    }

    /// Takes on a new receipt, unless its message is known already.
    pub fn add(&mut self, receipt: Receipt) -> Result<Option<ReceiptKey>, String> {
        let workspace = receipt.text("workspaceId").to_owned();
        let chat = receipt.text("processId").to_owned();
        self.load(&workspace)?;
        if self.is_known(receipt.text("inboundId")) {
            return Ok(None);
        }
        let releasing = |row: &Receipt| {
            row.text("processId") == chat && row.optional("releaseState") == Some("releasing")
        };
        if self.rows.of(&workspace)?.iter().any(|(_, row)| releasing(row)) {
            return Err("WhatsApp conversation binding release is pending".into());
        }
        if receipt.released() {
            return Err("Cannot admit a released WhatsApp binding".into());
        }
        self.rows.add(&workspace, receipt).map(Some)
    }

    /// Takes a receipt back: what it stood for did not happen.
    pub fn discard(&mut self, key: ReceiptKey) -> Result<(), String> {
        let Some(receipt) = self.get(key) else { return Ok(()) };
        if receipt.released() {
            return Err("Cannot discard a releasing WhatsApp binding".into());
        }
        let workspace = receipt.text("workspaceId").to_owned();
        let rows = self.rows.of(&workspace)?;
        let Some(at) = rows.iter().position(|(own, _)| *own == key) else { return Ok(()) };
        let row = rows.remove(at);
        let saved = self.rows.save(&workspace);
        if saved.is_err() {
            self.rows.of(&workspace)?.insert(at, row);
        }
        saved
    }

    /// The request is with its chat now.
    pub fn admitted(&mut self, key: ReceiptKey) -> Result<(), String> {
        let saved = self.change(key, |row| row.0.remove("admissionPending"));
        if saved.is_err() {
            // Still pending, so that it is saved another time.
            if let Some(row) = self.rows.get_mut(key) {
                row.0.set("admissionPending", Js::Bool(true));
            }
        }
        saved
    }

    /// A question was posted for the request, so a reply to it is an answer.
    pub fn record_question(&mut self, key: ReceiptKey, message_id: &str) -> Result<(), String> {
        self.selection.record_outbound(message_id)?;
        self.change(key, |row| {
            row.push("questionIds", message_id);
            if let Js::Arr(mut ids) = row.0.prop("questionIds") {
                ids.drain(..ids.len().saturating_sub(MAX_QUESTION_IDS));
                row.0.set("questionIds", Js::Arr(ids));
            }
        })
    }

    /// A notice was posted, so a reply to it continues that chat.
    pub fn record_notice(
        &mut self,
        group: &str,
        workspace_id: &str,
        chat: &str,
        message_id: &str,
    ) -> Result<(), String> {
        if message_id.is_empty() {
            return Err("WhatsApp send did not return a message ID".into());
        }
        let notice = Receipt(Js::obj(vec![
            ("groupJid", Js::str(group)),
            ("workspaceId", Js::str(workspace_id)),
            ("processId", Js::str(chat)),
            ("taskId", Js::str(format!("notice:{message_id}"))),
            ("inboundId", Js::str(message_id)),
            ("outboundIds", Js::Arr(Vec::new())),
            ("nextPart", Js::Num(0.0)),
            ("status", Js::str("delivered")),
            ("notice", Js::Bool(true)),
        ]));
        let key = self.rows.key();
        self.rows.of(workspace_id)?.push((key, notice));
        self.rows.save(workspace_id)
    }
}
