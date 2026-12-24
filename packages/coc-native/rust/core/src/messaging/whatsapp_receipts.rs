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

use super::files::replace_file;
use super::whatsapp_state::{read_receipts, WhatsAppSelection};
use crate::ralph::json::Js;
use crate::storage_snapshot::layout::repo_data_path;

/// Question ids kept per receipt.
const MAX_QUESTION_IDS: usize = 50;

/// Names a receipt for as long as [`Receipts`] is open.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ReceiptKey(u64);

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

struct Workspace {
    id: String,
    rows: Vec<(ReceiptKey, Receipt)>,
}

pub struct Receipts {
    data_dir: String,
    selection: WhatsAppSelection,
    /// In the order they were read.
    workspaces: Vec<Workspace>,
    last_key: u64,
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
        Ok(Self { data_dir: data_dir.into(), selection, workspaces: Vec::new(), last_key: 0 })
    }

    pub fn selection(&mut self) -> &mut WhatsAppSelection {
        &mut self.selection
    }

    fn file(&self, workspace_id: &str) -> String {
        repo_data_path(&self.data_dir, workspace_id, "whatsapp-native-bindings.json")
    }

    /// Reads a workspace's receipts, once.
    pub fn load(&mut self, workspace_id: &str) -> Result<(), String> {
        self.rows(workspace_id).map(drop)
    }

    fn rows(&mut self, workspace_id: &str) -> Result<&mut Vec<(ReceiptKey, Receipt)>, String> {
        let known = self.workspaces.iter().position(|workspace| workspace.id == workspace_id);
        let at = match known {
            Some(at) => at,
            None => {
                let saved = read_receipts(&self.file(workspace_id), workspace_id)?;
                let Some(Js::Arr(saved)) = Js::parse(&saved) else { return Err(saved) };
                let rows = saved.into_iter().map(|row| (self.key(), Receipt(row))).collect();
                self.workspaces.push(Workspace { id: workspace_id.into(), rows });
                self.workspaces.len() - 1
            }
        };
        Ok(&mut self.workspaces[at].rows)
    }

    fn key(&mut self) -> ReceiptKey {
        self.last_key += 1;
        ReceiptKey(self.last_key)
    }

    fn save(&self, workspace_id: &str) -> Result<(), String> {
        let of = self.workspaces.iter().find(|workspace| workspace.id == workspace_id);
        let rows = of.into_iter().flat_map(|workspace| &workspace.rows);
        let rows = Js::Arr(rows.map(|(_, row)| row.0.clone()).collect());
        replace_file(&self.file(workspace_id), &rows.to_json())
    }

    pub fn entries(&self) -> impl Iterator<Item = (ReceiptKey, &Receipt)> {
        self.workspaces.iter().flat_map(|of| &of.rows).map(|(key, row)| (*key, row))
    }

    pub fn get(&self, key: ReceiptKey) -> Option<&Receipt> {
        self.entries().find(|(own, _)| *own == key).map(|(_, row)| row)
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
        let rows = self.workspaces.iter_mut().flat_map(|of| {
            let id = &of.id;
            of.rows.iter_mut().map(move |(own, row)| (id, own, row))
        });
        let Some((workspace, _, row)) = { rows }.find(|(_, own, _)| **own == key) else {
            return Ok(());
        };
        change(row);
        let workspace = workspace.clone();
        self.save(&workspace)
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
        if self.rows(&workspace)?.iter().any(|(_, row)| releasing(row)) {
            return Err("WhatsApp conversation binding release is pending".into());
        }
        if receipt.released() {
            return Err("Cannot admit a released WhatsApp binding".into());
        }
        let key = self.key();
        self.rows(&workspace)?.push((key, receipt));
        if let Err(error) = self.save(&workspace) {
            self.rows(&workspace)?.pop();
            return Err(error);
        }
        Ok(Some(key))
    }

    /// Takes a receipt back: what it stood for did not happen.
    pub fn discard(&mut self, key: ReceiptKey) -> Result<(), String> {
        let Some(receipt) = self.get(key) else { return Ok(()) };
        if receipt.released() {
            return Err("Cannot discard a releasing WhatsApp binding".into());
        }
        let workspace = receipt.text("workspaceId").to_owned();
        let rows = self.rows(&workspace)?;
        let Some(at) = rows.iter().position(|(own, _)| *own == key) else { return Ok(()) };
        let row = rows.remove(at);
        let saved = self.save(&workspace);
        if saved.is_err() {
            self.rows(&workspace)?.insert(at, row);
        }
        saved
    }

    /// The request is with its chat now.
    pub fn admitted(&mut self, key: ReceiptKey) -> Result<(), String> {
        let saved = self.change(key, |row| row.0.remove("admissionPending"));
        if saved.is_err() {
            // Still pending, so that it is saved another time.
            let rows = self.workspaces.iter_mut().flat_map(|of| &mut of.rows);
            if let Some((_, row)) = { rows }.find(|(own, _)| *own == key) {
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
        let key = self.key();
        self.rows(workspace_id)?.push((key, notice));
        self.save(workspace_id)
    }
}
