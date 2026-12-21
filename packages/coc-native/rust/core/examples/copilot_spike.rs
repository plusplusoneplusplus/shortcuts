//! Spike (not for merge): talk to the Copilot CLI's headless JSON-RPC
//! protocol directly, with no `@github/copilot-sdk`.
//!
//! Usage: `cargo run -p coc-native-core --example copilot_spike -- <cli> [args...]`
//! where `<cli> [args...]` starts the Copilot CLI (e.g. `node /path/to/copilot/index.js`
//! or the native binary). The spike adds `--headless --no-auto-update --stdio`.
//!
//! Env: `SPIKE_CWD` (session working directory, default the current one),
//! `SPIKE_MODEL` (optional model id), `SPIKE_STEPS` (comma list, default all):
//! connect, models, quota, turn, tool, abort, resume.
//!
//! It prints one line per step and per event type, never message text beyond
//! the first 80 characters.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

struct Client {
    stdin: Arc<Mutex<ChildStdin>>,
    next_id: u64,
    responses: Receiver<(u64, Result<Value, Value>)>,
    events: Receiver<Value>,
    pending_events: Vec<Value>,
    child: Child,
}

fn write_frame(stdin: &Mutex<ChildStdin>, msg: &Value) {
    let body = serde_json::to_vec(msg).unwrap();
    let mut out = stdin.lock().unwrap();
    write!(out, "Content-Length: {}\r\n\r\n", body.len()).unwrap();
    out.write_all(&body).unwrap();
    out.flush().unwrap();
}

fn read_frame(reader: &mut impl BufRead) -> Option<Value> {
    let mut length = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse::<usize>().ok();
            }
        }
    }
    let mut body = vec![0u8; length?];
    reader.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

impl Client {
    fn spawn(argv: &[String]) -> Client {
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]).args(["--headless", "--no-auto-update", "--stdio"]);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn copilot");
        let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("  [stderr] {}", truncate(&line, 160));
            }
        });
        let (resp_tx, responses) = channel();
        let (event_tx, events) = channel();
        let writer = stdin.clone();
        std::thread::spawn(move || reader_loop(stdout, writer, resp_tx, event_tx));
        Client { stdin, next_id: 1, responses, events, pending_events: Vec::new(), child }
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id;
        self.next_id += 1;
        write_frame(&self.stdin, &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            // Keep events that arrive while waiting.
            while let Ok(event) = self.events.try_recv() {
                self.pending_events.push(event);
            }
            match self.responses.recv_timeout(Duration::from_millis(50)) {
                Ok((rid, result)) if rid == id => return result,
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(_) => return Err(json!({"message": format!("no response to {method}")})),
            }
        }
    }

    fn next_event(&mut self, timeout: Duration) -> Option<Value> {
        if !self.pending_events.is_empty() {
            return Some(self.pending_events.remove(0));
        }
        self.events.recv_timeout(timeout).ok()
    }
}

fn reader_loop(
    stdout: impl Read,
    stdin: Arc<Mutex<ChildStdin>>,
    responses: Sender<(u64, Result<Value, Value>)>,
    events: Sender<Value>,
) {
    let mut reader = BufReader::new(stdout);
    while let Some(msg) = read_frame(&mut reader) {
        let method = msg.get("method").and_then(Value::as_str);
        match (msg.get("id"), method) {
            (Some(id), Some(method)) => {
                // A request from the CLI to the client.
                println!("  <- request {method}");
                let result = match method {
                    "userInput.request" => json!({"answer": "spike: no user here", "wasFreeform": true}),
                    _ => Value::Null,
                };
                let reply = if result.is_null() {
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("Unhandled method {method}")}})
                } else {
                    json!({"jsonrpc": "2.0", "id": id, "result": result})
                };
                write_frame(&stdin, &reply);
            }
            (Some(id), None) => {
                let id = id.as_u64().unwrap_or(0);
                let result = match msg.get("error") {
                    Some(error) => Err(error.clone()),
                    None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = responses.send((id, result));
            }
            (None, Some("session.event")) => {
                let _ = events.send(msg["params"].clone());
            }
            (None, Some(other)) => println!("  <- notification {other}"),
            _ => {}
        }
    }
    println!("  [stdout closed]");
}

fn truncate(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

fn summary(value: &Value) -> String {
    truncate(&value.to_string(), 200)
}

/// Run one turn: send, answer permission and tool asks, print event types until idle.
fn run_turn(client: &mut Client, session_id: &str, prompt: &str, abort_after: Option<Duration>) -> HashMap<String, usize> {
    let started = Instant::now();
    match client.request("session.send", json!({"sessionId": session_id, "prompt": prompt})) {
        Ok(r) => println!("  send ok {}", summary(&r)),
        Err(e) => {
            println!("  send FAILED {}", summary(&e));
            return HashMap::new();
        }
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut aborted = false;
    loop {
        if let (Some(after), false) = (abort_after, aborted) {
            if started.elapsed() >= after {
                aborted = true;
                let r = client.request("session.abort", json!({"sessionId": session_id}));
                println!("  abort sent at {:?}: {}", started.elapsed(), r.map(|v| summary(&v)).unwrap_or_else(|e| summary(&e)));
            }
        }
        let Some(params) = client.next_event(Duration::from_millis(200)) else {
            if started.elapsed() > Duration::from_secs(180) {
                println!("  TIMEOUT waiting for idle");
                break;
            }
            continue;
        };
        let event = &params["event"];
        let kind = event["type"].as_str().unwrap_or("?").to_string();
        let first = !counts.contains_key(&kind);
        *counts.entry(kind.clone()).or_default() += 1;
        let data = &event["data"];
        match kind.as_str() {
            "permission.requested" => {
                let request_id = data["requestId"].clone();
                println!("  permission.requested kind={} -> approve-once", data["permissionRequest"]["kind"]);
                let r = client.request(
                    "session.permissions.handlePendingPermissionRequest",
                    json!({"sessionId": session_id, "requestId": request_id, "result": {"kind": "approve-once"}}),
                );
                println!("    answered: {}", r.map(|v| summary(&v)).unwrap_or_else(|e| summary(&e)));
            }
            "assistant.message" => println!("  assistant.message: {}", truncate(data["content"].as_str().unwrap_or(""), 80)),
            "tool.execution_start" => println!("  tool start {} {}", data["toolName"], truncate(&data["arguments"].to_string(), 80)),
            "tool.execution_complete" => println!("  tool complete success={}", data["success"]),
            "assistant.usage" => println!("  usage in={} out={} model={}", data["inputTokens"], data["outputTokens"], data["model"]),
            "session.usage_info" => println!("  usage_info current={} limit={}", data["currentTokens"], data["tokenLimit"]),
            "session.error" => println!("  session.error: {}", summary(data)),
            "abort" => println!("  abort event: {}", summary(data)),
            _ if first => println!("  event {kind}"),
            _ => {}
        }
        if kind == "session.idle" {
            break;
        }
    }
    println!("  turn took {:?}; event counts: {:?}", started.elapsed(), counts);
    counts
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    assert!(!argv.is_empty(), "usage: copilot_spike <cli> [args...]");
    let steps = std::env::var("SPIKE_STEPS").unwrap_or_else(|_| "connect,models,quota,turn,tool,abort,resume".into());
    let has = |s: &str| steps.split(',').any(|x| x == s);
    let cwd = std::env::var("SPIKE_CWD").unwrap_or_else(|_| std::env::current_dir().unwrap().to_string_lossy().into_owned());
    let model = std::env::var("SPIKE_MODEL").ok();

    let mut client = Client::spawn(&argv);
    let t = Instant::now();
    let connect = client.request(
        "connect",
        json!({"supportedTaskKinds": ["agent", "client", "shell"], "clientInfo": {"name": "coc-spike", "version": "0"}}),
    );
    match &connect {
        Ok(r) => println!("STEP connect ok in {:?}: protocolVersion={}", t.elapsed(), r["protocolVersion"]),
        Err(e) => {
            println!("STEP connect error {}; trying ping", summary(e));
            println!("  ping: {:?}", client.request("ping", json!({})).map(|v| summary(&v)));
        }
    }
    if has("models") {
        match client.request("models.list", json!({})) {
            Ok(r) => {
                let models = r["models"].as_array().cloned().unwrap_or_default();
                let ids: Vec<String> = models.iter().take(8).map(|m| m["id"].as_str().unwrap_or("?").to_string()).collect();
                println!("STEP models ok: {} models, first {:?}", models.len(), ids);
                if let Some(m) = models.first() {
                    println!("  first model keys: {:?}", m.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>()));
                }
            }
            Err(e) => println!("STEP models FAILED {}", summary(&e)),
        }
    }
    if has("quota") {
        match client.request("account.getQuota", json!({})) {
            Ok(r) => println!("STEP quota ok: keys {:?}", r.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>())),
            Err(e) => println!("STEP quota FAILED {}", summary(&e)),
        }
    }
    let mut create = json!({
        "workingDirectory": cwd,
        "requestPermission": true,
        "requestUserInput": true,
        "streaming": true,
        "envValueMode": "direct",
        "systemMessage": {"mode": "append", "content": "You are being tested by a protocol spike. Keep replies to one short line."},
    });
    if let Some(model) = &model {
        create["model"] = json!(model);
    }
    let session_id = match client.request("session.create", create) {
        Ok(r) => {
            println!("STEP session.create ok: {}", summary(&r));
            r["sessionId"].as_str().unwrap_or_default().to_string()
        }
        Err(e) => {
            println!("STEP session.create FAILED {}", summary(&e));
            return;
        }
    };
    if has("turn") {
        println!("STEP turn (plain reply)");
        run_turn(&mut client, &session_id, "Reply with exactly: SPIKE-OK", None);
    }
    if has("tool") {
        println!("STEP tool (shell + permission)");
        run_turn(&mut client, &session_id, "Run the shell command `echo spike-tool` and then reply DONE.", None);
    }
    if has("abort") {
        println!("STEP abort (long turn, abort after 4s)");
        run_turn(
            &mut client,
            &session_id,
            "Count slowly from 1 to 200, one number per line, using a shell command `for i in $(seq 1 200); do echo $i; sleep 0.2; done`.",
            Some(Duration::from_secs(4)),
        );
    }
    let _ = client.child.kill();
    let _ = client.child.wait();
    if has("resume") {
        println!("STEP resume (new process, session.resume {session_id})");
        let mut client = Client::spawn(&argv);
        let _ = client.request("connect", json!({"supportedTaskKinds": ["agent", "client", "shell"]}));
        match client.request(
            "session.resume",
            json!({"sessionId": session_id, "workingDirectory": cwd, "requestPermission": true, "streaming": true, "envValueMode": "direct"}),
        ) {
            Ok(r) => {
                println!("  resume ok: {}", summary(&r));
                run_turn(&mut client, &session_id, "What exact text did I ask you to reply with in my first message? Answer in one line.", None);
            }
            Err(e) => println!("  resume FAILED {}", summary(&e)),
        }
        let _ = client.child.kill();
        let _ = client.child.wait();
    }
    println!("DONE");
}
