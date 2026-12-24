//! The text of a Teams message's HTML, as a command is read from it: what the
//! writer typed, with lines where it had blocks and code marked as Markdown.
//! Quotations, forwarded messages, mentions and attachments leave an empty
//! line, so what is around them can't grow together into a command.
//!
//! Spaces and line breaks follow Turndown, the HTML-to-Markdown converter that
//! coc used for this.

use std::sync::LazyLock;

use html5ever::tendril::TendrilSink;
use html5ever::{ns, parse_document};
use markup5ever_rcdom::{Handle, NodeData, RcDom};
use regex::Regex;

use super::teams::code_span;
use crate::connector::js::is_js_whitespace;
use crate::schedules::js_trim;

/// Around the message, so the parser keeps all of it in one place.
const WRAPPER: &str = "x-message";
/// Never read. What is quoted by its attributes isn't either.
const IGNORED: &str =
    "blockquote quote swift attachment img at script style iframe object template";
/// On lines of their own.
const LINES: &str = "p div br hr li ul ol table tr td th h1 h2 h3 h4 h5 h6";
/// What ends a run of text.
const BLOCKS: &str = "address article aside audio blockquote body canvas center dd dir div dl dt \
    fieldset figcaption figure footer form frameset h1 h2 h3 h4 h5 h6 header hgroup hr html \
    isindex li main menu nav noframes noscript ol output p pre section table tbody td tfoot th \
    thead tr ul";
const VOID: &str = "area base br col command embed hr img input keygen link meta param source \
    track wbr";
/// Read even without text, like the void ones.
const KEPT_BLANK: &str = "a table thead tbody tfoot th td iframe script audio video";
/// What is nested deeper is left out like a quotation.
const MAX_DEPTH: usize = 200;

static QUOTED_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[/#])(?:reply|quote|forward(?:ed)?(?:message)?)$").unwrap()
});
static QUOTED_CLASS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|\s)(?:quote|quoted|forwarded|reply)(?:-message)?(?:\s|$)").unwrap()
});

enum Node {
    Text(String),
    Element { name: String, ignored: bool, children: Vec<usize> },
}

impl Node {
    fn is(&self, names: &str) -> bool {
        matches!(self, Node::Element { name, .. } if names.split_whitespace().any(|n| n == name))
    }
}

/// The message's nodes; the first is the wrapper.
#[derive(Default)]
struct Tree {
    nodes: Vec<Node>,
    /// While spaces are collapsed: the text that the next one follows on the
    /// same line.
    before: Option<usize>,
    keep_leading: bool,
}

fn child(parent: &Handle, wanted: &str) -> Option<Handle> {
    let is_it = |node: &&Handle| match &node.data {
        NodeData::Element { name, .. } => &*name.local == wanted,
        _ => false,
    };
    parent.children.borrow().iter().find(is_it).cloned()
}

fn js_blank(text: &str) -> bool {
    text.chars().all(is_js_whitespace)
}

fn is_ascii_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n')
}

impl Tree {
    fn add(&mut self, handle: &Handle, depth: usize) -> Option<usize> {
        let id = self.nodes.len();
        match &handle.data {
            NodeData::Text { contents } => {
                self.nodes.push(Node::Text(contents.borrow().to_string()))
            }
            NodeData::Element { name, attrs, .. } => {
                let mut named = name.local.to_string();
                if name.ns != ns!(html) {
                    // An SVG `a` is not a link.
                    named.insert(0, ':');
                }
                let attrs = attrs.borrow();
                let attr = |key: &str| {
                    let found = attrs.iter().find(|attr| &*attr.name.local == key);
                    found.map_or("", |attr| &*attr.value)
                };
                let too_deep = depth == MAX_DEPTH;
                let mut node = Node::Element { name: named, ignored: false, children: Vec::new() };
                let ignores = too_deep
                    || node.is(IGNORED)
                    || QUOTED_TYPE.is_match(attr("itemtype"))
                    || QUOTED_CLASS.is_match(attr("class"));
                if let Node::Element { ignored, .. } = &mut node {
                    *ignored = ignores;
                }
                self.nodes.push(node);
                if !too_deep {
                    let nested = handle.children.borrow();
                    let nested = nested.iter().filter_map(|node| self.add(node, depth + 1));
                    let nested = nested.collect();
                    *self.children_mut(id) = nested;
                }
            }
            _ => return None,
        }
        Some(id)
    }

    fn children(&self, id: usize) -> &[usize] {
        match &self.nodes[id] {
            Node::Element { children, .. } => children,
            Node::Text(_) => &[],
        }
    }

    fn children_mut(&mut self, id: usize) -> &mut Vec<usize> {
        match &mut self.nodes[id] {
            Node::Element { children, .. } => children,
            Node::Text(_) => unreachable!("text has no children"),
        }
    }

    /// Drops the space at the end of the latest text; whether that empties it.
    fn end_line(&mut self) -> Option<(usize, bool)> {
        self.keep_leading = false;
        let id = self.before.take()?;
        let Node::Text(text) = &mut self.nodes[id] else { return None };
        if text.ends_with(' ') {
            text.pop();
        }
        Some((id, text.is_empty()))
    }

    /// Passes the start or the end of an element.
    fn pass(&mut self, id: usize) {
        let node = &self.nodes[id];
        if node.is(BLOCKS) || node.is("br") {
            self.end_line();
        } else if node.is(VOID) {
            self.before = None;
            self.keep_leading = true;
        } else if self.before.is_some() {
            self.keep_leading = false;
        }
    }

    /// Makes one space of each run of them, also over the borders of inline
    /// elements, and none at either end of a line.
    fn collapse(&mut self, id: usize) {
        let mut kept = Vec::new();
        for node in std::mem::take(self.children_mut(id)) {
            if let Node::Text(text) = &self.nodes[node] {
                let mut collapsed = String::with_capacity(text.len());
                for c in text.chars() {
                    match is_ascii_space(c) {
                        true if collapsed.ends_with(' ') => {}
                        true => collapsed.push(' '),
                        false => collapsed.push(c),
                    }
                }
                let after_space = self.before.is_none_or(
                    |before| matches!(&self.nodes[before], Node::Text(text) if text.ends_with(' ')),
                );
                if after_space && !self.keep_leading && collapsed.starts_with(' ') {
                    collapsed.remove(0);
                }
                if collapsed.is_empty() {
                    continue;
                }
                self.nodes[node] = Node::Text(collapsed);
                self.before = Some(node);
            } else {
                self.pass(node);
                if !self.nodes[node].is("pre") {
                    self.collapse(node);
                    self.pass(node);
                }
            }
            kept.push(node);
        }
        *self.children_mut(id) = kept;
    }

    fn text(&self, id: usize) -> String {
        match &self.nodes[id] {
            Node::Text(text) => text.clone(),
            Node::Element { children, .. } => children.iter().map(|id| self.text(*id)).collect(),
        }
    }

    fn is_kept_blank(&self, id: usize) -> bool {
        self.nodes[id].is(VOID)
            || self.nodes[id].is(KEPT_BLANK)
            || self.children(id).iter().any(|id| self.is_kept_blank(*id))
    }

    /// Whether the text of an inline neighbour ends (or starts) with a space.
    fn has_space(&self, neighbour: Option<&usize>, at_end: bool) -> bool {
        neighbour.is_some_and(|id| {
            let text = self.text(*id);
            let space = if at_end { text.ends_with(' ') } else { text.starts_with(' ') };
            space && !self.nodes[*id].is(BLOCKS)
        })
    }

    /// The text in an element.
    fn content(&self, id: usize) -> String {
        let mut out = String::new();
        let children = self.children(id);
        for (at, child) in children.iter().enumerate() {
            let previous = at.checked_sub(1).and_then(|at| children.get(at));
            let part = match &self.nodes[*child] {
                Node::Text(text) => text.clone(),
                Node::Element { .. } => self.element(*child, previous, children.get(at + 1)),
            };
            out = join(out, &part);
        }
        out
    }

    fn element(&self, id: usize, previous: Option<&usize>, next: Option<&usize>) -> String {
        let node = &self.nodes[id];
        let text = self.text(id);
        let mut content = self.content(id);
        let (mut leading, mut trailing) = ("", "");
        if !node.is(BLOCKS) {
            // Spaces at its edges go outside, unless there is one already.
            let start = text.len() - text.trim_start_matches(is_js_whitespace).len();
            leading = &text[..start];
            if start < text.len() {
                trailing = &text[text.trim_end_matches(is_js_whitespace).len()..];
            }
            let ascii = leading.trim_start_matches(is_ascii_space);
            if ascii.len() < leading.len() && self.has_space(previous, true) {
                leading = ascii;
            }
            let ascii = trailing.trim_end_matches(is_ascii_space);
            if ascii.len() < trailing.len() && self.has_space(next, false) {
                trailing = ascii;
            }
            if !leading.is_empty() || !trailing.is_empty() {
                content = js_trim(&content).to_owned();
            }
        }
        let ignored = matches!(node, Node::Element { ignored: true, .. });
        let blank = js_blank(&text) && !self.is_kept_blank(id);
        let shown = if blank || ignored || node.is("br") {
            "\n".to_owned()
        } else if node.is("code") {
            code_span(&content)
        } else if node.is("pre") {
            format!("\n{}\n", code_span(&content))
        } else if node.is(LINES) {
            format!("\n{content}\n")
        } else {
            content
        };
        format!("{leading}{shown}{trailing}")
    }
}

/// Puts `next` after `text`, with at most one empty line in between.
fn join(mut text: String, next: &str) -> String {
    let (end, start) = (text.trim_end_matches('\n').len(), next.trim_start_matches('\n'));
    let lines = (text.len() - end).max(next.len() - start.len()).min(2);
    text.truncate(end);
    text.push_str(&"\n\n"[..lines]);
    text.push_str(start);
    text
}

/// The text of `html`.
pub fn rich_text(html: &str) -> String {
    let document = format!("<{WRAPPER}>{html}");
    let dom = parse_document(RcDom::default(), Default::default()).one(document);
    let message = child(&dom.document, "html")
        .and_then(|html| child(&html, "body"))
        .and_then(|body| child(&body, WRAPPER));
    let Some(message) = message else { return String::new() };
    let mut tree = Tree::default();
    tree.add(&message, 0);
    tree.collapse(0);
    if let Some((last, true)) = tree.end_line() {
        for node in &mut tree.nodes {
            if let Node::Element { children, .. } = node {
                children.retain(|child| *child != last);
            }
        }
    }
    let text = tree.content(0);
    let text = text.trim_start_matches(['\t', '\r', '\n']);
    text.trim_end_matches(is_js_whitespace).to_owned()
}

#[cfg(test)]
mod tests {
    use super::rich_text;

    /// What Turndown made of the same HTML.
    #[test]
    fn spaces_and_lines_are_as_before() {
        for (html, text) in [
            ("@coc explain <b>A_b</b> &amp; C", "@coc explain A_b & C"),
            ("<div>a<br>b</div><p>c</p>", "a\nb\nc"),
            ("a <b> b </b> c", "a b c"),
            ("a<b> b </b>c", "a b c"),
            ("a <!-- x --> b", "a b"),
            ("a\n\t b&nbsp; ", "a b"),
            ("x<pre>a\n  b</pre>y", "x\n`a\n  b`\ny"),
            ("a<span> </span>b", "a \nb"),
            ("@<at>x</at>coc", "@\ncoc"),
            ("<svg><a>x</a></svg>", "x"),
            ("", ""),
        ] {
            assert_eq!(rich_text(html), text, "{html}");
        }
    }

    #[test]
    fn deep_nesting_is_left_out() {
        let html = format!("a{}b", "<b>".repeat(5_000));
        assert_eq!(rich_text(&html), "a");
    }
}
