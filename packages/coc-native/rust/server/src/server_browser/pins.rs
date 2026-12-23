//! Saved comments' pins, drawn over a page in a script world of their own.

use std::sync::PoisonError;

use coc_native_core::ralph::json::Js;

use super::page::{evaluate, Outcome};
use super::tab::Tab;
use super::{js, json_text, length, scripts, text};

const WORLD: &str = "coc-page-pins";
/// Hides or shows the pins around an agent's screenshot; true when there are any.
pub const HIDE: &str = "(() => { const host = document.querySelector(\"coc-page-pins\"); host?.style.setProperty('visibility', \"hidden\", 'important'); return !!host; })()";
pub const SHOW: &str = "(() => { const host = document.querySelector(\"coc-page-pins\"); host?.style.setProperty('visibility', \"visible\", 'important'); return !!host; })()";

/// The command goes into the page as data; this only bounds it.
pub fn is_valid(command: &Js) -> bool {
    let has_text = |value: &Js, key: &str| text(value, key).is_some();
    let pin = |pin: &Js| {
        let target = pin.prop("target");
        let place = if target.get("tag").is_some() {
            has_text(&target, "tag")
                && has_text(&target, "text")
                && matches!(target.get("shadowHosts"), Some(Js::Arr(_)))
        } else {
            let finite = |key: &&str| matches!(target.get(key), Some(Js::Num(n)) if n.is_finite());
            ["x", "y", "width", "height"].iter().all(finite)
        };
        text(pin, "id").is_some_and(|id| length(id) <= 128)
            && matches!(pin.get("number"), Some(Js::Num(n)) if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
            && matches!(text(pin, "state"), Some("open" | "sent" | "fixed"))
            && place
    };
    matches!(command.get("pins"), Some(Js::Arr(pins)) if pins.len() <= 500 && pins.iter().all(pin))
        && matches!(command.get("reveal"), None | Some(Js::Str(_)))
}

impl Tab {
    /// Draws `command`'s pins on the page; answers which ones have lost their
    /// element and which were clicked.
    pub async fn show_pins(&self, command: &Js) -> Result<Js, String> {
        let known = |context| *self.pins.lock().unwrap_or_else(PoisonError::into_inner) = context;
        let before = *self.pins.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(context) = before {
            match self.draw_pins(command, context).await {
                Ok(report) => return Ok(report),
                Err(_) => known(None),
            }
        }
        let none = js!({ "gone": Js::Arr(vec![]), "clicked": Js::Arr(vec![]) });
        if matches!(command.prop("pins"), Js::Arr(pins) if pins.is_empty()) {
            return Ok(none);
        }
        let frame = self.cdp("Page.getFrameTree", js!({})).await?.prop("frameTree").prop("frame");
        let context = self.isolated_world(&frame.prop("id").js_string(), WORLD).await?;
        known(Some(context));
        self.draw_pins(command, context).await
    }

    async fn draw_pins(&self, command: &Js, context: i64) -> Result<Js, String> {
        let expression = format!("({})({})", scripts::PINS, json_text(command));
        let drawn = evaluate(self, &expression, Some(context), None, false).await?;
        let Outcome::Value(report) = drawn else {
            return Err("Page pins failed to draw.".into());
        };
        let report = report.unwrap_or_default();
        let list = |value: Js| match value {
            Js::Arr(list) => list,
            _ => Vec::new(),
        };
        let pins: Vec<Js> = list(command.prop("pins")).iter().map(|pin| pin.prop("id")).collect();
        let ids = |key: &str| {
            let ids = list(report.prop(key)).into_iter().filter(|id| pins.contains(id));
            Js::Arr(ids.collect())
        };
        Ok(js!({ "gone": ids("gone"), "clicked": ids("clicked") }))
    }

    /// A fresh script world in a frame's current document.
    pub async fn isolated_world(&self, frame: &str, name: &str) -> Result<i64, String> {
        let world = js!({ "frameId": frame, "worldName": name });
        let world = self.cdp("Page.createIsolatedWorld", world).await?;
        match world.get("executionContextId") {
            Some(Js::Num(context)) => Ok(*context as i64),
            _ => Err("Isolated world is unavailable.".into()),
        }
    }
}
