//! What an agent's command does on a page: finding elements, reading, trusted
//! mouse and keyboard input, screenshots. Every frame is asked on its own, and
//! geometry is carried up frame by frame, so a target that is hidden, clipped
//! or covered in any of them is refused.
//!
//! Before each call to Chromium the command checks that it was not stopped.
//! Only the release of a mouse button or key goes out regardless, so that
//! stopping never leaves one held.

use std::sync::{Arc, LazyLock, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use regex::Regex;
use tokio::sync::OwnedMutexGuard;
use tokio::time::{timeout, Instant};

use super::frames::{Frame, Frames, LOADING, READY, UNAVAILABLE};
use super::tab::{Cancel, Kept, Tab};
use super::{js, length, number, pins, scripts, slice, text};

const MOST_REFS: usize = 10_000;
const MOST_CHUNK: usize = 64_000;
const PAGE_OF_TEXT: usize = 8000;
const MOST_READS: usize = 256;
const MOST_ANCESTORS: usize = 8;
const TEXT_LIMIT: Duration = Duration::from_secs(60);
const PINS_WAIT: Duration = Duration::from_millis(250);
const WORK_LIMIT: &str = "aggregate-work-limit";
const IS_MAC: bool = cfg!(target_os = "macos");

/// Two animation frames let scrolling settle before measuring. Chromium pauses
/// them in occluded windows, so a short timer ends the wait instead of the
/// command's time limit.
const SETTLE_GEOMETRY: &str = "new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); setTimeout(() => resolve(true), 150); })";
const IS_READY: &str = "!!document.body && document.readyState !== \"loading\"";
/// Same caps as the page's own snapshot.
const ADDRESS: &str = "({title:document.title.slice(0,160),url:location.href.slice(0,2048)})";
/// Serializes and caps in the page, before DevTools can copy a large object.
const TOOL_RESULT: &str = "value => {
    if (typeof value === 'bigint') value = value.toString() + 'n';
    else if (typeof value === 'number' && !Number.isFinite(value)) value = String(value);
    const json = JSON.stringify(value) ?? 'null';
    return { valueJson: json.slice(0, 4000), valueTruncated: json.length > 4000 };
}";
/// The focused element, also inside shadow roots.
const FOCUSED: &str = "let active = document.activeElement;
    let depth = 0;
    while (active?.shadowRoot?.activeElement) {
        if (++depth > 256) throw new Error('Browser focus depth limit exceeded');
        active = active.shadowRoot.activeElement;
    }";

/// The next element number of any page, so that no two pages ever share one.
static NEXT_REF: std::sync::Mutex<u64> = std::sync::Mutex::new(1);

/// What a script gave: its value, if any, or what it threw.
pub enum Outcome {
    Value(Option<Js>),
    Threw(String),
}

impl Outcome {
    pub fn of(reply: &Js) -> Self {
        if let Some(thrown) = reply.get("exceptionDetails") {
            let exception = thrown.prop("exception");
            let what = text(&exception, "description").filter(|text| !text.is_empty());
            return Outcome::Threw(what.or(text(thrown, "text")).unwrap_or_default().to_owned());
        }
        Outcome::Value(reply.get("result").and_then(|result| result.get("value")).cloned())
    }
}

/// How much of a page one command may still read, all frames together.
struct Budget {
    nodes: f64,
    chars: f64,
    refs: usize,
}

impl Budget {
    fn new(refs: usize) -> Self {
        Self { nodes: 20_000.0, chars: 1_000_000.0, refs }
    }

    fn is_spent(&self) -> bool {
        self.nodes == 0.0 || self.chars == 0.0
    }
}

#[derive(Clone, Copy)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn of(value: &Js) -> Self {
        let side = |key| number(value, key);
        Self { x: side("x"), y: side("y"), width: side("width"), height: side("height") }
    }

    fn middle(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

/// What to look for at an element: `editable`, or an `option` of a list.
#[derive(Clone, Copy, Default)]
struct Wanted<'a> {
    editable: bool,
    option: Option<&'a str>,
}

impl Wanted<'_> {
    fn command(&self, element: &str) -> Js {
        js!({
            "action": "target", "ref": element, "editable": self.editable.then_some(true),
            "option": self.option,
            "resetTypeAhead": (IS_MAC && self.option.is_some()).then_some(true),
        })
    }
}

/// One command at work on a page.
pub struct Page {
    tab: Arc<Tab>,
    kept: OwnedMutexGuard<Kept>,
    pub cancel: Arc<Cancel>,
    budget: Option<Budget>,
    /// The frame that scripts run in, unless an element names another.
    frame: Option<String>,
    /// What the frames looked like when input was decided on.
    input_revision: Option<u64>,
    /// Where a target in another process gets the mouse: session and point.
    mouse: Option<(String, (f64, f64))>,
}

/// Runs a script on a page or frame, whoever asks.
pub async fn evaluate(
    tab: &Tab,
    expression: &str,
    context: Option<i64>,
    session: Option<&str>,
    wait: bool,
) -> Result<Outcome, String> {
    let params = js!({
        "expression": expression, "contextId": context.map(|id| id as f64),
        "returnByValue": true, "awaitPromise": wait,
    });
    Ok(Outcome::of(&tab.send("Runtime.evaluate", &params, session).await?))
}

fn first_line(error: &str, otherwise: &str) -> String {
    let line = error.split('\n').next().unwrap_or_default();
    if line.is_empty() {
        otherwise.to_owned()
    } else {
        line.to_owned()
    }
}

impl Page {
    pub fn new(tab: Arc<Tab>, kept: OwnedMutexGuard<Kept>, cancel: Arc<Cancel>) -> Self {
        Self { tab, kept, cancel, budget: None, frame: None, input_revision: None, mouse: None }
    }

    fn frames(&self) -> MutexGuard<'_, Frames> {
        self.tab.frames.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn call(&self, method: &str, params: Js, session: Option<&str>) -> Result<Js, String> {
        self.cancel.check()?;
        self.tab.send(method, &params, session).await
    }

    /// Input that must reach the page as it was when it was decided on.
    async fn input(&self, method: &str, params: Js, session: Option<&str>) -> Result<(), String> {
        if let Some(revision) = self.input_revision {
            self.frames().assert(revision)?;
        }
        self.call(method, params, session).await.map(drop)
    }

    // ---- Frames ----

    /// Finds the page's frames, or what became of them since the last command.
    pub async fn find_frames(&self) -> Result<(), String> {
        if !self.frames().start() {
            return self.refresh().await;
        }
        let found = match self.set_up(None).await {
            Ok(()) => self.refresh().await,
            Err(error) => Err(error),
        };
        let Err(error) = found else { return Ok(()) };
        // The next command starts over.
        let children = self.frames().stop();
        for child in children.iter().rev() {
            let detach = js!({ "sessionId": child.session });
            let parent = child.parent.as_deref();
            let _ = self.tab.send("Target.detachFromTarget", &detach, parent).await;
        }
        let off = js!({ "autoAttach": false, "waitForDebuggerOnStart": false, "flatten": true });
        let _ = self.tab.cdp("Target.setAutoAttach", off).await;
        let _ = self.tab.cdp("Runtime.disable", js!({})).await;
        Err(format!("unsupported-runtime: browser frame control unavailable: {error}"))
    }

    async fn frame_tree(&self, session: Option<&str>) -> Result<Js, String> {
        let tree = self.call("Page.getFrameTree", js!({}), session).await?.prop("frameTree");
        if !tree.prop("frame").prop("id").truthy() {
            return Err("Browser frame tree unavailable".into());
        }
        Ok(tree)
    }

    async fn set_up(&self, session: Option<&str>) -> Result<(), String> {
        self.call("Page.enable", js!({}), session).await?;
        let tree = self.frame_tree(session).await?;
        add_tree(&mut self.frames(), &tree, session, None, 0)?;
        self.call("Runtime.enable", js!({}), session).await?;
        // Attachment is scoped to related child frames, never browser-wide discovery.
        let iframes = vec![js!({ "type": "iframe", "exclude": false }), js!({ "exclude": true })];
        let attach = js!({
            "autoAttach": true, "waitForDebuggerOnStart": false, "flatten": true, "filter": iframes,
        });
        self.call("Target.setAutoAttach", attach, session).await.map(drop)
    }

    async fn refresh(&self) -> Result<(), String> {
        {
            let mut frames = self.frames();
            frames.check()?;
            frames.truncated = None;
        }
        for _ in 0..256 {
            let Some((session, raw)) = self.frames().next_child() else { break };
            if self.frames().entry(&raw).is_none() {
                self.find_parent(&session, &raw).await?;
            }
            self.frames().initialized(&session);
            self.set_up(Some(&session)).await?;
        }
        let list = {
            let mut frames = self.frames();
            frames.find_contexts();
            frames.list(0)
        };
        for frame in list.iter().filter(|frame| frame.context.is_some()) {
            let ready = self.evaluate(IS_READY, Some(&frame.id)).await? == Js::Bool(true);
            self.frames().set_status(&frame.id, if ready { READY } else { LOADING });
        }
        self.frames().check()
    }

    /// Related attachment is not enough: a frame must be in this page's tree.
    /// Frames of other processes need not appear in the page's own, so their
    /// parent is asked.
    async fn find_parent(&self, session: &str, raw: &str) -> Result<(), String> {
        let unknown = || "Browser iframe target ancestry unavailable".to_owned();
        let info = self.frame_tree(Some(session)).await?.prop("frame");
        if text(&info, "id") != Some(raw) {
            return Err(unknown());
        }
        let named = text(&info, "parentId");
        let mut parents = self.frames().entries().to_vec();
        parents.retain(|frame| named.is_none_or(|parent| parent == frame.raw));
        for parent in parents.iter().filter(|parent| parent.context.is_some()) {
            if self.owns(parent, raw).await? {
                let mut info = info.clone();
                info.set("parentId", Js::str(&*parent.raw));
                return self.frames().update(&info, Some(session));
            }
        }
        Err(unknown())
    }

    async fn owns(&self, parent: &Frame, raw: &str) -> Result<bool, String> {
        // A parent target may not own this frame; other failures remain visible.
        static NOT_ITS_OWN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new("(?i)frame.*(not found|not belong)|no frame|could not find.*(frame|node)|node.*not found|cannot find context").expect("a valid pattern")
        });
        let same = "function(){return this.ownerDocument === document}";
        match self.on_owner(raw, parent, same, &[]).await {
            Ok(Some(Outcome::Value(value))) => Ok(value == Some(Js::Bool(true))),
            Ok(_) => Ok(false),
            Err(error) if NOT_ITS_OWN.is_match(&error) => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// Calls a function on the element that shows the frame `raw`, in its
    /// parent's document. `None` when the parent does not own the frame.
    async fn on_owner(
        &self,
        raw: &str,
        parent: &Frame,
        function: &str,
        arguments: &[Js],
    ) -> Result<Option<Outcome>, String> {
        let session = parent.session.as_deref();
        let owner = self.call("DOM.getFrameOwner", js!({ "frameId": raw }), session).await?;
        let node = owner.prop("backendNodeId");
        if !node.truthy() {
            return Ok(None);
        }
        let context = parent.context.map(|id| id as f64);
        let node = js!({ "backendNodeId": node, "executionContextId": context });
        let object = self.call("DOM.resolveNode", node, session).await?.prop("object");
        let Some(object) = text(&object, "objectId").filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        let arguments: Vec<Js> = arguments.iter().map(|value| js!({ "value": value })).collect();
        let call = js!({
            "objectId": object, "functionDeclaration": function, "returnByValue": true,
            "arguments": arguments,
        });
        let reply = self.call("Runtime.callFunctionOn", call, session).await;
        let _ = self.tab.send("Runtime.releaseObject", &js!({ "objectId": object }), session).await;
        Ok(Some(Outcome::of(&reply?)))
    }

    /// The value of an expression in a frame, whose document must not change
    /// meanwhile.
    async fn evaluate(&self, expression: &str, frame: Option<&str>) -> Result<Js, String> {
        self.run(expression, frame, false).await
    }

    async fn run(&self, expression: &str, frame: Option<&str>, wait: bool) -> Result<Js, String> {
        let frame = self.frames().resolve(frame)?;
        self.cancel.check()?;
        let session = frame.session.as_deref();
        let done = evaluate(&self.tab, expression, frame.context, session, wait).await?;
        self.frames().assert_same(&frame)?;
        match done {
            Outcome::Threw(error) if error.is_empty() => Err("Frame evaluation failed".into()),
            Outcome::Threw(error) => Err(slice(&error, 0, 4000)),
            Outcome::Value(value) => {
                value.ok_or_else(|| "Browser frame returned no result".to_owned())
            }
        }
    }

    /// What a result says about the frames, and which one it is of.
    pub fn frame_fields(
        &self,
        offset: usize,
        frame: Option<&str>,
        element: Option<&str>,
    ) -> Result<Js, String> {
        let mut frames = self.frames();
        let selected = if frame.is_some() || element.is_some() {
            Some(frames.frame_for(element, frame)?)
        } else {
            frames.list(0).into_iter().next()
        };
        let listed = frames.metadata(offset);
        Ok(js!({
            "frames": listed, "frame": selected.as_ref().map(|frame| &frame.id),
            "document": selected.as_ref().map(|frame| &frame.document),
            "truncated": frames.truncated,
        }))
    }

    fn truncate(&self, why: &str) {
        self.frames().truncated = Some(why.to_owned());
    }

    // ---- Reading ----

    /// Runs the page's own part of a command, in the frame of its element or
    /// the one being worked on.
    async fn dom(&mut self, mut command: Js) -> Result<Js, String> {
        let frame = {
            let element = text(&command, "ref");
            self.frames().frame_for(element, self.frame.as_deref())?
        };
        let budget = self.budget.as_ref();
        let refs = budget.map_or(MOST_REFS, |budget| budget.refs) as f64;
        let scope = js!({
            "nodes": budget.map_or(20_000.0, |budget| budget.nodes),
            "chars": budget.map_or(1_000_000.0, |budget| budget.chars),
            "refs": refs, "generation": frame.document,
        });
        command.set("scope", scope);
        let command = super::json_text(&command);
        let expression = format!("({})({command},({}))", scripts::DOM, scripts::CLIP_RECT);
        let result = self.evaluate(&expression, Some(&frame.id)).await?;
        if let Some(budget) = &mut self.budget {
            let used = |key: &str| result.get(key).map_or(0.0, Js::to_number);
            budget.nodes = (budget.nodes - used("visited")).max(0.0);
            budget.chars = (budget.chars - used("consumed")).max(0.0);
        }
        Ok(result)
    }

    /// The page's title and address, and what can be used on it.
    pub async fn snapshot(
        &mut self,
        element: Option<&str>,
        all: Option<bool>,
    ) -> Result<Js, String> {
        self.refresh().await?;
        let taken = self.snapshot_frames(element, all).await;
        (self.frame, self.budget) = (None, None);
        taken
    }

    async fn snapshot_frames(
        &mut self,
        element: Option<&str>,
        all: Option<bool>,
    ) -> Result<Js, String> {
        let (revision, selected) = {
            let mut frames = self.frames();
            let revision = frames.revision;
            let selected = match element {
                Some(_) => vec![frames.frame_for(element, None)?],
                None => frames.list(0),
            };
            (revision, selected)
        };
        let known = |page: &Self| page.frames().refs.len();
        self.budget = Some(Budget::new(MOST_REFS.saturating_sub(known(self))));
        let mut elements = Vec::new();
        for frame in selected {
            if frame.context.is_none() || frame.status == LOADING {
                continue;
            }
            if !self.is_visible(&frame.id).await? {
                self.frames().set_status(&frame.id, UNAVAILABLE);
                continue;
            }
            self.frames().set_status(&frame.id, READY);
            let left = MOST_REFS.saturating_sub(known(self));
            let budget = self.budget.get_or_insert(Budget::new(left));
            if budget.is_spent() || left == 0 {
                self.truncate(WORK_LIMIT);
                break;
            }
            budget.refs = left;
            {
                // Kept for this frame before it is read, so that pages read at
                // the same time cannot share one.
                let mut next = NEXT_REF.lock().unwrap_or_else(PoisonError::into_inner);
                self.kept.next_ref = self.kept.next_ref.max(*next);
                *next = self.kept.next_ref + MOST_REFS as u64;
            }
            self.frame = Some(frame.id.clone());
            let snapshot = self.snapshot_frame(element, all).await?;
            let Js::Arr(found) = snapshot.prop("elements") else { continue };
            for mut found in found {
                let name = found.prop("ref").js_string();
                self.frames().refs.insert(name, frame.id.clone());
                found.set("frame", Js::str(&*frame.id));
                elements.push(found);
            }
            if let Some(why) = text(&snapshot, "truncated").filter(|why| !why.is_empty()) {
                self.truncate(why);
            }
        }
        self.frames().assert(revision)?;
        let mut page = self.evaluate(ADDRESS, None).await?;
        page.set("elements", Js::Arr(elements));
        Ok(page)
    }

    /// One frame's snapshot, put together when the page hands it out in parts.
    async fn snapshot_frame(
        &mut self,
        element: Option<&str>,
        all: Option<bool>,
    ) -> Result<Js, String> {
        let invalid = || "Browser returned an invalid snapshot chunk".to_owned();
        let next = self.kept.next_ref as f64;
        let command = js!({ "ref": element, "all": all, "action": "snapshot", "nextRef": next });
        let mut part = self.dom(command).await?;
        self.kept.next_ref = number(&part, "nextRef") as u64;
        if part.get("elements").is_some() {
            return Ok(part);
        }
        let (token, total) = (part.prop("token"), number(&part, "total") as usize);
        let (mut json, mut size) = (String::new(), 0);
        loop {
            let chunk = text(&part, "chunk").unwrap_or_default();
            let mut chunk_size = length(chunk);
            let fits = (1..=MOST_CHUNK).contains(&chunk_size) && size + chunk_size <= total;
            let expected = part.prop("token") == token
                && number(&part, "offset") as usize == size
                && number(&part, "total") as usize == total;
            if !fits || !expected {
                return Err(invalid());
            }
            // A part may end inside a character; the next one then starts with it.
            let whole = chunk
                .strip_suffix('\u{fffd}')
                .filter(|rest| size + chunk_size < total && !rest.is_empty());
            chunk_size -= usize::from(whole.is_some());
            json.push_str(whole.unwrap_or(chunk));
            size += chunk_size;
            if size >= total {
                break;
            }
            let more = js!({ "action": "snapshot-chunk", "token": token, "offset": size as f64 });
            part = self.dom(more).await?;
        }
        let snapshot = Js::parse(&json).unwrap_or_default();
        let has = |value: &Js, keys: &[&str]| keys.iter().all(|key| text(value, key).is_some());
        let element = |element: &Js| {
            has(element, &["ref", "role", "name"])
                && matches!(element.get("depth"), Some(Js::Num(_)))
        };
        let valid = has(&snapshot, &["title", "url"])
            && number(&snapshot, "nextRef") as u64 == self.kept.next_ref
            && matches!(snapshot.get("elements"), Some(Js::Arr(list)) if list.iter().all(element));
        if valid {
            Ok(snapshot)
        } else {
            Err("Browser returned an invalid paged snapshot".into())
        }
    }

    /// The text from `offset` on, of one element or frame, else of all frames.
    pub async fn read(
        &mut self,
        element: Option<&str>,
        offset: usize,
        frame: Option<&str>,
    ) -> Result<Js, String> {
        self.refresh().await?;
        let read = self.read_frames(element, offset, frame).await;
        (self.frame, self.budget) = (None, None);
        read
    }

    async fn read_frames(
        &mut self,
        element: Option<&str>,
        offset: usize,
        frame: Option<&str>,
    ) -> Result<Js, String> {
        let one = element.is_some() || frame.is_some();
        let (revision, selected) = {
            let mut frames = self.frames();
            let revision = frames.revision;
            let selected =
                if one { vec![frames.frame_for(element, frame)?] } else { frames.list(0) };
            (revision, selected)
        };
        let key = element.or(frame).unwrap_or("main").to_owned();
        let documents: Vec<String> =
            selected.iter().map(|frame| format!("{} {}", frame.id, frame.document)).collect();
        let documents = documents.join("\n");
        let before = self.kept.read_documents.iter().position(|(read, _)| *read == key);
        if offset > 0 && before.is_some_and(|at| self.kept.read_documents[at].1 != documents) {
            return Err("stale browser read continuation, restart at offset 0".into());
        }
        let mut text = Reading { offset, total: 0, text: String::new(), size: 0 };
        self.budget = Some(Budget::new(MOST_REFS));
        for frame in &selected {
            let Frame { id, origin, status, .. } = frame;
            if !one && frame.context.is_some() && !self.is_visible(id).await? {
                self.frames().set_status(id, UNAVAILABLE);
                text.add(&format!(
                    "[frame {id} | origin {origin} | unavailable: hidden frame]\n[/frame {id}]\n"
                ));
                continue;
            }
            text.add(&format!("[frame {id} | origin {origin} | {status}]\n"));
            if frame.context.is_none() {
                text.add("[unavailable: no execution context]");
            } else if *status == LOADING {
                text.add("[loading: document not ready]");
            } else {
                self.frame = Some(id.clone());
                let from = offset.saturating_sub(text.total);
                let command = js!({
                    "action": "read", "ref": element, "paged": true, "offset": from as f64,
                });
                let page = self.dom(command).await?;
                text.take(super::text(&page, "text").unwrap_or_default());
                text.total += number(&page, "textTotal") as usize;
                if let Some(why) = super::text(&page, "truncated").filter(|why| !why.is_empty()) {
                    self.truncate(why);
                }
            }
            text.add(&format!("\n[/frame {id}]\n"));
            if self.budget.as_ref().is_some_and(Budget::is_spent) {
                self.truncate(WORK_LIMIT);
                break;
            }
        }
        self.frames().assert(revision)?;
        let reads = &mut self.kept.read_documents;
        match before {
            Some(at) => reads[at].1 = documents,
            None => {
                if reads.len() >= MOST_READS {
                    reads.remove(0);
                }
                reads.push((key, documents));
            }
        }
        Ok(js!({ "text": text.text, "textTotal": text.total as f64 }))
    }

    /// Runs an agent's own script and gives its result as JSON text.
    pub async fn run_script(&self, script: &str, frame: Option<&str>) -> Result<Js, String> {
        let frame = self.frames().frame_for(None, frame)?;
        let source = super::json_text(&Js::str(script));
        let expression = format!("Promise.resolve((0, eval)({source})).then({TOOL_RESULT})");
        let result = self.run(&expression, Some(&frame.id), true).await?;
        let valid = text(&result, "valueJson").is_some_and(|json| length(json) <= 4000)
            && matches!(result.get("valueTruncated"), Some(Js::Bool(_)));
        if valid {
            Ok(result)
        } else {
            Err("Browser frame returned no valid evaluation result".into())
        }
    }

    /// Where the page is scrolled to: `pageX`, `pageY`, `clientWidth`, `clientHeight`.
    async fn viewport(&self) -> Result<Js, String> {
        let metrics = self.call("Page.getLayoutMetrics", js!({}), None).await?;
        let css = metrics.get("cssVisualViewport").or(metrics.get("visualViewport"));
        css.cloned().ok_or_else(|| "Browser viewport unavailable".to_owned())
    }

    /// The page as it shows, or one element of it: `{ data, mimeType }`.
    pub async fn screenshot(&mut self, element: Option<&str>, png: bool) -> Result<Js, String> {
        let shown = self.viewport().await?;
        let (width, height) = (number(&shown, "clientWidth"), number(&shown, "clientHeight"));
        if width <= 0.0 || height <= 0.0 {
            return Err("Browser viewport unavailable".into());
        }
        let clip = match element {
            Some(element) => {
                let target = Rect::of(&self.target(element, Wanted::default()).await?);
                // Finding it scrolled it into view.
                let shown = self.viewport().await?;
                let (x, y) = (number(&shown, "pageX"), number(&shown, "pageY"));
                Rect { x: target.x + x, y: target.y + y, ..target }
            }
            None => Rect { x: number(&shown, "pageX"), y: number(&shown, "pageY"), width, height },
        };
        let ratio = self.run_script("window.devicePixelRatio", None).await?;
        let ratio = text(&ratio, "valueJson").and_then(|ratio| ratio.parse::<f64>().ok());
        let ratio = ratio.filter(|ratio| ratio.is_finite() && *ratio > 0.0);
        let ratio = ratio.ok_or("Browser pixel ratio unavailable")?;
        self.cancel.check()?;
        // Comment pins are the user's, not the page's.
        let hide = evaluate(&self.tab, pins::HIDE, None, None, false);
        let hidden =
            matches!(timeout(PINS_WAIT, hide).await, Ok(Ok(Outcome::Value(Some(Js::Bool(true))))));
        let scale = (1280.0 / (clip.width * ratio)).min(1.0);
        let area = js!({
            "x": clip.x, "y": clip.y, "width": clip.width, "height": clip.height, "scale": scale,
        });
        let picture = js!({
            "format": if png { "png" } else { "jpeg" }, "quality": (!png).then_some(75.0),
            "captureBeyondViewport": true, "clip": area,
        });
        let data = self.tab.picture(picture).await;
        if hidden {
            let show = js!({ "expression": pins::SHOW, "returnByValue": true });
            drop(self.tab.cdp("Runtime.evaluate", show));
        }
        Ok(js!({ "data": data?, "mimeType": if png { "image/png" } else { "image/jpeg" } }))
    }

    // ---- Input ----

    fn decide(&mut self) {
        let revision = self.frames().revision;
        self.input_revision = Some(revision);
    }

    async fn mouse(&self, target: &Js) -> Result<(), String> {
        let (session, (x, y)) = match &self.mouse {
            Some((session, point)) => (Some(session.as_str()), *point),
            None => (None, Rect::of(target).middle()),
        };
        let event = |kind: &str, press: bool| {
            js!({
                "type": kind, "x": x, "y": y, "button": press.then_some("left"),
                "clickCount": press.then_some(1.0),
            })
        };
        let method = "Input.dispatchMouseEvent";
        self.input(method, event("mouseMoved", false), session).await?;
        self.input(method, event("mousePressed", true), session).await?;
        self.tab.send(method, &event("mouseReleased", true), session).await.map(drop)
    }

    pub async fn click(&mut self, element: &str) -> Result<(), String> {
        self.decide();
        let target = self.target(element, Wanted::default()).await?;
        self.mouse(&target).await
    }

    /// Replaces what a field holds, using trusted selection and text insertion.
    pub async fn fill(&mut self, element: &str, value: &str, submit: bool) -> Result<(), String> {
        self.decide();
        let wanted = Wanted { editable: true, ..Wanted::default() };
        let target = self.target(element, wanted).await?;
        self.mouse(&target).await?;
        self.check_focused(element).await?;
        self.press_key(if IS_MAC { "Meta+a" } else { "Control+a" }).await?;
        self.check_focused(element).await?;
        self.input("Input.insertText", js!({ "text": value }), None).await?;
        if submit {
            self.press_key("Enter").await?;
        }
        Ok(())
    }

    pub async fn select_option(&mut self, element: &str, value: &str) -> Result<(), String> {
        self.decide();
        let wanted = Wanted { option: Some(value), ..Wanted::default() };
        let target = self.target(element, wanted).await?;
        self.mouse(&target).await?;
        self.check_focused(element).await?;
        // macOS arrow keys open a system menu that DevTools cannot drive.
        // Trusted typing ahead stays in the page.
        let search = target.prop("optionSearch");
        if IS_MAC && search.truthy() {
            return self.type_ahead(&wanted.command(element), search).await;
        }
        // Keyboard selection preserves Chromium's trusted input and change events.
        self.press_key("Home").await?;
        for _ in 0..target.get("optionSteps").map_or(0, |steps| steps.to_number() as u64) {
            self.press_key("ArrowDown").await?;
        }
        Ok(())
    }

    async fn type_ahead(&mut self, command: &Js, mut search: Js) -> Result<(), String> {
        if search.prop("selected").truthy() {
            return Ok(());
        }
        let label = search.prop("text").js_string();
        let first = label.chars().next().ok_or("Option has no searchable label")?.to_string();
        for _ in 0..number(&search, "count") as u64 {
            if search.prop("selected").truthy() {
                return Ok(());
            }
            let typed = js!({ "type": "char", "text": first });
            self.input("Input.dispatchKeyEvent", typed, None).await?;
            search = self.dom(command.clone()).await?.prop("optionSearch");
        }
        if search.prop("selected").truthy() {
            return Ok(());
        }
        Err("Option did not respond to trusted keyboard input".into())
    }

    pub async fn press(&mut self, shortcut: &str, frame: Option<&str>) -> Result<(), String> {
        self.decide();
        let target = self.frames().frame_for(None, frame)?;
        // The page focuses itself as a key arrives. A named frame only gets
        // keys while it holds focus, or they would land in another frame.
        if let Some(name) = frame.filter(|name| !name.is_empty()) {
            let child = match target.parent {
                Some(_) => "document.hasFocus() && !!active && ",
                None => "",
            };
            let focused = format!(
                "(() => {{ {FOCUSED} return {child}!active?.matches('iframe,frame'); }})()"
            );
            if !self.evaluate(&focused, Some(&target.id)).await?.truthy() {
                return Err("Browser frame focus unavailable".into());
            }
            if !self.is_visible(name).await? {
                return Err("Browser frame focus unavailable: frame is not visible".into());
            }
        }
        self.press_key(shortcut).await
    }

    async fn press_key(&self, shortcut: &str) -> Result<(), String> {
        let (down, up) = key_events(shortcut)?;
        self.input("Input.dispatchKeyEvent", down, None).await?;
        self.tab.cdp("Input.dispatchKeyEvent", up).await.map(drop)
    }

    pub async fn scroll(
        &mut self,
        direction: &str,
        element: Option<&str>,
        frame: Option<&str>,
    ) -> Result<(), String> {
        self.decide();
        if frame.is_some() {
            self.frames().frame_for(element, frame)?;
        }
        let target = match (element, frame) {
            (Some(element), _) => Rect::of(&self.target(element, Wanted::default()).await?),
            (None, Some(frame)) => {
                let shown = self.frame_viewport(frame).await;
                self.frame = None;
                Rect::of(&shown?)
            }
            (None, None) => Rect { x: 0.0, y: 0.0, width: 2.0, height: 2.0 },
        };
        let (right, down) = match direction {
            "up" => (0.0, -600.0),
            "left" => (-600.0, 0.0),
            "right" => (600.0, 0.0),
            _ => (0.0, 600.0),
        };
        let (x, y) = target.middle();
        let wheel = js!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": right, "deltaY": down });
        self.input("Input.dispatchMouseEvent", wheel, None).await
    }

    pub async fn wait_time(&self, ms: f64) -> Result<(), String> {
        if !(0.0..=60_000.0).contains(&ms) {
            return Err("wait ms must be between 0 and 60000".into());
        }
        self.cancel.sleep(Duration::from_millis(ms as u64)).await
    }

    /// Until the text shows on the page, or in one frame of it.
    pub async fn wait_text(&mut self, wanted: &str, frame: Option<&str>) -> Result<(), String> {
        if coc_native_core::forge_utils::js_trim(wanted).is_empty() {
            return Err("wait text must not be empty".into());
        }
        self.budget = Some(Budget::new(MOST_REFS));
        let found = self.find_text(wanted, frame).await;
        (self.frame, self.budget) = (None, None);
        found
    }

    async fn find_text(&mut self, wanted: &str, frame: Option<&str>) -> Result<(), String> {
        let deadline = Instant::now() + TEXT_LIMIT;
        while Instant::now() < deadline {
            self.cancel.check()?;
            self.refresh().await?;
            let frames = match frame {
                Some(_) => vec![self.frames().resolve(frame)?],
                None => self.frames().list(0),
            };
            for frame in frames {
                if frame.context.is_none() || frame.status == LOADING {
                    continue;
                }
                if self.budget.as_ref().is_some_and(Budget::is_spent) {
                    return Err(format!("Browser wait {WORK_LIMIT} exceeded"));
                }
                if !self.is_visible(&frame.id).await? {
                    continue;
                }
                self.frame = Some(frame.id);
                let found = self.dom(js!({ "action": "text", "text": wanted })).await?;
                if found.prop("found").truthy() {
                    return Ok(());
                }
                if let Some(why) = text(&found, "truncated").filter(|why| !why.is_empty()) {
                    return Err(format!("Browser wait {why}"));
                }
            }
            self.cancel.sleep(Duration::from_millis(100)).await?;
        }
        Err("Text not found after 60s".into())
    }

    // ---- Geometry ----

    async fn check_focused(&self, element: &str) -> Result<(), String> {
        let frame = self.frames().frame_for(Some(element), None)?;
        let name = super::json_text(&Js::str(element));
        let focused = format!("(() => {{ {FOCUSED} return document.hasFocus() && active === window.__cocBrowserControl?.refs.get({name}); }})()");
        if self.evaluate(&focused, Some(&frame.id)).await?.truthy() {
            return Ok(());
        }
        Err("Browser target focus unavailable".into())
    }

    /// Scrolls an element into view and says where on the page it is.
    async fn target(&mut self, element: &str, wanted: Wanted<'_>) -> Result<Js, String> {
        self.mouse = None;
        let (frame, revision) = {
            let mut frames = self.frames();
            (frames.frame_for(Some(element), None)?.id, frames.revision)
        };
        self.show_frame(&frame).await?;
        self.dom(wanted.command(element)).await?;
        self.settle_geometry(&frame).await?;
        let target = self.dom(wanted.command(element)).await?;
        let target = self.translate(target, &frame, Some(element)).await?;
        self.frames().assert(revision)?;
        Ok(target)
    }

    /// Where on the page a frame shows.
    async fn frame_viewport(&mut self, frame: &str) -> Result<Js, String> {
        let id = self.frames().frame_for(None, Some(frame))?.id;
        self.frame = Some(id.clone());
        self.show_frame(&id).await?;
        self.settle_geometry(&id).await?;
        let viewport = self.dom(js!({ "action": "viewport" })).await?;
        self.translate(viewport, &id, None).await
    }

    /// Scrolls a frame into view, from the page down.
    async fn show_frame(&self, frame: &str) -> Result<(), String> {
        for ancestor in self.ancestors(frame)?.iter().rev() {
            self.owner(ancestor, true, None).await?;
        }
        Ok(())
    }

    async fn settle_geometry(&self, frame: &str) -> Result<(), String> {
        for ancestor in self.ancestors(frame)?.iter().map(String::as_str).chain([frame]) {
            self.run(SETTLE_GEOMETRY, Some(ancestor), true).await?;
        }
        Ok(())
    }

    /// A frame and the ones around it, without the page itself.
    fn ancestors(&self, frame: &str) -> Result<Vec<String>, String> {
        let mut found = Vec::new();
        let mut frames = self.frames();
        let mut frame = frames.resolve(Some(frame))?;
        while let Some(parent) = &frame.parent {
            if found.len() >= MOST_ANCESTORS {
                return Err("Browser frame depth limit exceeded".into());
            }
            let parent = frames.resolve(Some(parent))?;
            found.push(std::mem::replace(&mut frame, parent).id);
        }
        Ok(found)
    }

    /// Where a frame shows in its parent, and what part of it is not cut off.
    async fn owner(
        &self,
        child: &str,
        scroll: bool,
        point: Option<(f64, f64)>,
    ) -> Result<Js, String> {
        let (child, parent) = {
            let mut frames = self.frames();
            let child = frames.resolve(Some(child))?;
            let parent = frames.resolve(child.parent.as_deref())?;
            (child, parent)
        };
        let function = format!(
            "function(scroll,point){{return ({}).call(this,scroll,point,({}))}}",
            scripts::FRAME_OWNER,
            scripts::CLIP_RECT
        );
        let point = point.map(|(x, y)| js!({ "x": x, "y": y }));
        let arguments = [Js::Bool(scroll), point.unwrap_or_default()];
        match self.on_owner(&child.raw, &parent, &function, &arguments).await? {
            None => Err("Browser frame owner unavailable".into()),
            Some(Outcome::Threw(error)) => {
                Err(first_line(&error, "Browser frame geometry unavailable"))
            }
            Some(Outcome::Value(Some(place))) if place.truthy() => Ok(place),
            Some(_) => Err("Browser frame geometry unavailable".into()),
        }
    }

    async fn is_visible(&self, frame: &str) -> Result<bool, String> {
        let hidden = |error: &str| {
            ["is hidden", "has no visible bounds", "execution context unavailable"]
                .iter()
                .any(|why| error.contains(&format!("Browser frame {why}")))
        };
        let ancestors = match self.ancestors(frame) {
            Ok(ancestors) => ancestors,
            Err(error) if hidden(&error) => return Ok(false),
            Err(error) => return Err(error),
        };
        for ancestor in ancestors {
            match self.owner(&ancestor, false, None).await {
                Err(error) if hidden(&error) => return Ok(false),
                shown => drop(shown?),
            }
        }
        Ok(true)
    }

    /// Carries a place in a frame up to the page, and checks that nothing
    /// covers it.
    async fn translate(
        &mut self,
        mut target: Js,
        frame: &str,
        element: Option<&str>,
    ) -> Result<Js, String> {
        struct Step {
            child: String,
            at: (f64, f64),
            scale: (f64, f64),
        }
        let mut place = Rect::of(&target);
        let mut steps = Vec::new();
        for child in self.ancestors(frame)? {
            let size = self.evaluate("({width:innerWidth,height:innerHeight})", Some(&child));
            let size = size.await?;
            let owner = self.owner(&child, false, None).await?;
            let side = |key: &str| number(&owner, key);
            let (width, height) = (number(&size, "width"), number(&size, "height"));
            if width == 0.0 || height == 0.0 {
                return Err("Browser frame viewport unavailable".into());
            }
            let scale = (side("width") / width, side("height") / height);
            let (x, y) = (side("x") + place.x * scale.0, side("y") + place.y * scale.1);
            let (left, top) = (x.max(side("left")), y.max(side("top")));
            let right = (x + place.width * scale.0).min(side("right"));
            let bottom = (y + place.height * scale.1).min(side("bottom"));
            if right <= left || bottom <= top {
                return Err("Browser frame target is clipped".into());
            }
            place = Rect { x: left, y: top, width: right - left, height: bottom - top };
            steps.push(Step { child, at: (side("x"), side("y")), scale });
        }
        let mut point = place.middle();
        let session = self.frames().resolve(Some(frame))?.session;
        let mut in_session = None;
        for Step { child, at, scale } in steps.into_iter().rev() {
            self.owner(&child, false, Some(point)).await?;
            point = ((point.0 - at.0) / scale.0, (point.1 - at.1) / scale.1);
            if session.is_some() && in_session.is_none() {
                let own = self.frames().resolve(Some(&child))?.session == session;
                in_session = own.then_some(point);
            }
        }
        if let Some(element) = element {
            let hit = js!({ "action": "hit", "ref": element, "x": point.0, "y": point.1 });
            if !self.dom(hit).await?.truthy() {
                return Err("Browser target is occluded".into());
            }
            self.mouse = session.zip(in_session);
        }
        for (key, side) in
            [("x", place.x), ("y", place.y), ("width", place.width), ("height", place.height)]
        {
            target.set(key, Js::Num(side));
        }
        Ok(target)
    }
}

fn add_tree(
    frames: &mut Frames,
    node: &Js,
    session: Option<&str>,
    parent: Option<&str>,
    depth: usize,
) -> Result<(), String> {
    if depth > 8 || frames.is_full() {
        frames.truncated = Some("frame-registry-limit".to_owned());
        return Ok(());
    }
    let mut frame = node.prop("frame");
    let id = frame.prop("id").js_string();
    if text(&frame, "parentId").is_none() {
        frame.set("parentId", Js::opt_str(parent));
    }
    let known = frames.entry(&id).and_then(|frame| frame.session.clone());
    frames.update(&frame, session.or(known.as_deref()))?;
    if let Js::Arr(children) = node.prop("childFrames") {
        for child in children.iter().filter(|child| child.prop("frame").prop("id").truthy()) {
            add_tree(frames, child, session, Some(&id), depth + 1)?;
        }
    }
    Ok(())
}

/// The text of a page from an offset on, counted in UTF-16 units.
struct Reading {
    offset: usize,
    total: usize,
    text: String,
    size: usize,
}

impl Reading {
    fn add(&mut self, more: &str) {
        self.take(&slice(more, self.offset.saturating_sub(self.total), usize::MAX));
        self.total += length(more);
    }

    /// Adds what still fits.
    fn take(&mut self, more: &str) {
        let more = slice(more, 0, PAGE_OF_TEXT - self.size);
        self.size += length(&more);
        self.text.push_str(&more);
    }
}

/// The key, its code and number, and the text it types.
type Key = (String, String, u32, Option<String>);

fn named_key(name: &str) -> Option<Key> {
    let known = |key: &str, code: &str, number: u32, types: Option<&str>| {
        Some((key.to_owned(), code.to_owned(), number, types.map(str::to_owned)))
    };
    let plain = |number| known(name, name, number, None);
    let sign = |code, number| known(name, code, number, Some(name));
    match name {
        "Enter" => known(name, name, 13, Some("\r")),
        "Tab" => known(name, name, 9, Some("\t")),
        "Escape" => plain(27),
        "Backspace" => plain(8),
        "Delete" => plain(46),
        "ArrowLeft" => plain(37),
        "ArrowUp" => plain(38),
        "ArrowRight" => plain(39),
        "ArrowDown" => plain(40),
        "Home" => plain(36),
        "End" => plain(35),
        "PageUp" => plain(33),
        "PageDown" => plain(34),
        "Space" => known(" ", name, 32, Some(" ")),
        "+" | "=" => sign("Equal", 187),
        "-" => sign("Minus", 189),
        "," => sign("Comma", 188),
        "." => sign("Period", 190),
        "/" => sign("Slash", 191),
        ";" => sign("Semicolon", 186),
        "'" => sign("Quote", 222),
        "[" => sign("BracketLeft", 219),
        "]" => sign("BracketRight", 221),
        "\\" => sign("Backslash", 220),
        "`" => sign("Backquote", 192),
        _ => match name.as_bytes() {
            [digit @ b'0'..=b'9'] => sign(&format!("Digit{name}"), u32::from(*digit)),
            [letter] if letter.is_ascii_alphabetic() => {
                let upper = letter.to_ascii_uppercase();
                sign(&format!("Key{}", char::from(upper)), u32::from(upper))
            }
            [b'F', digits @ ..] if digits.first() != Some(&b'0') => {
                let number: u32 = name[1..].parse().ok().filter(|n| (1..=12).contains(n))?;
                digits.iter().all(u8::is_ascii_digit).then(|| plain(111 + number))?
            }
            _ => None,
        },
    }
}

/// What a key types with Shift.
fn shifted(key: &str) -> String {
    const PLAIN: &str = "1234567890-=,./;'[]\\`";
    const SHIFTED: &str = "!@#$%^&*()_+<>?:\"{}|~";
    match PLAIN.chars().zip(SHIFTED.chars()).find(|(plain, _)| key == plain.to_string()) {
        Some((_, shifted)) => shifted.to_string(),
        None if key.len() == 1 => key.to_ascii_uppercase(),
        None => key.to_owned(),
    }
}

/// The press and the release of a shortcut such as `Control+Shift+a`.
fn key_events(shortcut: &str) -> Result<(Js, Js), String> {
    let mut parts: Vec<&str> = shortcut.split('+').collect();
    let mut name = parts.pop().unwrap_or_default();
    if name.is_empty() && parts.last() == Some(&"") {
        parts.pop();
        name = "+";
    }
    let mut modifiers = 0;
    for modifier in parts {
        modifiers |= match modifier {
            "Alt" => 1,
            "Control" | "Ctrl" => 2,
            "Meta" | "Cmd" | "Command" => 4,
            "Shift" => 8,
            _ => return Err(format!("Unknown key modifier: {modifier}")),
        };
    }
    let (base, code, number, types) =
        named_key(name).ok_or_else(|| format!("Unsupported key: {name}"))?;
    let key = if modifiers & 8 != 0 { shifted(&base) } else { base.clone() };
    let typed = types.as_ref().map(|types| if *types == base { &key } else { types });
    let typed = typed.filter(|_| modifiers & 7 == 0);
    let select_all = IS_MAC && base.eq_ignore_ascii_case("a") && modifiers == 4;
    let event = |kind: &str| {
        js!({
            "type": kind, "key": key, "code": code, "windowsVirtualKeyCode": f64::from(number),
            "modifiers": f64::from(modifiers),
        })
    };
    let mut down = event("keyDown");
    if let Some(typed) = typed {
        down.set("text", Js::str(typed.as_str()));
        down.set("unmodifiedText", Js::opt_str(types.as_deref()));
    }
    if select_all {
        down.set("commands", Js::Arr(vec![Js::str("selectAll")]));
    }
    Ok((down, event("keyUp")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn down(shortcut: &str) -> String {
        super::super::json_text(&key_events(shortcut).unwrap().0)
    }

    #[test]
    fn keys_are_what_a_keyboard_sends() {
        assert_eq!(
            down("Enter"),
            r#"{"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13,"modifiers":0,"text":"\r","unmodifiedText":"\r"}"#
        );
        assert_eq!(
            down("Shift+a"),
            r#"{"type":"keyDown","key":"A","code":"KeyA","windowsVirtualKeyCode":65,"modifiers":8,"text":"A","unmodifiedText":"a"}"#
        );
        assert_eq!(
            down("Shift+1"),
            r#"{"type":"keyDown","key":"!","code":"Digit1","windowsVirtualKeyCode":49,"modifiers":8,"text":"!","unmodifiedText":"1"}"#
        );
        assert_eq!(
            down("Control++"),
            r#"{"type":"keyDown","key":"+","code":"Equal","windowsVirtualKeyCode":187,"modifiers":2}"#
        );
        assert_eq!(
            down("Alt+F12"),
            r#"{"type":"keyDown","key":"F12","code":"F12","windowsVirtualKeyCode":123,"modifiers":1}"#
        );
        assert_eq!(
            down("Space"),
            r#"{"type":"keyDown","key":" ","code":"Space","windowsVirtualKeyCode":32,"modifiers":0,"text":" ","unmodifiedText":" "}"#
        );
        for wrong in ["F13", "F0", "F01", "é", "", "Foo"] {
            assert_eq!(key_events(wrong).unwrap_err(), format!("Unsupported key: {wrong}"));
        }
        assert_eq!(key_events("Hyper+a").unwrap_err(), "Unknown key modifier: Hyper");
    }

    #[test]
    fn a_read_starts_at_its_offset_and_ends_after_8000() {
        let mut text = Reading { offset: 3, total: 0, text: String::new(), size: 0 };
        text.add("ab");
        text.add("cd😀");
        text.add(&"x".repeat(PAGE_OF_TEXT));
        text.add("late");
        assert_eq!(text.total, PAGE_OF_TEXT + 10);
        assert!(text.text.starts_with("d😀x"));
        assert_eq!(length(&text.text), PAGE_OF_TEXT);
    }
}
