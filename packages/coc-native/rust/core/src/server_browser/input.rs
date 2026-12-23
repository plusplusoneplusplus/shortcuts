//! One viewer input as the DevTools call that plays it into a page.

use crate::ralph::json::Js;

const ALT: u8 = 1;
const CTRL: u8 = 2;
const META: u8 = 4;
const SHIFT: u8 = 8;

/// Editing shortcuts are the browser's own on every platform; a synthetic key
/// press does not run them everywhere.
fn editing_command(key: &str, shift: bool) -> Option<&'static str> {
    match key.to_lowercase().as_str() {
        "a" => Some("selectAll"),
        "z" => Some(if shift { "redo" } else { "undo" }),
        "y" => Some("redo"),
        _ => None,
    }
}

/// `[method, params]` for an input into a page of this size. `platform` is
/// the server's, whose shortcut key the page expects.
pub(super) fn call(input: &Js, size: &Js, platform: &str) -> Js {
    let field = |key: &str| input.prop(key);
    let on = |key: &str| field(key).truthy();
    let bit = |key: &str, bit: u8| if on(key) { bit } else { 0 };
    let primary = if platform == "darwin" { META } else { CTRL };
    let modifiers =
        bit("alt", ALT) | bit("shift", SHIFT) | bit("control", CTRL) | bit("primary", primary);
    let modifiers = ("modifiers", Js::Num(f64::from(modifiers)));
    // Positions are fractions of the page.
    let at = |key: &str, side: &str| Js::Num(field(key).to_number() * size.prop(side).to_number());
    let place = vec![("x", at("x", "width")), ("y", at("y", "height")), modifiers.clone()];
    let event = field("event").js_string();
    let (method, params) = match field("kind").js_string().as_str() {
        "mouse" => {
            let kind = match event.as_str() {
                "move" => "mouseMoved",
                "down" => "mousePressed",
                _ => "mouseReleased",
            };
            let press = vec![
                ("type", Js::str(kind)),
                ("button", field("button")),
                ("buttons", field("buttons")),
                ("clickCount", field("clicks")),
            ];
            ("Input.dispatchMouseEvent", [place, press].concat())
        }
        "wheel" => {
            let turn = vec![
                ("type", Js::str("mouseWheel")),
                ("deltaX", field("deltaX")),
                ("deltaY", field("deltaY")),
            ];
            ("Input.dispatchMouseEvent", [place, turn].concat())
        }
        "text" => ("Input.insertText", vec![("text", field("text"))]),
        "key" => {
            let key = field("key").js_string();
            let mut params = vec![
                ("key", field("key")),
                ("code", field("code")),
                ("windowsVirtualKeyCode", field("keyCode")),
                modifiers,
            ];
            if event == "up" {
                params.push(("type", Js::str("keyUp")));
            } else {
                let text = match key.as_str() {
                    _ if on("primary") || on("control") => None,
                    "Enter" => Some("\r"),
                    key => Some(key).filter(|key| key.chars().count() == 1),
                };
                let command = editing_command(&key, field("shift") == Js::Bool(true))
                    .filter(|_| on("primary"));
                params.extend([
                    ("type", Js::str(if text.is_some() { "keyDown" } else { "rawKeyDown" })),
                    ("autoRepeat", Js::Bool(field("repeat") == Js::Bool(true))),
                    ("text", Js::opt_str(text)),
                    ("commands", command.map_or(Js::Undef, |c| Js::Arr(vec![Js::str(c)]))),
                ]);
            }
            ("Input.dispatchKeyEvent", params)
        }
        // An unknown kind plays nothing.
        _ => return Js::Undef,
    };
    Js::Arr(vec![Js::str(method), Js::obj(params)])
}
