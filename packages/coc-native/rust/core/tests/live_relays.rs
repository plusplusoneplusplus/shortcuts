//! Replays the scripts recorded from the TypeScript relays
//! (`fixtures/live_relays/generate-golden.cjs`), playing the caller's part:
//! sockets, abort signals and saved site approvals.

use std::collections::{BTreeMap, HashMap, HashSet};

use coc_native_core::live_relays::{browser::BrowserRelay, dashboard::DashboardRelay};
use coc_native_core::ralph::json::Js;

enum Relay {
    Browser(BrowserRelay),
    Dashboard(DashboardRelay),
}

struct Call {
    signal: Option<String>,
    abort: Js,
    reply: Js,
}

struct Caller {
    relay: Relay,
    policy: Js,
    windows: Vec<String>,
    broken: HashSet<u32>,
    calls: BTreeMap<usize, Call>,
    stopped: HashSet<String>,
    signal_turns: HashMap<String, String>,
    turn_names: HashMap<String, String>,
    saved: HashSet<String>,
    sent: Vec<Js>,
    ended: Vec<(usize, Js)>,
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

fn index(id: &str) -> usize {
    id.trim_start_matches("call-").parse().expect("call id")
}

fn error(message: &str) -> Js {
    Js::obj(vec![("error", Js::str(message))])
}

impl Caller {
    fn new(script: &Js) -> Self {
        let defaults = Js::obj(vec![
            ("enabled", true.into()),
            ("takeover", true.into()),
            ("cursor", false.into()),
            ("approval", true.into()),
        ]);
        let relay = match text(script, "relay").as_deref() {
            Some("browser") => Relay::Browser(BrowserRelay::default()),
            _ => Relay::Dashboard(DashboardRelay::default()),
        };
        Self {
            relay,
            policy: merge(&defaults, &script.prop("policy")),
            windows: Vec::new(),
            broken: HashSet::new(),
            calls: BTreeMap::new(),
            stopped: HashSet::new(),
            signal_turns: HashMap::new(),
            turn_names: HashMap::new(),
            saved: HashSet::new(),
            sent: Vec::new(),
            ended: Vec::new(),
        }
    }

    fn window(&mut self, step: &Js) -> Option<(u32, String)> {
        let name = text(step, "window")?;
        let position = self.windows.iter().position(|window| *window == name);
        let number = position.unwrap_or_else(|| {
            self.windows.push(name.clone());
            self.windows.len() - 1
        });
        Some((number as u32, name.trim_end_matches('\'').to_owned()))
    }

    /// Asks the relay, under the live settings (each needs browser control on).
    fn ask(&mut self, op: &Js) -> Js {
        let on = |key| self.policy.prop("enabled").truthy() && self.policy.prop(key).truthy();
        let policy = Js::obj(vec![
            ("enabled", on("enabled").into()),
            ("takeover", on("takeover").into()),
            ("cursor", on("cursor").into()),
            ("approval", on("approval").into()),
        ]);
        let op = op.spread(vec![("policy", policy)]);
        match &mut self.relay {
            Relay::Browser(relay) => relay.run(&op),
            Relay::Dashboard(relay) => relay.run(&op),
        }
        .expect("known operation")
    }

    fn run(&mut self, op: &Js) -> Js {
        let answer = self.ask(op);
        self.carry_out(&answer);
        answer
    }

    fn carry_out(&mut self, answer: &Js) {
        let Js::Arr(effects) = answer.prop("effects") else { panic!("effects") };
        for effect in effects {
            if let Some(Js::Num(window)) = effect.get("send") {
                let failed = effect.prop("onFail");
                if !self.broken.contains(&(*window as u32)) {
                    self.receive(*window as usize, &effect.prop("text").js_string());
                } else if failed.truthy() {
                    self.run(&failed);
                    if let Some(id) = text(&failed, "id") {
                        self.end(index(&id), error("closed socket"));
                    }
                }
            } else if let Some(id) = text(&effect, "finish") {
                let call = index(&id);
                let outcome = if effect.prop("aborted").truthy() {
                    error("stopped")
                } else if let Some(message) = text(&effect, "error") {
                    error(&message)
                } else if matches!(self.relay, Relay::Browser(_)) {
                    Js::obj(vec![("value", self.calls[&call].reply.clone())])
                } else {
                    Js::obj(vec![("value", effect.prop("ok"))])
                };
                self.end(call, outcome);
            } else if let Some(kind) = text(&effect, "allow") {
                let key = ["workspaceId", "processId", "site"].map(|key| effect.prop(key));
                let site = key[2].clone();
                if kind == "always" {
                    self.saved.insert(site.js_string());
                    self.sent.push(Js::Arr(vec![Js::str(kind), site]));
                } else {
                    self.saved.insert(key.clone().map(|part| part.js_string()).join("|"));
                    self.sent.push(Js::Arr(vec![Js::str(kind), Js::Arr(key.to_vec())]));
                }
            }
        }
    }

    fn end(&mut self, call: usize, outcome: Js) {
        if self.calls.remove(&call).is_some() {
            self.ended.push((call, outcome));
        }
    }

    /// A window received a message. Turns the relay started are named in order.
    fn receive(&mut self, window: usize, message: &str) {
        let mut message = Js::parse(message).expect("message JSON");
        let mut request = message.prop("request");
        for holder in [&mut message, &mut request] {
            if let Some(turn) = text(holder, "turnId").filter(|turn| turn.starts_with("new-")) {
                let next = format!("turn-{}", self.turn_names.len());
                let name = self.turn_names.entry(turn).or_insert(next);
                holder.set("turnId", Js::str(&**name));
            }
        }
        if request.truthy() {
            message.set("request", request);
        }
        self.sent.push(Js::Arr(vec![Js::str(&*self.windows[window]), message]));
    }

    /// Starts a call that waits for a window's answer.
    fn call(&mut self, at: usize, op: Js, step: &Js, abort: impl Fn(&Js) -> Js) {
        let answer = self.ask(&op);
        if let Some(turn) = text(&answer, "turnId").filter(|turn| turn.starts_with("new-")) {
            if let Some(signal) = text(step, "signal") {
                self.signal_turns.insert(signal, turn);
            }
        }
        let call = Call { signal: text(step, "signal"), abort: abort(&answer), reply: Js::Undef };
        self.calls.insert(at, call);
        self.carry_out(&answer);
        if let Some(why) = text(&answer, "refused") {
            self.end(at, error(&why));
        } else if answer.prop("aborted").truthy() {
            self.end(at, error("stopped"));
        }
    }

    fn step(&mut self, at: usize, step: &Js) {
        let window = self.window(step);
        let op = |name: &str, fields: Vec<(&str, Js)>| {
            let mut entries = vec![("op", Js::str(name))];
            if let Some((number, id)) = &window {
                entries.push(("client", Js::Num((*number).into())));
                entries.push(("clientId", Js::str(&**id)));
            }
            entries.extend(fields);
            Js::obj(entries)
        };
        let workspace = ("workspaceId", step.prop("workspace"));
        let process = ("processId", step.prop("process"));
        let id = format!("call-{at}");
        let aborted = text(step, "signal").is_some_and(|signal| self.stopped.contains(&signal));
        // A call that never reached a window has no id to answer with.
        let call = match step.get("call") {
            Some(Js::Num(call)) if self.calls.contains_key(&(*call as usize)) => {
                format!("call-{call}")
            }
            _ => "unknown".to_owned(),
        };
        match text(step, "op").expect("op").as_str() {
            "policy" => self.policy = merge(&self.policy, &step.prop("policy")),
            "break" => {
                let number = window.expect("window").0;
                if step.prop("broken").truthy() {
                    self.broken.insert(number);
                } else {
                    self.broken.remove(&number);
                }
            }
            "abort" => {
                let signal = text(step, "signal").expect("signal");
                self.stopped.insert(signal.clone());
                let waiting: Vec<usize> = self
                    .calls
                    .iter()
                    .filter(|(_, call)| call.signal.as_ref() == Some(&signal))
                    .map(|(at, _)| *at)
                    .collect();
                for at in waiting {
                    if let Some(abort) = self.calls.get(&at).map(|call| call.abort.clone()) {
                        self.run(&abort);
                    }
                }
            }
            "sync" => drop(self.run(&op("sync", vec![]))),
            "finish" => drop(self.run(&op("finishProcess", vec![workspace, process]))),
            "revision" => {
                let revision = self.run(&op("revision", vec![workspace, process])).prop("revision");
                self.sent.push(Js::Arr(vec![Js::str("revision"), revision]));
            }
            "takeover" => {
                self.run(&op("takeoverState", vec![("state", step.prop("state"))]));
            }
            "advertise" => {
                self.run(&op(
                    "advertise",
                    vec![
                        workspace,
                        ("revision", step.prop("revision")),
                        ("focused", step.prop("focused")),
                        ("background", step.prop("background")),
                        ("humanTakeoverSupported", step.prop("supported")),
                    ],
                ));
            }
            "clear" => {
                self.run(&op("clear", vec![("background", step.prop("background"))]));
            }
            "disconnect" => drop(self.run(&op("disconnect", vec![]))),
            "waiting" => {
                let fields = vec![("id", Js::str(call)), ("waiting", step.prop("waiting"))];
                self.run(&op("waiting", fields));
            }
            "check" => {
                let check = op("navigationCheck", vec![("message", step.prop("message"))]);
                let ask = self.run(&check).prop("ask");
                if ask.truthy() {
                    let key =
                        ["workspaceId", "processId", "site"].map(|key| ask.prop(key).js_string());
                    let allowed =
                        self.saved.contains(&key[2]) || self.saved.contains(&key.join("|"));
                    self.run(&check.spread(vec![("allowed", allowed.into())]));
                }
            }
            "answer" => {
                let fields =
                    vec![("checkId", step.prop("checkId")), ("answer", step.prop("answer"))];
                self.run(&op("navigationAnswer", fields));
            }
            "reply" => {
                let reply = step.prop("reply").spread(vec![("id", Js::str(&*call))]);
                if call != "unknown" {
                    if let Some(waiting) = self.calls.get_mut(&index(&call)) {
                        waiting.reply = reply.prop("result");
                    }
                }
                self.run(&op("reply", vec![("reply", reply), ("kind", step.prop("kind"))]));
            }
            "execute" => {
                let controlling = step.prop("turn");
                let turn = text(step, "turn").or_else(|| {
                    text(step, "signal").and_then(|signal| self.signal_turns.get(&signal).cloned())
                });
                let input = !matches!(step.get("input"), Some(Js::Bool(false)));
                let execute = op(
                    "execute",
                    vec![
                        ("id", Js::str(&*id)),
                        ("newTurnId", Js::str(format!("new-{at}"))),
                        workspace.clone(),
                        process.clone(),
                        ("command", step.prop("command")),
                        ("selectedTab", step.prop("tab")),
                        ("controllingTurnId", controlling),
                        ("turnId", Js::opt_str(turn.as_deref())),
                        ("observedTakeoverRevision", step.prop("observed")),
                        ("inputAllowed", input.into()),
                        ("aborted", aborted.into()),
                    ],
                );
                self.call(at, execute, step, |answer| {
                    Js::obj(vec![
                        ("op", Js::str("abort")),
                        ("id", Js::str(&*id)),
                        workspace.clone(),
                        process.clone(),
                        ("turnId", answer.prop("turnId")),
                    ])
                });
            }
            "ask" if aborted => self.ended.push((at, error("stopped"))),
            "ask" => {
                let fields = vec![("id", Js::str(&*id)), workspace, ("query", step.prop("query"))];
                let abort = Js::obj(vec![("op", Js::str("abort")), ("id", Js::str(&*id))]);
                self.call(at, op("ask", fields), step, |_| abort.clone());
            }
            other => panic!("{other}"),
        }
    }
}

fn merge(base: &Js, patch: &Js) -> Js {
    let mut merged = base.clone();
    for (key, value) in patch.spread_entries() {
        merged.set(&key, value);
    }
    merged
}

#[test]
fn every_recorded_script_matches() {
    let golden = Js::parse(include_str!("fixtures/live_relays/golden.json")).expect("golden");
    let Js::Arr(scripts) = golden else { panic!("scripts") };
    assert!(scripts.len() > 700);
    for (number, script) in scripts.iter().enumerate() {
        let mut caller = Caller::new(script);
        let Js::Arr(steps) = script.prop("steps") else { panic!("steps") };
        for (at, step) in steps.iter().enumerate() {
            caller.step(at, step);
            let sent = std::mem::take(&mut caller.sent);
            let mut ended = std::mem::take(&mut caller.ended);
            ended.sort_by_key(|(call, _)| *call);
            let ended = ended
                .into_iter()
                .map(|(call, outcome)| Js::Arr(vec![Js::Num(call as f64), outcome]))
                .collect();
            let happened = Js::obj(vec![("sent", Js::Arr(sent)), ("ended", Js::Arr(ended))]);
            let expected = script
                .prop("happened")
                .get(&at.to_string())
                .and_then(Js::stringify)
                .unwrap_or_else(|| r#"{"sent":[],"ended":[]}"#.to_owned());
            assert_eq!(
                happened.stringify(),
                Some(expected),
                "script {number}, step {at}: {:?}",
                step.stringify()
            );
        }
    }
}
