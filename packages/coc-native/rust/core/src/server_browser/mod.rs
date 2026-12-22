//! The server's own headless Chromium: which browser to start and how, what
//! to say when it stops, and what one viewer input is to a page. coc keeps the
//! process, its pipes and the tabs.

mod chromium;
mod input;

use crate::ralph::json::Js;

/// Runs one operation; `op` names it. An error is the message to throw.
pub fn run(op: &Js) -> Result<Js, String> {
    let text = |key: &str| match op.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    };
    Ok(match text("op").as_str() {
        "findChromium" => {
            Js::Str(chromium::find(&text("platform"), &op.prop("env"), &text("home"))?)
        }
        "exitMessage" => Js::Str(chromium::exit_message(op)),
        "inputCall" => input::call(&op.prop("input"), &op.prop("size"), &text("platform")),
        other => return Err(format!("unknown server browser operation {other}")),
    })
}
