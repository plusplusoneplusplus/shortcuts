//! Comment mode: an overlay in a script world of its own in which a user picks
//! elements and areas of one document and comments on them. A mode that ended
//! cannot start again, and nothing is installed on later documents.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_native_core::ralph::json::Js;
use reqwest::Url;
use tokio::sync::{Mutex as Queue, OnceCell};
use tokio::time::{interval, MissedTickBehavior};

use super::page::{evaluate, Outcome};
use super::tab::{Cancel, Tab};
use super::{js, json_text, length, number, scripts, slice, text};

const WORLD: &str = "coc-browser-annotation";
const POLL: Duration = Duration::from_millis(100);
const MOST_EVENTS: usize = 33;
const LONGEST_REPORT: usize = 1_048_576;
const NOT_ACTIVE: &str = "Annotation document is no longer active.";
const STALE: &str = "Annotation selection is stale.";

/// Hears `{ type: 'events', events }` and, once, `{ type: 'ended', reason, error? }`.
pub type Sink = Box<dyn Fn(Js) + Send + Sync>;

#[derive(Default)]
struct State {
    /// Whether page events count yet.
    live: bool,
    /// The document's frame and the overlay's script world, once known.
    frame: Option<String>,
    context: Option<i64>,
}

/// One comment mode on one document.
pub struct Mode {
    tab: Arc<Tab>,
    /// Tells this mode's commands from an earlier one's in the page.
    session: String,
    /// Whether the user picks one thing only.
    pick: bool,
    sink: Sink,
    state: Mutex<State>,
    /// Everything asked of the page, one at a time.
    turn: Queue<()>,
    ended: Cancel,
    removed: OnceCell<()>,
}

impl Tab {
    /// Enters comment mode after the running command, ending the mode another
    /// viewer has open. The answer tells whether it became active.
    pub fn annotate(
        self: &Arc<Self>,
        sink: Sink,
        pick: bool,
    ) -> (Arc<Mode>, impl Future<Output = bool> + Send + 'static) {
        let mode = Arc::new(Mode {
            tab: Arc::clone(self),
            session: uuid::Uuid::new_v4().to_string(),
            pick,
            sink,
            state: Mutex::default(),
            turn: Queue::default(),
            ended: Cancel::default(),
            removed: OnceCell::new(),
        });
        let previous = {
            let mut comments = self.comments.lock().unwrap_or_else(PoisonError::into_inner);
            comments.replace(Arc::clone(&mode))
        };
        let stopped = previous.map(|previous| previous.stop("stop"));
        let (tab, starting) = (Arc::clone(self), Arc::clone(&mode));
        let started = async move {
            let start = move |_page| async move {
                if let Some(stopped) = stopped {
                    stopped.await;
                }
                starting.start().await
            };
            tab.command(std::future::pending(), start).await == Ok(true)
        };
        (mode, started)
    }

    async fn capture_selection(&self, rect: &Js) -> Result<Js, String> {
        let metrics = self.cdp("Page.getLayoutMetrics", js!({})).await?;
        let shown = metrics.prop("cssLayoutViewport");
        let clip = js!({
            "x": number(rect, "x") + number(&shown, "pageX"),
            "y": number(rect, "y") + number(&shown, "pageY"),
            "width": rect.prop("width"), "height": rect.prop("height"), "scale": 1.0,
        });
        let picture = js!({ "format": "png", "captureBeyondViewport": true, "clip": clip });
        let data = self.picture(picture).await?;
        let header = data.get(..32).and_then(|data| BASE64_STANDARD.decode(data).ok());
        let header = header.ok_or("Browser screenshot returned no image")?;
        let side = |at: usize| {
            let bytes = [header[at], header[at + 1], header[at + 2], header[at + 3]];
            f64::from(u32::from_be_bytes(bytes))
        };
        let url = format!("data:image/png;base64,{data}");
        Ok(js!({ "dataUrl": url, "width": side(16), "height": side(20) }))
    }
}

impl Mode {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn has_ended(&self) -> bool {
        self.ended.check().is_err()
    }

    /// True once the document confirms the overlay; false when the mode ended
    /// meanwhile.
    async fn start(self: &Arc<Self>) -> Result<bool, String> {
        let started = {
            let _turn = self.turn.lock().await;
            self.install().await
        };
        match started {
            _ if self.has_ended() => Ok(false),
            Ok(()) => {
                let mode = Arc::clone(self);
                tokio::spawn(async move { mode.follow().await });
                Ok(true)
            }
            Err(error) => {
                self.fail(&error).await;
                Err(error)
            }
        }
    }

    async fn install(self: &Arc<Self>) -> Result<(), String> {
        self.ended.check()?;
        self.tab.settle(&self.ended).await?;
        self.ended.check()?;
        self.state().live = true;
        let tree = self.tab.cdp("Page.getFrameTree", js!({})).await?;
        self.ended.check()?;
        let frame = tree.prop("frameTree").prop("frame");
        let id = text(&frame, "id").filter(|id| !id.is_empty());
        let id = id.ok_or("Annotation page has no main frame.")?;
        if !is_web_page(&frame) {
            return Err(
                "Browser annotation is unavailable for PDFs, previews or the CoC app.".into()
            );
        }
        self.state().frame = Some(id.to_owned());
        let context = self.tab.isolated_world(id, WORLD).await?;
        // Kept even when the mode ended: a late overlay is removed there.
        self.state().context = Some(context);
        self.ended.check()?;
        let pick = self.pick.then_some(true);
        let report = self
            .run(js!({ "action": "start", "session": self.session, "captureRequired": true, "pick": pick }))
            .await?;
        self.ended.check()?;
        if !is_active(&report) {
            return Err("Annotation overlay did not start.".into());
        }
        self.deliver(&report).await
    }

    /// Fetches what the user did until the mode ends.
    async fn follow(self: Arc<Self>) {
        let mut polls = interval(POLL);
        polls.set_missed_tick_behavior(MissedTickBehavior::Delay);
        polls.tick().await;
        loop {
            tokio::select! {
                _ = self.ended.stopped() => return,
                _ = polls.tick() => {}
            }
            if self.report("drain", None).await.is_err() {
                return;
            }
        }
    }

    /// Runs one action and passes on what the page reports.
    async fn report(self: &Arc<Self>, action: &str, id: Option<&str>) -> Result<(), String> {
        let done = async {
            let _turn = self.turn.lock().await;
            if self.has_ended() {
                return Ok(());
            }
            let command = js!({ "action": action, "session": self.session, "id": id });
            let report = self.run(command).await?;
            if self.has_ended() {
                Ok(())
            } else {
                self.deliver(&report).await
            }
        };
        let done = done.await;
        if let Err(error) = &done {
            self.fail(error).await;
        }
        done
    }

    /// Removes a saved pin from the overlay.
    pub async fn remove(self: &Arc<Self>, id: &Js) -> Result<(), String> {
        match id {
            Js::Str(id) if is_pin(Some(&Js::str(&**id))) => self.report("remove", Some(id)).await,
            _ => Err("Invalid browser annotation pin".into()),
        }
    }

    /// Nothing is reported once this returns; the answer waits until the
    /// overlay is removed.
    pub fn stop(self: &Arc<Self>, why: &str) -> impl Future<Output = ()> + Send + 'static {
        self.end(why, None);
        let mode = Arc::clone(self);
        let removed = tokio::spawn(async move { mode.clean_up().await });
        async move {
            let _ = removed.await;
        }
    }

    async fn fail(self: &Arc<Self>, error: &str) {
        if !self.has_ended() {
            self.end("failed", Some(error));
            self.clean_up().await;
        }
    }

    fn end(self: &Arc<Self>, why: &str, error: Option<&str>) {
        {
            let mut comments = self.tab.comments.lock().unwrap_or_else(PoisonError::into_inner);
            if self.has_ended() {
                return;
            }
            self.ended.stop(why);
            if comments.as_ref().is_some_and(|open| Arc::ptr_eq(open, self)) {
                *comments = None;
            }
        }
        (self.sink)(js!({ "type": "ended", "reason": why, "error": error }));
    }

    async fn clean_up(&self) {
        let remove = || async {
            let _turn = self.turn.lock().await;
            // Never in another world: the overlay is only in its own document.
            if self.state().context.is_some() {
                let _ = self.run(js!({ "action": "stop", "session": self.session })).await;
            }
        };
        self.removed.get_or_init(remove).await;
    }

    /// Runs one command of the overlay's script.
    async fn run(&self, command: Js) -> Result<Js, String> {
        let context = self.state().context;
        let mut expression = format!(
            "({})({},({}),({}))",
            scripts::ANNOTATION,
            json_text(&command),
            scripts::CLIP_RECT,
            scripts::ANNOTATION_SNAPSHOT
        );
        if text(&command, "action") == Some("capture") && command.prop("hidden").truthy() {
            // After two frames the overlay is gone from the picture too. A
            // suspended page must fail soon, so that it can be shown again.
            expression = format!(
                "(async () => {{
    const result = {expression};
    if (result.capture) await new Promise((resolve, reject) => {{
        const timer = setTimeout(() => reject(new Error('Annotation paint timed out.')), 1000);
        requestAnimationFrame(() => requestAnimationFrame(() => {{ clearTimeout(timer); resolve(); }}));
    }});
    return result;
}})()"
            );
        }
        match evaluate(&self.tab, &expression, context, None, true).await? {
            Outcome::Value(Some(report)) if is_report(&report) => Ok(report),
            Outcome::Value(_) => Err("Annotation script returned an invalid report.".into()),
            Outcome::Threw(_) => Err("Annotation script failed in the page.".into()),
        }
    }

    /// Passes on what the user did, with a picture of each new selection.
    async fn deliver(self: &Arc<Self>, report: &Js) -> Result<(), String> {
        let reported = events(report);
        let mut passed = Vec::new();
        for event in reported {
            if self.has_ended() {
                return Ok(());
            }
            let fresh = text(event, "type") == Some("selection")
                && event.prop("captureId").truthy()
                && is_active(report);
            if !fresh {
                passed.push(event.clone());
                continue;
            }
            let image = self.capture(event).await;
            if self.has_ended() {
                return Ok(());
            }
            let error = image.as_ref().err().map(|error| slice(error, 0, 500));
            let captured = js!({
                "action": "captured", "session": self.session, "selection": event, "error": error.clone(),
            });
            let ready = self.run(captured).await?;
            match image {
                Err(_) => {
                    let mut event = event.clone();
                    event.set("captureError", Js::Str(error.unwrap_or_default()));
                    passed.push(event);
                }
                Ok(_) if self.has_ended() => return Ok(()),
                Ok(image) if ready.prop("capture").truthy() => {
                    let mut event = event.clone();
                    event.set("image", image);
                    passed.push(event);
                }
                Ok(_) => {}
            }
        }
        if !passed.is_empty() && !self.has_ended() {
            (self.sink)(js!({ "type": "events", "events": passed }));
        }
        if !is_active(report) && !self.has_ended() {
            let exit = reported.iter().find(|event| text(event, "type") == Some("exit"));
            let why = exit.and_then(|exit| text(exit, "reason")).unwrap_or("unavailable");
            drop(self.stop(why));
        }
        Ok(())
    }

    /// A picture of a selection without the overlay, which is always shown again.
    async fn capture(self: &Arc<Self>, selection: &Js) -> Result<Js, String> {
        if self.has_ended() || self.state().context.is_none() {
            return Err(NOT_ACTIVE.into());
        }
        let hide = |hidden: bool| {
            let command = js!({
                "action": "capture", "session": self.session, "selection": selection,
                "hidden": hidden,
            });
            self.run(command)
        };
        let is_shown =
            |report: &Js| !self.has_ended() && is_active(report) && report.prop("capture").truthy();
        let picture = async {
            if !is_shown(&hide(true).await?) {
                return Err(STALE.to_owned());
            }
            self.tab.capture_selection(&selection.prop("rect")).await
        };
        let picture = picture.await;
        match hide(false).await {
            Ok(restored) if is_shown(&restored) => picture,
            Ok(_) => picture.and(Err(STALE.into())),
            Err(error) => {
                if !self.has_ended() {
                    self.end("failed", Some(&error));
                    // The page is this capture's until it returns.
                    drop(self.stop("failed"));
                }
                picture.and(Err(error))
            }
        }
    }

    /// The mode ends with its document.
    pub fn event(self: &Arc<Self>, method: &str, params: &Js) {
        let why = {
            let state = self.state();
            if !state.live {
                return;
            }
            let own = |key| {
                text(params, key)
                    .is_some_and(|id| state.frame.as_deref().is_none_or(|own| own == id))
            };
            match method {
                "Page.frameNavigated" => {
                    let frame = params.prop("frame");
                    let top = frame.prop("id").truthy() && text(&frame, "parentId").is_none();
                    top.then_some("navigation")
                }
                "Page.frameStartedLoading"
                | "Page.navigatedWithinDocument"
                | "Page.frameDetached" => own("frameId").then_some("navigation"),
                "Runtime.executionContextsCleared"
                | "Inspector.detached"
                | "Inspector.targetCrashed" => Some("unavailable"),
                "Runtime.executionContextDestroyed" => state
                    .context
                    .is_some_and(|own| number(params, "executionContextId") == own as f64)
                    .then_some("unavailable"),
                _ => None,
            }
        };
        if let Some(why) = why.filter(|_| !self.has_ended()) {
            drop(self.stop(why));
        }
    }
}

/// Decided by what Chromium says about the document, never the page itself.
fn is_web_page(frame: &Js) -> bool {
    let (Some(url), Some(kind)) = (text(frame, "url"), text(frame, "mimeType")) else {
        return false;
    };
    let kind = kind.trim().to_lowercase();
    let kind = kind.split(';').next().unwrap_or_default().trim_end();
    let pdf = ["application/pdf", "application/x-google-chrome-pdf"].contains(&kind);
    let path = Url::parse(url).map(|url| url.path().to_lowercase()).unwrap_or_default();
    let web = url.starts_with("http:") || url.starts_with("https:");
    web && !kind.is_empty() && !pdf && !path.ends_with(".pdf")
}

fn is_active(report: &Js) -> bool {
    report.prop("active") == Js::Bool(true)
}

fn events(report: &Js) -> &[Js] {
    match report.get("events") {
        Some(Js::Arr(events)) => events,
        _ => &[],
    }
}

/// Pins are numbered from 1.
fn is_pin(id: Option<&Js>) -> bool {
    let Some(Js::Str(id)) = id else { return false };
    let digits = id.len() <= 16 && id.bytes().all(|byte| byte.is_ascii_digit());
    digits && !id.starts_with('0') && id.parse::<u64>().is_ok_and(|id| id <= 9_007_199_254_740_991)
}

/// The page could answer anything; this bounds what is passed on.
fn is_report(report: &Js) -> bool {
    matches!(report.get("active"), Some(Js::Bool(_)))
        && matches!(report.get("events"), Some(Js::Arr(_)))
        && matches!(report.get("capture"), None | Some(Js::Bool(_)))
        && events(report).len() <= MOST_EVENTS
        && json_text(report).len() <= LONGEST_REPORT
        && events(report).iter().all(is_event)
}

fn is_event(event: &Js) -> bool {
    match text(event, "type") {
        Some("exit") => matches!(
            text(event, "reason"),
            Some("escape" | "navigation" | "removed" | "overflow" | "stop")
        ),
        Some("delete") => is_pin(event.get("id")),
        Some("selection") => is_selection(event),
        Some("comment") => {
            let numbered = matches!(event.get("number"), Some(Js::Num(n)) if n.fract() == 0.0 && (1.0..=100.0).contains(n));
            let comment = text(event, "comment").is_some_and(|comment| {
                !coc_native_core::forge_utils::js_trim(comment).is_empty()
                    && length(comment) <= 8000
            });
            let selection = event.prop("selection");
            is_pin(event.get("id"))
                && numbered
                && comment
                && text(&selection, "type") == Some("selection")
                && is_selection(&selection)
        }
        _ => false,
    }
}

fn is_selection(selection: &Js) -> bool {
    let (rect, page) = (selection.prop("rect"), selection.prop("page"));
    let (element, viewport) = (selection.prop("element"), page.prop("viewport"));
    let side = |value: &Js, key: &str| match value.get(key) {
        Some(Js::Num(side)) if side.is_finite() => Some(*side),
        _ => None,
    };
    let sides = ["x", "y", "width", "height"].map(|key| side(&rect, key));
    let shown = ["width", "height", "devicePixelRatio"].map(|key| side(&viewport, key));
    let ([Some(x), Some(y), Some(width), Some(height)], [Some(wide), Some(high), Some(ratio)]) =
        (sides, shown)
    else {
        return false;
    };
    let placed = x >= 0.0 && y >= 0.0 && width > 0.0 && height > 0.0;
    let inside = wide > 0.0 && high > 0.0 && ratio > 0.0 && x + width <= wide && y + height <= high;
    let texts = |value: &Js, keys: &[&str]| keys.iter().all(|key| text(value, key).is_some());
    let list = |key: &str, may_be_null: bool| match element.get(key) {
        Some(Js::Arr(list)) => {
            list.iter().all(|item| matches!(item, Js::Str(_)) || (may_be_null && *item == Js::Null))
        }
        _ => false,
    };
    let is_element = || {
        matches!(element.get("selector"), Some(Js::Null | Js::Str(_)))
            && list("shadowHosts", true)
            && list("classes", false)
            && texts(&element, &["tag", "id", "text", "outerHTML"])
    };
    let kind = match text(selection, "kind") {
        Some("area") => true,
        Some("element") => is_element(),
        _ => false,
    };
    kind && placed
        && inside
        && texts(&page, &["url", "title"])
        && matches!(selection.get("immediate"), Some(Js::Bool(_)))
        && (selection.get("captureId").is_none() || is_pin(selection.get("captureId")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(event: &str) -> bool {
        let report = format!(r#"{{"active":true,"events":[{event}]}}"#);
        is_report(&Js::parse(&report).unwrap())
    }

    const AREA: &str = r#""type":"selection","kind":"area","immediate":false,"rect":{"x":1,"y":2,"width":3,"height":4},"page":{"url":"u","title":"t","viewport":{"width":10,"height":10,"devicePixelRatio":1}}"#;

    #[test]
    fn only_what_the_overlay_can_say_is_passed_on() {
        assert!(report(r#"{"type":"exit","reason":"escape"}"#));
        assert!(!report(r#"{"type":"exit","reason":"failed"}"#));
        assert!(report(r#"{"type":"delete","id":"12"}"#));
        assert!(!report(r#"{"type":"delete","id":"012"}"#));
        assert!(!report(r#"{"type":"other"}"#));
        assert!(report(&format!("{{{AREA}}}")));
        assert!(report(&format!(r#"{{{AREA},"captureId":"3"}}"#)));
        assert!(!report(&format!(r#"{{{AREA},"captureId":"x"}}"#)));
        assert!(!report(&format!("{{{}}}", AREA.replace(r#""x":1"#, r#""x":8"#))));
        assert!(!report(&format!("{{{}}}", AREA.replace("area", "element"))));
        let comment = |text: &str| {
            format!(
                r#"{{"type":"comment","id":"1","number":1,"comment":"{text}","selection":{{{AREA}}}}}"#
            )
        };
        assert!(report(&comment("Fix this")));
        assert!(!report(&comment("  ")));
        assert!(!report(&vec![r#"{"type":"delete","id":"1"}"#; 34].join(",")));
        assert!(!is_report(&Js::parse(r#"{"events":[]}"#).unwrap()));
    }

    #[test]
    fn comments_are_for_web_pages() {
        let page = |url: &str, kind: &str| is_web_page(&js!({ "url": url, "mimeType": kind }));
        assert!(page("http://localhost:3000/", "text/html"));
        assert!(!page("http://localhost:3000/a.PDF?x", "text/html"));
        assert!(!page("http://localhost:3000/a", "Application/PDF; x=y"));
        assert!(!page("http://localhost:3000/", " "));
        assert!(!page("about:blank", "text/html"));
    }
}
