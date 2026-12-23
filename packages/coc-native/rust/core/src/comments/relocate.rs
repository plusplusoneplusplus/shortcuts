//! Moves task comments whose file changed under them to where their anchored
//! text is now (coc's `task-comments-relocation.ts`).

use super::{str_of, JsJson};
use crate::shared_editor::{needs_relocation, relocate, Anchor, AnchorMatchConfig};
use crate::storage_snapshot::json::{utf16, ObjectBuilder};

fn num(value: Option<&JsJson>) -> Option<f64> {
    match value {
        Some(JsJson::Num(n)) => Some(*n),
        _ => None,
    }
}

/// `None` when a part is missing, so the comment stays where it is.
fn anchor_of(comment: &JsJson) -> Option<Anchor> {
    let anchor = comment.get("anchor")?;
    let units = |key| str_of(anchor.get(key)).map(<[u16]>::to_vec);
    Some(Anchor {
        selected_text: units("selectedText")?,
        context_before: units("contextBefore")?,
        context_after: units("contextAfter")?,
        original_line: num(anchor.get("originalLine"))?,
        text_hash: String::from_utf16_lossy(&units("textHash")?),
    })
}

fn moved(content: &[u16], comment: &JsJson, config: &AnchorMatchConfig) -> Option<JsJson> {
    let anchor = anchor_of(comment)?;
    let selection = comment.get("selection")?;
    let at = |key| num(selection.get(key)).unwrap_or(f64::NAN);
    let lines = (at("startLine"), at("endLine"));
    let columns = (at("startColumn"), at("endColumn"));
    if !needs_relocation(content, &anchor, lines.0, lines.1, columns.0, columns.1).ok()? {
        return None;
    }
    let found = relocate(content, &anchor, config).ok().filter(|r| r.found)?;
    let (start_line, end_line) = (found.start_line?, found.end_line?);
    let column = |to: Option<f64>, key| to.map(JsJson::Num).or_else(|| selection.get(key).cloned());
    let selection = ObjectBuilder::new()
        .set("startLine", Some(JsJson::Num(start_line)))
        .set("endLine", Some(JsJson::Num(end_line)))
        .set("startColumn", column(found.start_column, "startColumn"))
        .set("endColumn", column(found.end_column, "endColumn"))
        .build();
    let mut anchor = comment.get("anchor")?.clone();
    anchor.assign(&utf16("originalLine"), JsJson::Num(start_line));
    let mut comment = comment.clone();
    comment.assign(&utf16("selection"), selection);
    comment.assign(&utf16("anchor"), anchor);
    Some(comment)
}

/// The comments at their new places in `content`; `None` when none moved.
pub fn relocate_comments(content: &str, comments: &[JsJson]) -> Option<Vec<JsJson>> {
    let content = utf16(content);
    let config = AnchorMatchConfig::default();
    let mut changed = false;
    let out = comments
        .iter()
        .map(|comment| match moved(&content, comment, &config) {
            Some(comment) => {
                changed = true;
                comment
            }
            None => comment.clone(),
        })
        .collect();
    changed.then_some(out)
}
