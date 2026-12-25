//! The engine of `run_tool_script` where there is no Node: this program,
//! started as `coc-server tool-script`, runs one script in QuickJS.
//!
//! It takes the place of the Node process of `coc_native_core::tool_script` and
//! speaks its lines (`child.js`): the first line of input starts the script,
//! later ones answer its calls, and each line of output is a message of the
//! script. It runs the same `worker.js`, for which `prelude.js` stands in for
//! Node. A process per script keeps a script's memory and crashes away from the
//! server, and ending the process ends a script that never stops.
//!
//! Only a server archive uses it ([`engine`]). QuickJS has no `Intl`, which the
//! tool's description says there; the rest of the language is the same.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver};
use std::thread;

use coc_native_core::tool_script::{Engine, Node, OWN_ENGINE};
use rquickjs::function::IntoArgs;
use rquickjs::{CatchResultExt, Context, Ctx, Function, Object, Persistent, Runtime};
use serde_json::json;

const PRELUDE: &str = include_str!("script_engine/prelude.js");
/// The part of the thread's stack that scripts may use; the rest is for the
/// native functions they call last.
const SCRIPT_STACK: usize = 8 << 20;
const THREAD_STACK: usize = 2 * SCRIPT_STACK;

/// What runs a script: `node`, or this program where none is named.
pub fn engine(node: Option<String>, env: HashMap<String, String>) -> Engine {
    match node {
        Some(command) => Engine::Node(Node { command, env: env.into_iter().collect() }),
        None => Engine::Own(std::env::current_exe().unwrap_or_default()),
    }
}

/// Whether this program was started to run a script.
pub fn is_script_engine(first: Option<&std::ffi::OsStr>) -> bool {
    first.is_some_and(|first| first == OWN_ENGINE)
}

/// Runs the script on stdin until stdin ends.
pub fn run() -> ExitCode {
    let (lines, heard) = mpsc::channel();
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = lines.send(line);
        }
        // Also while the script is busy.
        std::process::exit(0);
    });
    let script = thread::Builder::new().stack_size(THREAD_STACK).spawn(move || serve(&heard));
    match script.map(thread::JoinHandle::join) {
        Ok(Ok(Ok(()))) => ExitCode::SUCCESS,
        Ok(Ok(Err(error))) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
        _ => ExitCode::FAILURE,
    }
}

fn say(line: &str) {
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
        // Nobody listens any more.
        std::process::exit(0);
    }
}

fn serve(heard: &Receiver<String>) -> Result<(), String> {
    let Ok(start) = heard.recv() else { return Ok(()) };
    let limit = serde_json::from_str::<serde_json::Value>(&start)
        .ok()
        .and_then(|start| start["maxOldGenerationSizeMb"].as_f64())
        .ok_or("the first line does not start a script")?;
    let text = |error: rquickjs::Error| error.to_string();
    let runtime = Runtime::new().map_err(text)?;
    runtime.set_memory_limit(limit as usize * 1024 * 1024);
    runtime.set_max_stack_size(SCRIPT_STACK);
    let script = Context::full(&runtime).map_err(text)?;
    let host = Context::full(&runtime).map_err(text)?;

    let realm = script.with(|ctx| Persistent::save(&ctx, ctx.globals()));
    let port = host.with(|ctx| {
        let start = || {
            let prelude: Function = ctx.eval(PRELUDE)?;
            let say = Function::new(ctx.clone(), |line: String| say(&line))?;
            let port: Object = prelude.call((say, realm.restore(&ctx)?, start))?;
            Ok(Persistent::save(&ctx, port))
        };
        start().catch(&ctx).map_err(|error| error.to_string())
    })?;
    let tracker = port.clone();
    runtime.set_host_promise_rejection_tracker(Some(Box::new(
        move |ctx, promise, reason, handled| {
            report(&ctx, call(&ctx, &tracker, "rejected", (promise, reason, handled)));
        },
    )));

    host.with(|ctx| report(&ctx, call(&ctx, &port, "begin", ())));
    loop {
        host.with(|ctx| {
            while let Err(error) = ctx.drain_jobs() {
                report(&ctx, error.into_value(&ctx).and_then(|error| Err(ctx.throw(error))));
            }
            report(&ctx, call(&ctx, &port, "settle", ()));
        });
        let Ok(line) = heard.recv() else { return Ok(()) };
        host.with(|ctx| report(&ctx, call(&ctx, &port, "hear", (line,))));
    }
}

type Port = Persistent<Object<'static>>;

/// Calls what the prelude gave back.
fn call<'js>(
    ctx: &Ctx<'js>,
    port: &Port,
    name: &str,
    args: impl IntoArgs<'js>,
) -> rquickjs::Result<()> {
    port.clone().restore(ctx)?.get::<_, Function>(name)?.call(args)
}

fn report<'js>(ctx: &Ctx<'js>, called: rquickjs::Result<()>) {
    if let Err(error) = called.catch(ctx) {
        fail(&error.to_string());
    }
}

/// Ends the script with an error of the engine itself, such as no memory left.
fn fail(message: &str) {
    let error = json!({ "name": "Error", "message": message });
    say(&json!({ "type": "done", "ok": false, "error": error }).to_string());
}
