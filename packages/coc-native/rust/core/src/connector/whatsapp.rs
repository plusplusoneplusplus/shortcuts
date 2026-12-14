//! WhatsApp text layout: outbound turns, questions, chunking and the container
//! bridge's `[global]` prefix.
//!
//! Lengths and split points are UTF-16 code units, as WhatsApp's 4096 limit
//! was measured in the TypeScript this replaced.

use super::js;

/// A container turn relayed to WhatsApp.
#[derive(Clone, Debug, Default)]
pub struct Outbound<'a> {
    pub role: &'a str,
    pub agent: &'a str,
    pub repo: &'a str,
    pub title: &'a str,
    pub content: &'a str,
    pub user_name: Option<&'a str>,
}

/// Bold sender, agent/repo/title lines, then the message.
pub fn format_outbound(turn: &Outbound<'_>) -> String {
    let sender = if turn.role == "user" {
        turn.user_name.filter(|name| !name.is_empty()).unwrap_or("You")
    } else {
        "CoC Agent"
    };
    let mut lines = vec![
        format!("*{sender}*"),
        format!("Agent: {}", turn.agent),
        format!("Repo: {}", turn.repo),
    ];
    if !turn.title.is_empty() {
        lines.push(format!("Title: {}", turn.title));
    }
    lines.push(String::new());
    lines.push("*Message:*".into());
    lines.push(js::trim_start(turn.content).into());
    lines.join("\n")
}

/// A question asked over WhatsApp.
#[derive(Clone, Debug, Default)]
pub struct Question<'a> {
    pub progress: Option<&'a str>,
    pub question: &'a str,
    pub options: &'a [String],
    /// Quoted under the options; an empty draft still adds the quote block.
    pub draft: Option<&'a str>,
    pub hint: &'a str,
}

/// Phone-readable question: bold question, one option per line, then the
/// reply hint. WhatsApp bold cannot span a newline, so each question line is
/// bolded on its own.
pub fn format_question(q: &Question<'_>) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(progress) = q.progress.filter(|p| !p.is_empty()) {
        lines.push(progress.into());
    }
    let question: Vec<String> = q
        .question
        .split('\n')
        .map(|line| {
            let line = js::trim(line);
            if line.is_empty() {
                String::new()
            } else {
                format!("*{line}*")
            }
        })
        .collect();
    lines.push(question.join("\n"));
    lines.extend(q.options.iter().cloned());
    if let Some(draft) = q.draft {
        lines.push(String::new());
        lines.extend(draft.split('\n').map(|line| format!("> {line}")));
    }
    lines.push(String::new());
    lines.push(q.hint.into());
    lines.join("\n")
}

fn is_high_surrogate(unit: u16) -> bool {
    (0xD800..=0xDBFF).contains(&unit)
}

/// `units.lastIndexOf(target, from)`: the last index `<= from` holding
/// `target`.
fn last_index_of(units: &[u16], target: u16, from: usize) -> Option<usize> {
    units[..=from.min(units.len() - 1)].iter().rposition(|&u| u == target)
}

/// Split into chunks of at most `limit` UTF-16 code units, at the last
/// newline or space in the chunk's second half when there is one, never
/// between a surrogate pair, keeping every character. `limit` must be at
/// least 2 (the caller checks).
pub fn chunk_text(text: &str, limit: usize) -> Vec<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut chunks = Vec::new();
    let mut offset = 0;
    while offset < units.len() {
        let mut end = offset.saturating_add(limit).min(units.len());
        if end < units.len() {
            if is_high_surrogate(units[end - 1]) {
                end -= 1;
            }
            let newline = last_index_of(&units, u16::from(b'\n'), end - 1);
            let space = last_index_of(&units, u16::from(b' '), end - 1);
            if let Some(boundary) = newline.max(space) {
                if boundary > offset + limit / 2 {
                    end = boundary + 1;
                }
            }
        }
        chunks.push(String::from_utf16_lossy(&units[offset..end]));
        offset = end;
    }
    chunks
}

/// The text after a leading `[global]` (any case) and following whitespace,
/// or `None` when it has no such prefix.
pub fn strip_global_prefix(text: &str) -> Option<&str> {
    const PREFIX: &str = "[global]";
    let head = text.get(..PREFIX.len())?;
    head.eq_ignore_ascii_case(PREFIX).then(|| js::trim_start(&text[PREFIX.len()..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_keep_surrogate_pairs_together() {
        let text = format!("{}👍end", "x".repeat(4095));
        let chunks = chunk_text(&text, 4096);
        assert_eq!(chunks.concat(), text);
        assert_eq!(chunks[0].encode_utf16().count(), 4095);
        assert!(chunk_text("", 10).is_empty());
    }

    #[test]
    fn strips_only_the_prefix() {
        assert_eq!(strip_global_prefix("[GLOBAL]\u{FEFF} Ask"), Some("Ask"));
        assert_eq!(strip_global_prefix("[global]"), Some(""));
        assert_eq!(strip_global_prefix("regular"), None);
        assert_eq!(strip_global_prefix("[glob"), None);
        assert_eq!(strip_global_prefix("[globé]x"), None);
    }
}
