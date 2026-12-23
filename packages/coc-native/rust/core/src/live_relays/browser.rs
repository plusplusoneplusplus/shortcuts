//! Browser commands sent to a CoC desktop window.
//!
//! A window serves the workspace it shows plus the ones it keeps in the
//! background for running turns. An agent's command goes to the most recently
//! focused window showing its workspace, else to one keeping it. A command has
//! 60 seconds, not counting the time it waits for the user: a navigation
//! prompt, a human takeover, or the Switch back notice.

use std::collections::{HashMap, HashSet};

use super::browser_result::{handle, is_frame_aware, is_result};
use super::{client, is_true, text, unknown, Effects, Ordered};
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::shared_helpers::browser::site as approval_site;

const READ_ACTIONS: [&str; 6] = ["tabs", "snapshot", "read", "frames", "wait", "screenshot"];
const MAX_BACKGROUND: usize = 64;
const TERMINATED: &str = "Browser human takeover continuation terminated";

/// Workspace and process id: one conversation.
type Chat = (String, String);

struct Window {
    client: u32,
    workspace: Option<String>,
    background: Vec<String>,
    focused: u64,
    takeover_supported: bool,
}

impl Window {
    fn serves(&self, workspace: &str) -> bool {
        self.shows(workspace) || self.background.iter().any(|id| id == workspace)
    }

    fn shows(&self, workspace: &str) -> bool {
        self.workspace.as_deref() == Some(workspace)
    }

    fn served(&self) -> Vec<String> {
        self.workspace.iter().chain(&self.background).cloned().collect()
    }
}

struct Pending {
    client: u32,
    chat: Chat,
    action: String,
    /// Waiting on the Switch back notice.
    switch_back: bool,
    /// Its 60 seconds are paused.
    paused: bool,
}

struct Turn {
    id: String,
    clients: Vec<u32>,
}

struct Handoff {
    client: u32,
    turn: String,
    terminated: bool,
}

struct Prompt {
    client: u32,
    chat: Chat,
    site: String,
}

/// The settings each operation runs under, read live by the caller.
struct Policy {
    enabled: bool,
    takeover: bool,
    cursor: bool,
    approval: bool,
}

#[derive(Default)]
pub struct BrowserRelay {
    last_takeover: bool,
    last_cursor: bool,
    sequence: u64,
    /// By the socket's own id.
    windows: Ordered<String, Window>,
    pending: Ordered<String, Pending>,
    turns: Ordered<Chat, Turn>,
    /// Navigations awaiting the user, by check id.
    prompts: Ordered<String, Prompt>,
    handoffs: Ordered<Chat, Handoff>,
    revoked_turns: HashSet<(Chat, String)>,
    takeover_revisions: HashMap<Chat, f64>,
}

/// A turn that may only look at the browser is limited to actions that read it.
pub fn is_read_action(action: &str) -> bool {
    READ_ACTIONS.contains(&action)
}

fn message(kind: &str, fields: Vec<(&str, Js)>) -> Js {
    let mut entries = vec![("type", Js::str(kind))];
    entries.extend(fields);
    Js::obj(entries)
}

fn chat(op: &Js) -> Option<Chat> {
    Some((text(op, "workspaceId")?.to_owned(), text(op, "processId")?.to_owned()))
}

impl BrowserRelay {
    pub fn run(&mut self, op: &Js) -> Result<Js, String> {
        let mut out = Effects::default();
        let policy = op.prop("policy");
        let policy = Policy {
            enabled: is_true(&policy, "enabled"),
            takeover: is_true(&policy, "takeover"),
            cursor: is_true(&policy, "cursor"),
            approval: is_true(&policy, "approval"),
        };
        let mut more = Vec::new();
        match text(op, "op").unwrap_or_default() {
            "advertise" => self.advertise(op, &policy, &mut out),
            "clear" => self.clear(op, &policy, &mut out),
            "disconnect" => self.disconnect(op, &mut out),
            "sync" => self.sync(&policy, &mut out),
            "syncApproval" => self.sync_approval(&policy, &mut out),
            "finishProcess" => {
                if let Some(chat) = chat(op) {
                    self.finish_process(&chat, &mut out);
                }
            }
            "takeoverState" => self.takeover_state(op, &policy, &mut out),
            "revision" => {
                more.push(("revision", Js::Num(chat(op).map_or(0.0, |chat| self.revision(&chat)))));
            }
            "reply" => {
                self.sync(&policy, &mut out);
                self.reply(op, &mut out);
            }
            "waiting" => self.waiting(op, &policy, &mut out),
            "navigationCheck" => {
                if let Some(ask) = self.navigation_check(op, &policy, &mut out) {
                    more.push(("ask", ask));
                }
            }
            "navigationAnswer" => self.navigation_answer(op, &mut out),
            "promptFailed" => {
                self.settle(text(op, "checkId").unwrap_or_default(), false, &mut out);
            }
            "execute" => more = self.execute(op, &policy, &mut out),
            "abort" => self.abort(op, &mut out),
            "timeout" => {
                self.stop(id(op), "Browser command timed out after 60s", &mut out);
            }
            // Its request could not be sent; the caller rejects it with that error.
            "failed" => {
                self.pending.remove(&id(op).to_owned());
            }
            _ => return Err(unknown(op)),
        }
        Ok(out.answer(more))
    }

    // ── windows ─────────────────────────────────────────────────────────────

    fn advertise(&mut self, op: &Js, policy: &Policy, out: &mut Effects) {
        let (Some(workspace), Some(Js::Bool(focused))) =
            (text(op, "workspaceId"), op.get("focused"))
        else {
            return;
        };
        if workspace.is_empty() {
            return;
        }
        let key = text(op, "clientId").unwrap_or_default().to_owned();
        let background = retained(op, policy, Some(workspace));
        let focused = if *focused {
            self.sequence += 1;
            self.sequence
        } else {
            self.windows.get(&key).map_or(0, |old| old.focused)
        };
        self.serve(op, Some(workspace.to_owned()), background, focused, out);
        if let Some(window) = self.windows.get_mut(&key) {
            window.takeover_supported = is_true(op, "humanTakeoverSupported");
        }
    }

    /// Clears the selected workspace; workspaces kept for running turns stay served.
    fn clear(&mut self, op: &Js, policy: &Policy, out: &mut Effects) {
        let mut kept = retained(op, policy, None);
        self.keep_handed_off(client(op), None, &mut kept);
        if kept.is_empty() {
            return self.disconnect(op, out);
        }
        let key = text(op, "clientId").unwrap_or_default().to_owned();
        let focused = self.windows.get(&key).map_or(0, |old| old.focused);
        self.serve(op, None, kept, focused, out);
    }

    fn disconnect(&mut self, op: &Js, out: &mut Effects) {
        let client = client(op);
        let revoked = &mut self.revoked_turns;
        self.handoffs.0.retain(|(chat, handoff)| {
            if handoff.client == client {
                revoked.insert((chat.clone(), handoff.turn.clone()));
            }
            handoff.client != client
        });
        let old = self.windows.remove(&text(op, "clientId").unwrap_or_default().to_owned());
        self.drop_calls(client, old.map(|window| window.served()).as_deref(), out);
    }

    /// A window keeps serving the workspaces whose browser the user took over in it.
    fn keep_handed_off(&self, client: u32, selected: Option<&str>, background: &mut Vec<String>) {
        for ((workspace, _), handoff) in &self.handoffs.0 {
            if handoff.client == client
                && selected != Some(workspace)
                && !background.contains(workspace)
            {
                background.push(workspace.clone());
            }
        }
    }

    fn serve(
        &mut self,
        op: &Js,
        workspace: Option<String>,
        mut background: Vec<String>,
        focused: u64,
        out: &mut Effects,
    ) {
        let client = client(op);
        self.keep_handed_off(client, workspace.as_deref(), &mut background);
        let key = text(op, "clientId").unwrap_or_default().to_owned();
        let old = self.windows.get(&key);
        let takeover_supported = old.is_some_and(|old| old.takeover_supported);
        let before = old.map(Window::served).unwrap_or_default();
        let window = Window { client, workspace, background, focused, takeover_supported };
        let dropped: Vec<String> = before.into_iter().filter(|id| !window.serves(id)).collect();
        self.windows.set(key, window);
        if !dropped.is_empty() {
            self.drop_calls(client, Some(&dropped), out);
        }
    }

    /// Rejects a window's calls and turn routes for the given workspaces (all when `None`).
    fn drop_calls(&mut self, client: u32, workspaces: Option<&[String]>, out: &mut Effects) {
        let gone = |chat: &Chat| workspaces.is_none_or(|ids| ids.contains(&chat.0));
        for id in self.prompts_where(|prompt| prompt.client == client && gone(&prompt.chat)) {
            self.settle(&id, false, out);
        }
        self.turns.0.retain_mut(|(chat, turn)| {
            if gone(chat) {
                turn.clients.retain(|id| *id != client);
            }
            !turn.clients.is_empty()
        });
        for id in self.pending_where(|call| call.client == client && gone(&call.chat)) {
            self.fail(&id, "CoC desktop window disconnected during browser command", out);
        }
    }

    // ── settings ────────────────────────────────────────────────────────────

    /// Applies the live settings to what is already running.
    fn sync(&mut self, policy: &Policy, out: &mut Effects) {
        let takeover_off = self.last_takeover && !policy.takeover;
        self.last_takeover = policy.takeover;
        if !policy.takeover {
            let handoffs = std::mem::take(&mut self.handoffs.0);
            let told = takeover_off || !handoffs.is_empty();
            for (chat, handoff) in handoffs {
                self.stop_chat(&chat, "Browser human takeover disabled", out);
                self.revoked_turns.insert((chat, handoff.turn));
            }
            if told {
                for window in self.windows.values().filter(|window| window.takeover_supported) {
                    let off = message("browser-takeover-policy", vec![("enabled", false.into())]);
                    out.send(window.client, &off, None);
                }
            }
        }
        // A drawn AI cursor goes away now, not at the window's next browser command.
        let cursor_off = self.last_cursor && !policy.cursor;
        self.last_cursor = policy.cursor;
        if cursor_off {
            for window in self.windows.values() {
                let off = message("browser-cursor-policy", vec![("enabled", false.into())]);
                out.send(window.client, &off, None);
            }
        }
        if !policy.enabled {
            self.sync_disabled(out);
        }
        self.sync_approval(policy, out);
    }

    /// Turning approval off allows every navigation still waiting on the user.
    fn sync_approval(&mut self, policy: &Policy, out: &mut Effects) {
        if !policy.approval {
            for id in self.prompts_where(|_| true) {
                self.settle(&id, true, out);
            }
        }
    }

    /// With browser control off, windows keep only handed-off workspaces and running commands stop.
    fn sync_disabled(&mut self, out: &mut Effects) {
        let keys: Vec<String> = self.windows.0.iter().map(|(key, _)| key.clone()).collect();
        for key in keys {
            let Some(window) = self.windows.get(&key) else { continue };
            if window.background.is_empty() {
                continue;
            }
            let client = window.client;
            let mut paused = Vec::new();
            self.keep_handed_off(client, None, &mut paused);
            let Some(window) = self.windows.get_mut(&key) else { continue };
            let before = std::mem::replace(&mut window.background, paused);
            let dropped: Vec<String> =
                before.into_iter().filter(|id| !window.background.contains(id)).collect();
            if window.workspace.is_none() && window.background.is_empty() {
                self.windows.remove(&key);
            }
            self.drop_calls(client, Some(&dropped), out);
        }
        for id in self.pending_where(|_| true) {
            self.stop(&id, "Browser control turned off during command", out);
        }
    }

    // ── turns and takeover ──────────────────────────────────────────────────

    fn finish_process(&mut self, chat: &Chat, out: &mut Effects) {
        let Some(turn) = self.turns.remove(chat) else { return };
        if self.handoffs.remove(chat).is_some() {
            self.revoked_turns.insert((chat.clone(), turn.id.clone()));
            self.stop_chat(chat, "Browser conversation turn has finished", out);
        }
        for id in self.prompts_where(|prompt| prompt.chat == *chat) {
            self.settle(&id, false, out);
        }
        let finished = message(
            "browser-turn-finished",
            vec![
                ("workspaceId", Js::str(&*chat.0)),
                ("processId", Js::str(&*chat.1)),
                ("turnId", Js::str(turn.id)),
            ],
        );
        for client in turn.clients {
            out.send(client, &finished, None);
        }
    }

    /// Counts a chat's takeovers; negative while the user holds the browser.
    fn revision(&self, chat: &Chat) -> f64 {
        let revision = self.takeover_revisions.get(chat).copied().unwrap_or(0.0);
        if self.handoffs.has(chat) {
            -revision
        } else {
            revision
        }
    }

    /// Only the window and turn that own a chat's browser may change who holds it.
    fn takeover_state(&mut self, op: &Js, policy: &Policy, out: &mut Effects) {
        let state = op.prop("state");
        let (Some(chat), Some(turn_id), Some(status)) =
            (chat(&state), text(&state, "turnId"), text(&state, "status"))
        else {
            return;
        };
        let client = client(op);
        let known = ["agent", "taking-over", "human", "checking", "terminated"].contains(&status);
        let owned = self
            .turns
            .get(&chat)
            .is_some_and(|turn| turn.id == turn_id && turn.clients.contains(&client));
        if !policy.takeover || !known || !owned {
            return;
        }
        let old = self.handoffs.get(&chat);
        if old.is_some_and(|old| old.client != client) {
            return;
        }
        if status != "agent" && old.is_none() {
            *self.takeover_revisions.entry(chat.clone()).or_default() += 1.0;
        }
        let terminated = status == "terminated";
        if status == "agent" {
            self.handoffs.remove(&chat);
        } else {
            self.handoffs
                .set(chat.clone(), Handoff { client, turn: turn_id.to_owned(), terminated });
        }
        if terminated {
            self.revoked_turns.insert((chat.clone(), turn_id.to_owned()));
            self.stop_chat(&chat, TERMINATED, out);
        }
        self.sync_waits(&chat, out);
    }

    // ── navigation prompts ──────────────────────────────────────────────────

    /// The desktop holds an agent's top-level navigation. Approved, exempt or
    /// ungated sites resume at once; otherwise the user is asked in the chat.
    /// Returns the site whose saved approval decides; the caller runs the same
    /// operation again with `allowed`.
    fn navigation_check(&mut self, op: &Js, policy: &Policy, out: &mut Effects) -> Option<Js> {
        let request = op.prop("message");
        let check_id = handle(request.get("checkId"))?.to_owned();
        if self.prompts.has(&check_id) {
            return None;
        }
        let client = client(op);
        let decide = |allow: bool, out: &mut Effects| {
            out.send(client, &decision(&check_id, allow), None);
            None
        };
        let (Some(chat), Some(turn_id), Some(url)) =
            (chat(&request), text(&request, "turnId"), text(&request, "url"))
        else {
            return decide(false, out);
        };
        let owned = self
            .turns
            .get(&chat)
            .is_some_and(|turn| turn.id == turn_id && turn.clients.contains(&client));
        if utf16_len(url) > 8192 || !owned {
            return decide(false, out);
        }
        let Some(site) = approval_site(url).filter(|site| !site.is_empty() && policy.approval)
        else {
            return decide(true, out);
        };
        match op.get("allowed") {
            Some(Js::Bool(true)) => return decide(true, out),
            Some(Js::Bool(false)) => {}
            _ => {
                return Some(Js::obj(vec![
                    ("workspaceId", Js::str(chat.0)),
                    ("processId", Js::str(chat.1)),
                    ("site", Js::str(site)),
                ]));
            }
        }
        let prompt = Js::obj(vec![
            ("checkId", Js::str(&*check_id)),
            ("workspaceId", Js::str(&*chat.0)),
            ("processId", Js::str(&*chat.1)),
            ("turnId", Js::str(turn_id)),
            ("site", Js::str(&*site)),
            ("url", Js::str(url)),
        ]);
        self.prompts.set(check_id.clone(), Prompt { client, chat: chat.clone(), site });
        self.sync_waits(&chat, out);
        let failed = Js::obj(vec![("op", Js::str("promptFailed")), ("checkId", Js::str(check_id))]);
        out.send(
            client,
            &message("browser-navigation-prompt", vec![("prompt", prompt)]),
            Some(failed),
        );
        None
    }

    /// The user's answer from the prompt card; "Deny" fails the chat's waiting commands.
    fn navigation_answer(&mut self, op: &Js, out: &mut Effects) {
        let client = client(op);
        let (Some(check_id), Some(answer)) = (text(op, "checkId"), text(op, "answer")) else {
            return;
        };
        let Some(prompt) = self.prompts.get(&check_id.to_owned()).filter(|prompt| {
            prompt.client == client && ["once", "always", "deny"].contains(&answer)
        }) else {
            return;
        };
        let (chat, site) = (prompt.chat.clone(), prompt.site.clone());
        if answer == "deny" {
            self.settle(check_id, false, out);
            for id in self.pending_where(|call| call.client == client && call.chat == chat) {
                self.stop(&id, &format!("user denied access to {site}"), out);
            }
            return;
        }
        out.0.push(Js::obj(vec![
            ("allow", Js::str(answer)),
            ("workspaceId", Js::str(&*chat.0)),
            ("processId", Js::str(&*chat.1)),
            ("site", Js::str(&*site)),
        ]));
        self.settle(check_id, true, out);
        // Other held navigations of this chat to the same site no longer need asking.
        for id in self.prompts_where(|other| other.site == site && other.chat == chat) {
            self.settle(&id, true, out);
        }
    }

    /// Resolves a held navigation and removes its card.
    fn settle(&mut self, check_id: &str, allow: bool, out: &mut Effects) {
        let Some(prompt) = self.prompts.remove(&check_id.to_owned()) else { return };
        out.send(prompt.client, &decision(check_id, allow), None);
        let cleared =
            message("browser-navigation-prompt-cleared", vec![("checkId", Js::str(check_id))]);
        out.send(prompt.client, &cleared, None);
        self.sync_waits(&prompt.chat, out);
    }

    // ── commands ────────────────────────────────────────────────────────────

    /// A chat's commands wait without a time limit while the user is asked or holds the browser.
    fn asking(&self, chat: &Chat) -> bool {
        self.prompts.values().any(|prompt| prompt.chat == *chat) || self.handoffs.has(chat)
    }

    fn sync_waits(&mut self, chat: &Chat, out: &mut Effects) {
        let asking = self.asking(chat);
        for (id, call) in self.pending.0.iter_mut().filter(|(_, call)| call.chat == *chat) {
            pause(id, call, asking || call.switch_back, out);
        }
    }

    /// A background command waits for the user's Switch back.
    fn waiting(&mut self, op: &Js, policy: &Policy, out: &mut Effects) {
        let (Some(id), Some(Js::Bool(waiting))) = (text(op, "id"), op.get("waiting")) else {
            return;
        };
        let id = id.to_owned();
        let Some(call) = self.pending.get(&id).filter(|call| call.client == client(op)) else {
            return;
        };
        if *waiting && !policy.enabled {
            return;
        }
        let paused = *waiting || self.asking(&call.chat);
        if let Some(call) = self.pending.get_mut(&id) {
            call.switch_back = *waiting;
            pause(&id, call, paused, out);
        }
    }

    fn reply(&mut self, op: &Js, out: &mut Effects) {
        let reply = op.prop("reply");
        let Some(id) = text(&reply, "id") else { return };
        let Some(call) = self.pending.get(&id.to_owned()).filter(|call| call.client == client(op))
        else {
            return;
        };
        match (reply.get("ok"), text(&reply, "error")) {
            (Some(Js::Bool(false)), Some(error)) => self.fail(id, error, out),
            (Some(Js::Bool(true)), _) => {
                let result = reply.prop("result");
                if self.handoffs.has(&call.chat) {
                    self.fail(id, "unknown-outcome: late browser observation discarded during human takeover; do not replay", out);
                } else if !is_result(&result) {
                    self.fail(id, "Browser returned an invalid frame result", out);
                } else if !is_frame_aware(&call.action, &result) {
                    self.fail(id, "Unsupported desktop capability: browser frame control requires frame-aware results", out);
                } else {
                    self.pending.remove(&id.to_owned());
                    out.finish(id, vec![("ok", true.into())]);
                }
            }
            _ => {}
        }
    }

    /// Routes a command to a window. Answers `refused` with why not, `aborted`,
    /// or `turnId`, the turn it runs in.
    fn execute(&mut self, op: &Js, policy: &Policy, out: &mut Effects) -> Vec<(&'static str, Js)> {
        let refused = |why: &str| vec![("refused", Js::str(why))];
        let command = op.prop("command");
        let action = text(&command, "action").unwrap_or_default();
        if !is_true(op, "inputAllowed") && !is_read_action(action) {
            return refused("demo-no-input: ask the user before acting in the browser");
        }
        if !policy.enabled {
            return refused("Browser control is disabled");
        }
        self.sync(policy, out);
        let asks_human = action == "request_human";
        if asks_human && !policy.takeover {
            return refused("Browser human takeover is disabled");
        }
        if is_true(op, "aborted") {
            return vec![("aborted", true.into())];
        }
        let chat = chat(op).unwrap_or_default();
        let turn_id = text(op, "turnId").filter(|id| !id.is_empty()).map(str::to_owned);
        if turn_id
            .as_ref()
            .is_some_and(|turn| self.revoked_turns.contains(&(chat.clone(), turn.clone())))
        {
            return refused(
                "Browser human takeover continuation terminated; start a new conversation turn",
            );
        }
        let handoff = self.handoffs.get(&chat);
        let controlling = text(op, "controllingTurnId").filter(|id| !id.is_empty());
        if handoff
            .is_some_and(|held| held.terminated && controlling.is_none_or(|turn| turn == held.turn))
        {
            return refused(TERMINATED);
        }
        // A window showing the workspace wins over one keeping it in the background.
        let mut windows: Vec<&Window> = self
            .windows
            .values()
            .filter(|window| handoff.is_none_or(|held| held.client == window.client))
            .filter(|window| window.serves(&chat.0))
            .collect();
        windows.sort_by_key(|window| {
            (std::cmp::Reverse(window.shows(&chat.0)), std::cmp::Reverse(window.focused))
        });
        let Some(window) = windows.first() else {
            return refused("No CoC desktop window is open for this workspace");
        };
        let (client, takeover_supported) = (window.client, window.takeover_supported);
        if asks_human && !takeover_supported {
            return refused("Unsupported desktop capability: browser human takeover");
        }
        let id = id(op).to_owned();
        let turn_id = turn_id.unwrap_or_else(|| op.prop("newTurnId").js_string());
        if self.turns.get(&chat).is_some_and(|turn| turn.id != turn_id) {
            self.finish_process(&chat, out);
        }
        match self.turns.get_mut(&chat) {
            Some(turn) if turn.clients.contains(&client) => {}
            Some(turn) => turn.clients.push(client),
            None => {
                self.turns.set(chat.clone(), Turn { id: turn_id.clone(), clients: vec![client] })
            }
        }
        let mut call = Pending {
            client,
            chat: chat.clone(),
            action: action.to_owned(),
            switch_back: false,
            paused: false,
        };
        pause(&id, &mut call, self.asking(&chat), out);
        self.pending.set(id.clone(), call);

        let when = |on: bool| if on { Js::Bool(true) } else { Js::Undef };
        let observed = match op.get("observedTakeoverRevision") {
            Some(Js::Num(seen)) => *seen != self.revision(&chat),
            _ => false,
        };
        let request = Js::obj(vec![
            ("id", Js::str(&*id)),
            ("turnId", Js::str(&*turn_id)),
            ("workspaceId", Js::str(chat.0)),
            ("processId", Js::str(chat.1)),
            ("command", command.clone()),
            ("selectedTab", op.prop("selectedTab")),
            ("framesEnabled", true.into()),
            ("validateAfterTakeover", when(observed)),
            ("humanTakeoverEnabled", when(policy.takeover && takeover_supported)),
            ("richPasteEnabled", when(action == "paste_html")),
            ("cursorOverlayEnabled", when(policy.cursor)),
        ]);
        let failed = Js::obj(vec![("op", Js::str("failed")), ("id", Js::str(id))]);
        out.send(client, &message("browser-command", vec![("request", request)]), Some(failed));
        vec![("turnId", Js::str(turn_id))]
    }

    /// The agent's turn was stopped while its command ran.
    fn abort(&mut self, op: &Js, out: &mut Effects) {
        let id = id(op).to_owned();
        let Some(client) = self.pending.get(&id).map(|call| call.client) else { return };
        if let Some(chat) = chat(op) {
            if self.turns.get(&chat).is_some_and(|turn| Some(&*turn.id) == text(op, "turnId")) {
                self.finish_process(&chat, out);
            }
        }
        // Sent even when finishing the turn already ended the call.
        out.send(client, &cancel(&id), None);
        if self.pending.remove(&id).is_some() {
            out.finish(&id, vec![("aborted", true.into())]);
        }
    }

    fn pending_where(&self, matches: impl Fn(&Pending) -> bool) -> Vec<String> {
        let calls = self.pending.0.iter().filter(|(_, call)| matches(call));
        calls.map(|(id, _)| id.clone()).collect()
    }

    fn prompts_where(&self, matches: impl Fn(&Prompt) -> bool) -> Vec<String> {
        let prompts = self.prompts.0.iter().filter(|(_, prompt)| matches(prompt));
        prompts.map(|(id, _)| id.clone()).collect()
    }

    fn fail(&mut self, id: &str, error: &str, out: &mut Effects) {
        if self.pending.remove(&id.to_owned()).is_some() {
            out.finish(id, vec![("error", Js::str(error))]);
        }
    }

    /// Tells the window to stop a command, then fails it.
    fn stop(&mut self, id: &str, error: &str, out: &mut Effects) {
        if let Some(call) = self.pending.get(&id.to_owned()) {
            out.send(call.client, &cancel(id), None);
            self.fail(id, error, out);
        }
    }

    fn stop_chat(&mut self, chat: &Chat, error: &str, out: &mut Effects) {
        for id in self.pending_where(|call| call.chat == *chat) {
            self.stop(&id, error, out);
        }
    }
}

fn id(op: &Js) -> &str {
    text(op, "id").unwrap_or_default()
}

fn cancel(id: &str) -> Js {
    message("browser-command-cancel", vec![("id", Js::str(id))])
}

fn decision(check_id: &str, allow: bool) -> Js {
    let fields = vec![("checkId", Js::str(check_id)), ("allow", allow.into())];
    message("browser-navigation-decision", fields)
}

fn pause(id: &str, call: &mut Pending, paused: bool, out: &mut Effects) {
    if call.paused != paused {
        call.paused = paused;
        out.0.push(Js::obj(vec![("clock", Js::str(id)), ("run", (!paused).into())]));
    }
}

/// The background workspaces a window asks to keep: at most 64, none with browser control off.
fn retained(op: &Js, policy: &Policy, selected: Option<&str>) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    let Some(Js::Arr(ids)) = op.get("background").filter(|_| policy.enabled) else {
        return kept;
    };
    let ids = ids.iter().filter_map(|id| match id {
        Js::Str(id) if !id.is_empty() && utf16_len(id) <= 512 && Some(&**id) != selected => {
            Some(id)
        }
        _ => None,
    });
    for id in ids.take(MAX_BACKGROUND) {
        if !kept.contains(id) {
            kept.push(id.clone());
        }
    }
    kept
}
