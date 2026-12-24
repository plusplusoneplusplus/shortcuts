//! The frames of one page, as DevTools reports them: which exist, which
//! document each shows and where its scripts run. A frame's own id and its
//! document change with every new document, so whatever an agent read about an
//! old one is refused. Chromium's identifiers never leave this process.

use std::collections::{HashMap, HashSet};

use coc_native_core::ralph::json::Js;
use uuid::Uuid;

use super::{js, slice, text};

const MOST: usize = 256;
const MOST_LISTED: usize = 32;
const DEEPEST: usize = 8;
const STALE: &str = "stale browser frame context, re-snapshot";

pub const READY: &str = "ready";
pub const LOADING: &str = "loading";
pub const UNAVAILABLE: &str = "unavailable";

#[derive(Clone)]
pub struct Frame {
    /// What agents call it.
    pub id: String,
    pub raw: String,
    pub parent: Option<String>,
    pub depth: usize,
    pub name: String,
    pub origin: String,
    pub document: String,
    pub status: &'static str,
    /// The DevTools session of a frame in another process.
    pub session: Option<String>,
    pub context: Option<i64>,
    loader: Option<String>,
    parent_raw: Option<String>,
}

pub struct Child {
    pub session: String,
    pub frame: String,
    pub parent: Option<String>,
    initialized: bool,
}

struct Context {
    session: Option<String>,
    id: i64,
    frame: String,
}

pub struct Frames {
    /// In the order they were found.
    entries: Vec<Frame>,
    children: Vec<Child>,
    contexts: Vec<Context>,
    /// Which frame each element an agent was told about is in.
    pub refs: HashMap<String, String>,
    started: bool,
    failure: Option<String>,
    epoch: String,
    sequence: u64,
    pub revision: u64,
    pub truncated: Option<String>,
}

impl Default for Frames {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            children: Vec::new(),
            contexts: Vec::new(),
            refs: HashMap::new(),
            started: false,
            failure: None,
            epoch: Uuid::new_v4().to_string(),
            sequence: 0,
            revision: 0,
            truncated: None,
        }
    }
}

fn new_id() -> String {
    format!("f{}", Uuid::new_v4())
}

impl Frames {
    /// Starts following events; false when it already does.
    pub fn start(&mut self) -> bool {
        !std::mem::replace(&mut self.started, true)
    }

    /// Forgets everything; what is left to detach comes back.
    pub fn stop(&mut self) -> Vec<Child> {
        self.started = false;
        self.failure = None;
        self.entries.clear();
        self.contexts.clear();
        self.changed();
        std::mem::take(&mut self.children)
    }

    pub fn close(&mut self) {
        self.stop();
        self.failure = Some("Browser frame view closed".to_owned());
    }

    pub fn check(&self) -> Result<(), String> {
        self.failure.clone().map_or(Ok(()), Err)
    }

    /// That nothing moved since `revision`.
    pub fn assert(&self, revision: u64) -> Result<(), String> {
        self.check()?;
        if self.revision == revision {
            Ok(())
        } else {
            Err(STALE.to_owned())
        }
    }

    fn changed(&mut self) {
        self.revision += 1;
        self.refs.clear();
    }

    fn new_document(&mut self) -> String {
        self.sequence += 1;
        format!("{}:{}", self.epoch, self.sequence)
    }

    fn position(&self, raw: &str) -> Option<usize> {
        self.entries.iter().position(|frame| frame.raw == raw)
    }

    pub fn entry(&self, raw: &str) -> Option<&Frame> {
        self.position(raw).map(|at| &self.entries[at])
    }

    pub fn entries(&self) -> &[Frame] {
        &self.entries
    }

    /// Whether another frame may be added.
    pub fn is_full(&self) -> bool {
        self.entries.len() >= MOST
    }

    /// Takes up what DevTools says about a frame (`Page.Frame`).
    pub fn update(&mut self, info: &Js, session: Option<&str>) -> Result<(), String> {
        let raw = info.prop("id").js_string();
        let at = match self.position(&raw) {
            Some(at) => at,
            None if self.is_full() => return Err("Browser frame registry limit exceeded".into()),
            None => {
                let document = self.new_document();
                self.entries.push(Frame {
                    id: new_id(),
                    raw: raw.clone(),
                    parent: None,
                    depth: 0,
                    name: String::new(),
                    origin: "opaque".to_owned(),
                    document,
                    status: LOADING,
                    session: None,
                    context: None,
                    loader: None,
                    parent_raw: None,
                });
                self.entries.len() - 1
            }
        };
        let field = |key: &str| text(info, key).map(str::to_owned);
        let loader = field("loaderId");
        let known = &self.entries[at].loader;
        let at = if known.is_some() && loader.is_some() && *known != loader {
            self.retire(&raw, false);
            let at = self.position(&raw).expect("a frame that is not removed stays");
            let document = self.new_document();
            let frame = &mut self.entries[at];
            (frame.id, frame.document, frame.status) = (new_id(), document, LOADING);
            self.changed();
            at
        } else {
            at
        };
        let frame = &mut self.entries[at];
        frame.loader = loader.or(frame.loader.take());
        frame.parent_raw = field("parentId").or(frame.parent_raw.take());
        if let Some(name) = field("name") {
            frame.name = slice(&name.replace(['\r', '\n', '\t'], " "), 0, 160);
        }
        if let Some(origin) = field("securityOrigin") {
            let origin = slice(&origin, 0, 256);
            frame.origin = if origin.is_empty() { "opaque".to_owned() } else { origin };
        }
        frame.session = session.map(str::to_owned);
        Ok(())
    }

    /// A document ended: its child frames are gone, and the frame itself too
    /// when `remove`.
    fn retire(&mut self, raw: &str, remove: bool) {
        let mut gone = HashSet::from([raw.to_owned()]);
        loop {
            let before = gone.len();
            for frame in &self.entries {
                if frame.parent_raw.as_ref().is_some_and(|parent| gone.contains(parent)) {
                    gone.insert(frame.raw.clone());
                }
            }
            if gone.len() == before {
                break;
            }
        }
        self.contexts.retain(|context| !gone.contains(&context.frame));
        self.entries.retain(|frame| (!remove && frame.raw == raw) || !gone.contains(&frame.raw));
        if let Some(at) = self.position(raw) {
            self.entries[at].document = self.new_document();
            self.entries[at].context = None;
        }
    }

    /// Takes up one DevTools event of the page, or of the child frame target
    /// `session`.
    pub fn event(&mut self, method: &str, params: &Js, session: Option<&str>) {
        if !self.started || self.failure.is_some() {
            return;
        }
        if let Err(error) = self.take_up(method, params, session) {
            self.failure = Some(error);
            self.changed();
        }
    }

    fn take_up(&mut self, method: &str, params: &Js, session: Option<&str>) -> Result<(), String> {
        let frame_id = text(params, "frameId").filter(|id| !id.is_empty());
        match method {
            "Target.attachedToTarget" => {
                let info = params.prop("targetInfo");
                let frame = text(&info, "targetId").filter(|id| !id.is_empty());
                let (Some("iframe"), Some(child), Some(frame)) =
                    (text(&info, "type"), text(params, "sessionId"), frame)
                else {
                    return Ok(());
                };
                if self.children.len() >= MOST {
                    return Err("Browser frame session limit exceeded".into());
                }
                let child = Child {
                    session: child.to_owned(),
                    frame: frame.to_owned(),
                    parent: session.map(str::to_owned),
                    initialized: false,
                };
                match self.children.iter_mut().find(|known| known.session == child.session) {
                    Some(known) => *known = child,
                    None => self.children.push(child),
                }
            }
            "Target.detachedFromTarget" => self.detach(&params.prop("sessionId").js_string()),
            "Page.frameAttached" => {
                if let Some(id) = frame_id {
                    let parent = params.prop("parentFrameId").js_string();
                    self.update(&js!({ "id": id, "parentId": parent }), session)?;
                }
            }
            "Page.frameNavigated" => {
                let frame = params.prop("frame");
                if frame.prop("id").truthy() {
                    self.update(&frame, session)?;
                    self.changed();
                }
            }
            "Page.navigatedWithinDocument" => {
                let Some(id) = frame_id else { return Ok(()) };
                if let Some(at) = self.position(id) {
                    let document = self.new_document();
                    let frame = &mut self.entries[at];
                    (frame.id, frame.document) = (new_id(), document);
                }
                self.changed();
            }
            // A swapped frame moves to another process and stays in the tree.
            "Page.frameDetached" => {
                if let Some(id) = frame_id.filter(|_| text(params, "reason") != Some("swap")) {
                    self.retire(id, true);
                    self.changed();
                }
            }
            "Runtime.executionContextCreated" => {
                self.context_created(&params.prop("context"), session)?;
            }
            "Runtime.executionContextDestroyed" => {
                if let Some(Js::Num(id)) = params.get("executionContextId") {
                    self.contexts_gone(session, Some(*id as i64));
                }
            }
            "Runtime.executionContextsCleared" => self.contexts_gone(session, None),
            "Inspector.detached" | "Inspector.targetCrashed" => {
                return Err("Browser frame debugger unavailable".into());
            }
            _ => {}
        }
        Ok(())
    }

    fn detach(&mut self, session: &str) {
        if !self.children.iter().any(|child| child.session == session) {
            return;
        }
        let mut gone = HashSet::from([session.to_owned()]);
        for child in &self.children {
            if child.parent.as_ref().is_some_and(|parent| gone.contains(parent)) {
                gone.insert(child.session.clone());
            }
        }
        let (removed, kept) = std::mem::take(&mut self.children)
            .into_iter()
            .partition(|child: &Child| gone.contains(&child.session));
        self.children = kept;
        for child in removed {
            let shown = self.entry(&child.frame).and_then(|frame| frame.session.as_ref());
            if shown == Some(&child.session) {
                self.retire(&child.frame, true);
            }
            self.contexts.retain(|context| context.session.as_ref() != Some(&child.session));
        }
        self.changed();
    }

    fn context_created(&mut self, context: &Js, session: Option<&str>) -> Result<(), String> {
        let (Some(Js::Num(id)), aux) = (context.get("id"), context.prop("auxData")) else {
            return Ok(());
        };
        let frame = text(&aux, "frameId").filter(|id| !id.is_empty());
        let Some(raw) = frame.filter(|_| aux.prop("isDefault") == Js::Bool(true)) else {
            return Ok(());
        };
        let (id, session) = (*id as i64, session.map(str::to_owned));
        let known = self.contexts.iter().position(|c| c.id == id && c.session == session);
        let created = Context { session: session.clone(), id, frame: raw.to_owned() };
        match known {
            Some(at) => self.contexts[at] = created,
            None if self.contexts.len() >= MOST => {
                return Err("Browser frame context limit exceeded".into());
            }
            None => self.contexts.push(created),
        }
        let Some(at) = self.position(raw) else { return Ok(()) };
        let frame = &self.entries[at];
        if frame.context.is_some() && (frame.context != Some(id) || frame.session != session) {
            let document = self.new_document();
            let frame = &mut self.entries[at];
            (frame.id, frame.document) = (new_id(), document);
            self.changed();
        }
        let frame = &mut self.entries[at];
        (frame.context, frame.session, frame.status) = (Some(id), session, READY);
        if let Some(origin) = text(context, "origin").filter(|origin| !origin.is_empty()) {
            frame.origin = slice(origin, 0, 256);
        }
        Ok(())
    }

    /// The context `only`, or all of a session's, ended.
    fn contexts_gone(&mut self, session: Option<&str>, only: Option<i64>) {
        let (gone, kept): (Vec<Context>, _) =
            std::mem::take(&mut self.contexts).into_iter().partition(|context| {
                context.session.as_deref() == session && only.is_none_or(|id| context.id == id)
            });
        self.contexts = kept;
        for context in gone {
            let at = self.position(&context.frame).filter(|at| {
                let frame = &self.entries[*at];
                frame.context == Some(context.id) && frame.session == context.session
            });
            if let Some(at) = at {
                let document = self.new_document();
                let frame = &mut self.entries[at];
                (frame.id, frame.document) = (new_id(), document);
                (frame.context, frame.status) = (None, LOADING);
            }
            self.changed();
        }
    }

    /// A child frame target that still has to be set up: its session and frame.
    pub fn next_child(&self) -> Option<(String, String)> {
        let child = self.children.iter().find(|child| !child.initialized)?;
        Some((child.session.clone(), child.frame.clone()))
    }

    pub fn initialized(&mut self, session: &str) {
        for child in self.children.iter_mut().filter(|child| child.session == session) {
            child.initialized = true;
        }
    }

    /// Gives every frame the context its scripts run in.
    pub fn find_contexts(&mut self) {
        for frame in &mut self.entries {
            let mut contexts = self.contexts.iter();
            let own = contexts.find(|c| c.frame == frame.raw && c.session == frame.session);
            if let Some(context) = own {
                (frame.context, frame.status) = (Some(context.id), READY);
            }
        }
    }

    pub fn set_status(&mut self, id: &str, status: &'static str) {
        for frame in self.entries.iter_mut().filter(|frame| frame.id == id) {
            frame.status = status;
        }
    }

    /// The frames from the page down, each followed by its children.
    pub fn list(&mut self, offset: usize) -> Vec<Frame> {
        let mut listing = Listing { offset, seen: 0, found: Vec::new() };
        self.visit(None, 0, &mut listing);
        listing.found.into_iter().map(|at| self.entries[at].clone()).collect()
    }

    fn visit(&mut self, parent: Option<usize>, depth: usize, listing: &mut Listing) {
        let (raw, id) = match parent {
            Some(at) => (Some(self.entries[at].raw.clone()), Some(self.entries[at].id.clone())),
            None => (None, None),
        };
        for at in 0..self.entries.len() {
            if self.entries[at].parent_raw != raw {
                continue;
            }
            if depth > DEEPEST {
                self.truncated = Some("frame-depth-limit".to_owned());
                continue;
            }
            let frame = &mut self.entries[at];
            (frame.parent, frame.depth) = (id.clone(), depth);
            listing.seen += 1;
            if listing.seen > listing.offset {
                if listing.found.len() >= MOST_LISTED {
                    self.truncated = Some("frame-limit".to_owned());
                    continue;
                }
                listing.found.push(at);
            }
            self.visit(Some(at), depth + 1, listing);
        }
    }

    /// What an agent is told about the frames.
    pub fn metadata(&mut self, offset: usize) -> Js {
        let frames = self.list(offset).into_iter().map(|frame| {
            js!({
                "id": frame.id, "parent": frame.parent, "name": frame.name,
                "origin": frame.origin, "document": frame.document, "status": frame.status,
                "depth": frame.depth as f64,
            })
        });
        Js::Arr(frames.collect())
    }

    /// The frame an agent named, else the page itself.
    pub fn resolve(&mut self, id: Option<&str>) -> Result<Frame, String> {
        let frame = match id.filter(|id| !id.is_empty()) {
            Some(id) => self.entries.iter().find(|frame| frame.id == id).cloned(),
            None => self.list(0).into_iter().next(),
        };
        let frame = frame.ok_or("stale frame, re-snapshot")?;
        if frame.context.is_none() {
            return Err("Browser frame execution context unavailable".into());
        }
        Ok(frame)
    }

    /// The frame of an element or a name an agent gave.
    pub fn frame_for(&mut self, element: Option<&str>, id: Option<&str>) -> Result<Frame, String> {
        let owner = match element.filter(|element| !element.is_empty()) {
            Some(element) => Some(self.refs.get(element).cloned().ok_or("stale ref, re-snapshot")?),
            None => None,
        };
        let id = id.filter(|id| !id.is_empty());
        if owner.is_some() && id.is_some() && owner.as_deref() != id {
            return Err("Browser ref belongs to another frame".into());
        }
        self.resolve(owner.as_deref().or(id))
    }

    /// That `frame` is as it was before a script ran in it.
    pub fn assert_same(&self, frame: &Frame) -> Result<(), String> {
        self.check()?;
        let same = self.entry(&frame.raw).is_some_and(|now| {
            now.id == frame.id
                && now.document == frame.document
                && now.context == frame.context
                && now.session == frame.session
        });
        if same {
            Ok(())
        } else {
            Err(STALE.to_owned())
        }
    }
}

struct Listing {
    offset: usize,
    seen: usize,
    found: Vec<usize>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames() -> Frames {
        let mut frames = Frames::default();
        assert!(frames.start());
        for info in [
            js!({ "id": "main", "loaderId": "l1", "url": "http://localhost/" }),
            js!({ "id": "a", "parentId": "main", "name": "one\ntwo", "securityOrigin": "null" }),
            js!({ "id": "b", "parentId": "a" }),
        ] {
            frames.update(&info, None).unwrap();
        }
        for (id, frame) in [(1.0, "main"), (2.0, "a"), (3.0, "b")] {
            created(&mut frames, id, frame, None);
        }
        frames
    }

    fn created(frames: &mut Frames, id: f64, frame: &str, session: Option<&str>) {
        let aux = js!({ "frameId": frame, "isDefault": true });
        let context = js!({ "context": js!({ "id": id, "origin": "", "auxData": aux }) });
        frames.event("Runtime.executionContextCreated", &context, session);
    }

    fn raws(frames: &mut Frames) -> Vec<(String, usize)> {
        frames.list(0).into_iter().map(|frame| (frame.raw, frame.depth)).collect()
    }

    #[test]
    fn frames_are_listed_from_the_page_down() {
        let mut frames = frames();
        assert_eq!(raws(&mut frames), [("main".into(), 0), ("a".into(), 1), ("b".into(), 2)]);
        let list = frames.list(1);
        assert_eq!(list.len(), 2);
        assert_eq!((&*list[0].name, &*list[0].origin), ("one two", "null"));
        assert_eq!(list[1].parent.as_ref(), Some(&list[0].id));
        assert_eq!(frames.truncated, None);
        for extra in 0..40 {
            frames.update(&js!({ "id": format!("x{extra}"), "parentId": "main" }), None).unwrap();
        }
        assert_eq!(frames.list(0).len(), MOST_LISTED);
        assert_eq!(frames.truncated.as_deref(), Some("frame-limit"));
        assert_eq!(frames.list(32).len(), 11);
    }

    #[test]
    fn a_new_document_makes_old_names_and_elements_stale() {
        let mut frames = frames();
        let page = frames.resolve(None).unwrap();
        let inner = frames.list(0)[1].clone();
        frames.refs.insert("e1".into(), inner.id.clone());
        assert_eq!(frames.frame_for(Some("e1"), None).unwrap().raw, "a");
        assert_eq!(
            frames.frame_for(Some("e1"), Some(&page.id)).err().unwrap(),
            "Browser ref belongs to another frame"
        );
        let revision = frames.revision;
        let navigated = js!({ "frame": js!({ "id": "main", "loaderId": "l2" }) });
        frames.event("Page.frameNavigated", &navigated, None);
        assert_eq!(frames.assert(revision), Err(STALE.into()));
        assert_eq!(raws(&mut frames), [("main".into(), 0)]);
        assert_eq!(frames.assert_same(&page), Err(STALE.into()));
        assert_eq!(frames.frame_for(Some("e1"), None).err().unwrap(), "stale ref, re-snapshot");
        assert_eq!(frames.resolve(Some(&page.id)).err().unwrap(), "stale frame, re-snapshot");
        let error = "Browser frame execution context unavailable";
        assert_eq!(frames.resolve(None).err().unwrap(), error);
        created(&mut frames, 4.0, "main", None);
        assert_eq!(frames.resolve(None).unwrap().context, Some(4));
    }

    #[test]
    fn a_frame_in_another_process_leaves_with_its_session() {
        let mut frames = frames();
        let attached = js!({
            "sessionId": "s", "targetInfo": js!({ "type": "iframe", "targetId": "b" }),
        });
        frames.event("Target.attachedToTarget", &attached, None);
        assert_eq!(frames.next_child(), Some(("s".into(), "b".into())));
        frames.initialized("s");
        assert_eq!(frames.next_child(), None);
        frames.event("Page.frameDetached", &js!({ "frameId": "b", "reason": "swap" }), None);
        assert!(frames.entry("b").is_some());
        frames.update(&js!({ "id": "b" }), Some("s")).unwrap();
        created(&mut frames, 1.0, "b", Some("s"));
        // Both processes number their contexts from 1.
        frames.event("Runtime.executionContextsCleared", &js!({}), None);
        assert_eq!(frames.entry("b").unwrap().context, Some(1));
        assert_eq!(frames.entry("main").unwrap().status, LOADING);
        frames.event("Target.detachedFromTarget", &js!({ "sessionId": "s" }), None);
        assert!(frames.entry("b").is_none());
    }

    #[test]
    fn a_lost_debugger_and_a_closed_page_refuse_everything() {
        let mut lost = frames();
        lost.event("Inspector.detached", &js!({}), None);
        assert_eq!(lost.check(), Err("Browser frame debugger unavailable".into()));
        let mut closed = frames();
        closed.close();
        assert_eq!(closed.check(), Err("Browser frame view closed".into()));
    }

    #[test]
    fn frames_that_name_each_other_as_parent_end() {
        let mut frames = frames();
        frames.update(&js!({ "id": "a", "parentId": "b" }), None).unwrap();
        assert_eq!(raws(&mut frames), [("main".into(), 0)]);
        frames.event("Page.frameDetached", &js!({ "frameId": "a" }), None);
        assert_eq!(frames.entries().len(), 1);
    }
}
