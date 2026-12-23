//! The server's own headless Chromium: which browser to start, what to say when
//! it stops, which pages a window may show, which cookies a shared sign-in
//! brings, and what one viewer input is to a page. coc keeps the
//! process, its pipes and the tabs.

mod chromium;
mod input;
mod pages;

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
        "pageAllowed" => Js::Bool(pages::allowed(&text("url"), &op.prop("sites"))),
        "pageRefusal" => Js::Str(pages::refusal(&text("url"), &op.prop("sites"))),
        "signIn" => pages::sign_in(&text("url"), &op.prop("cookies"))?,
        other => return Err(format!("unknown server browser operation {other}")),
    })
}
