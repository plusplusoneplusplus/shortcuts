//! Markdown parsing and comment anchoring. Text offsets are UTF-16 code units.

pub mod parsing;
pub mod text;

#[derive(Clone, Debug)]
pub struct AnchorMatchConfig {
    pub context_chars_before: f64,
    pub context_chars_after: f64,
    pub min_similarity_threshold: f64,
    pub max_line_search_distance: f64,
}

impl Default for AnchorMatchConfig {
    fn default() -> Self {
        Self {
            context_chars_before: 100.0,
            context_chars_after: 100.0,
            min_similarity_threshold: 0.6,
            max_line_search_distance: 50.0,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Anchor {
    pub selected_text: Vec<u16>,
    pub context_before: Vec<u16>,
    pub context_after: Vec<u16>,
    pub original_line: f64,
    pub text_hash: String,
}

#[derive(Debug, PartialEq)]
pub struct Relocation {
    pub found: bool,
    pub start_line: Option<f64>,
    pub end_line: Option<f64>,
    pub start_column: Option<f64>,
    pub end_column: Option<f64>,
    pub confidence: f64,
    pub reason: &'static str,
}

pub fn extract_selection(
    content: &[u16],
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
) -> Result<Vec<u16>, &'static str> {
    let lines = text::lines(content);
    if start_line == end_line {
        return Ok(text::substring(
            if start_line >= 1.0 && start_line.fract() == 0.0 {
                lines.get(text::index(start_line - 1.0)).copied().unwrap_or(&[])
            } else {
                &[]
            },
            start_column - 1.0,
            end_column - 1.0,
        )
        .to_vec());
    }
    if start_line.is_nan()
        || end_line.is_nan()
        || start_line > lines.len() as f64
        || end_line < start_line
    {
        return Ok(Vec::new());
    }
    if start_line < 1.0 || start_line.fract() != 0.0 || end_line.fract() != 0.0 {
        return Err("Invalid selection line");
    }
    let mut selected = Vec::new();
    for (i, line) in
        lines.iter().enumerate().take(text::index(end_line)).skip(text::index(start_line - 1.0))
    {
        if i > text::index(start_line - 1.0) {
            selected.push(10);
        }
        let segment = if i == text::index(start_line - 1.0) {
            text::substring(line, start_column - 1.0, line.len() as f64)
        } else if i == text::index(end_line - 1.0) {
            text::substring(line, 0.0, end_column - 1.0)
        } else {
            line
        };
        selected.extend_from_slice(segment);
    }
    Ok(selected)
}

pub fn create_anchor(
    content: &[u16],
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
    config: &AnchorMatchConfig,
) -> Result<Anchor, &'static str> {
    let lines = text::lines(content);
    let start = text::char_offset(&lines, start_line, start_column);
    let end = text::char_offset(&lines, end_line, end_column);
    let selected_text = extract_selection(content, start_line, end_line, start_column, end_column)?;
    let (context_before, context_after) = text::context(content, start, end, config);
    let text_hash = text::hash(&selected_text);
    Ok(Anchor {
        selected_text,
        context_before,
        context_after,
        original_line: start_line,
        text_hash,
    })
}

fn located(
    content: &[u16],
    start: f64,
    end: f64,
    confidence: f64,
    reason: &'static str,
) -> Relocation {
    let (start_line, start_column) = text::position(content, start);
    let (end_line, end_column) = text::position(content, end);
    Relocation {
        found: true,
        start_line: Some(start_line),
        end_line: Some(end_line),
        start_column: Some(start_column),
        end_column: Some(end_column),
        confidence,
        reason,
    }
}

pub fn relocate(
    content: &[u16],
    anchor: &Anchor,
    config: &AnchorMatchConfig,
) -> Result<Relocation, &'static str> {
    let absent = || Relocation {
        found: false,
        start_line: None,
        end_line: None,
        start_column: None,
        end_column: None,
        confidence: 0.0,
        reason: "not_found",
    };
    if text::trim(content).is_empty() {
        return Ok(absent());
    }
    let exact = text::occurrences(content, &anchor.selected_text);
    let length = anchor.selected_text.len() as f64;
    if exact.len() == 1 {
        return Ok(located(content, exact[0] as f64, exact[0] as f64 + length, 1.0, "exact_match"));
    }
    if exact.len() > 1 {
        let mut best = None;
        for offset in exact {
            let score = text::score(content, offset as f64, length, anchor, config);
            if best.is_none_or(|(_, old)| score > old) {
                best = Some((offset, score));
            }
        }
        if let Some((offset, score)) =
            best.filter(|(_, score)| *score >= config.min_similarity_threshold)
        {
            return Ok(located(
                content,
                offset as f64,
                offset as f64 + length,
                score,
                "context_match",
            ));
        }
    }
    if let Some((offset, similarity)) =
        text::fuzzy(content, &anchor.selected_text, anchor.original_line, config)?
            .filter(|(_, score)| *score >= config.min_similarity_threshold)
    {
        return Ok(located(content, offset, offset + length, similarity, "fuzzy_match"));
    }
    if anchor.context_before.len() > 10 && anchor.context_after.len() > 10 {
        let before = &anchor.context_before[anchor.context_before.len().saturating_sub(30)..];
        let after = &anchor.context_after[..anchor.context_after.len().min(30)];
        if let Some(before_index) = text::find(content, before, 0) {
            let start = before_index + before.len();
            if let Some(end) = text::find(content, after, start).filter(|end| *end - start < 500) {
                return Ok(located(content, start as f64, end as f64, 0.5, "context_match"));
            }
        }
    }
    let lines = text::lines(content);
    if anchor.original_line <= lines.len() as f64 {
        let line = lines
            .get(text::index(anchor.original_line - 1.0))
            .filter(|_| anchor.original_line >= 1.0 && anchor.original_line.fract() == 0.0)
            .ok_or("Invalid anchor original line")?;
        return Ok(Relocation {
            found: true,
            start_line: Some(anchor.original_line),
            end_line: Some(anchor.original_line),
            start_column: Some(1.0),
            end_column: Some(line.len() as f64 + 1.0),
            confidence: 0.2,
            reason: "line_fallback",
        });
    }
    Ok(absent())
}

pub fn needs_relocation(
    content: &[u16],
    anchor: &Anchor,
    start_line: f64,
    end_line: f64,
    start_column: f64,
    end_column: f64,
) -> Result<bool, &'static str> {
    let current = extract_selection(content, start_line, end_line, start_column, end_column)?;
    Ok(current != anchor.selected_text && text::hash(&current) != anchor.text_hash)
}
