use super::{Anchor, AnchorMatchConfig};

pub fn index(value: f64) -> usize {
    if value.is_nan() || value < 0.0 {
        0
    } else {
        value as usize
    }
}

pub fn substring(text: &[u16], start: f64, end: f64) -> &[u16] {
    let start = index(start).min(text.len());
    let end = index(end).min(text.len());
    &text[start.min(end)..start.max(end)]
}

fn whitespace(unit: u16) -> bool {
    matches!(unit, 9..=13 | 32 | 160 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

pub fn trim(text: &[u16]) -> &[u16] {
    let start = text.iter().position(|unit| !whitespace(*unit)).unwrap_or(text.len());
    let end = text.iter().rposition(|unit| !whitespace(*unit)).map_or(start, |i| i + 1);
    &text[start..end]
}

pub fn normalize(text: &[u16]) -> Vec<u16> {
    let mut normalized = Vec::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if text[i] == 13 {
            normalized.push(10);
            i += if text.get(i + 1) == Some(&10) { 2 } else { 1 };
        } else {
            normalized.push(text[i]);
            i += 1;
        }
    }
    trim(&normalized).to_vec()
}

pub fn lines(content: &[u16]) -> Vec<&[u16]> {
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, unit) in content.iter().enumerate() {
        if *unit == 10 {
            let end = if i > start && content[i - 1] == 13 { i - 1 } else { i };
            lines.push(&content[start..end]);
            start = i + 1;
        }
    }
    lines.push(&content[start..]);
    lines
}

pub fn hash(text: &[u16]) -> String {
    let hash =
        text.iter().fold(5381_i32, |hash, unit| hash.wrapping_mul(33).wrapping_add(*unit as i32));
    let mut value = i64::from(hash).unsigned_abs();
    if value == 0 {
        return "0".into();
    }
    let mut digits = Vec::new();
    while value > 0 {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(value % 36) as usize] as char);
        value /= 36;
    }
    digits.into_iter().rev().collect()
}

pub fn levenshtein(a: &[u16], b: &[u16]) -> usize {
    let mut previous: Vec<_> = (0..=b.len()).collect();
    let mut current = vec![0; b.len() + 1];
    for (i, unit) in a.iter().enumerate() {
        current[0] = i + 1;
        for (j, other) in b.iter().enumerate() {
            current[j + 1] = if unit == other {
                previous[j]
            } else {
                1 + previous[j + 1].min(current[j]).min(previous[j])
            };
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[b.len()]
}

pub fn similarity(a: &[u16], b: &[u16]) -> f64 {
    if a == b {
        1.0
    } else if a.is_empty() || b.is_empty() {
        0.0
    } else {
        1.0 - levenshtein(a, b) as f64 / a.len().max(b.len()) as f64
    }
}

pub fn char_offset(lines: &[&[u16]], line: f64, column: f64) -> f64 {
    let offset: usize =
        lines.iter().take(index((line - 1.0).ceil())).map(|line| line.len() + 1).sum();
    let length = if line >= 1.0 && line.fract() == 0.0 {
        lines.get(index(line - 1.0)).map_or(0, |line| line.len())
    } else {
        0
    };
    offset as f64 + (column - 1.0).min(length as f64)
}

pub fn position(content: &[u16], offset: f64) -> (f64, f64) {
    let lines = lines(content);
    let mut current = 0;
    for (i, line) in lines.iter().enumerate() {
        if (current + line.len() + 1) as f64 > offset {
            return ((i + 1) as f64, offset - current as f64 + 1.0);
        }
        current += line.len() + 1;
    }
    (lines.len() as f64, lines.last().map_or(0, |line| line.len()) as f64 + 1.0)
}

pub fn find(content: &[u16], search: &[u16], start: usize) -> Option<usize> {
    let start = start.min(content.len());
    if search.is_empty() {
        return Some(start);
    }
    content[start..]
        .windows(search.len())
        .position(|window| window == search)
        .map(|offset| offset + start)
}

pub fn occurrences(content: &[u16], search: &[u16]) -> Vec<usize> {
    let mut matches = Vec::new();
    if search.is_empty() {
        return matches;
    }
    let mut start = 0;
    while let Some(offset) = find(content, search, start) {
        matches.push(offset);
        start = offset + 1;
    }
    matches
}

pub fn context(
    content: &[u16],
    start: f64,
    end: f64,
    config: &AnchorMatchConfig,
) -> (Vec<u16>, Vec<u16>) {
    (
        substring(content, (start - config.context_chars_before).max(0.0), start).to_vec(),
        substring(content, end, (end + config.context_chars_after).min(content.len() as f64))
            .to_vec(),
    )
}

pub fn score(
    content: &[u16],
    start: f64,
    length: f64,
    anchor: &Anchor,
    config: &AnchorMatchConfig,
) -> f64 {
    let (before, after) = context(content, start, start + length, config);
    similarity(&normalize(&anchor.context_before), &normalize(&before)) * 0.4
        + similarity(&normalize(&anchor.context_after), &normalize(&after)) * 0.4
        + 0.2
}

pub fn fuzzy(
    content: &[u16],
    search: &[u16],
    start_line: f64,
    config: &AnchorMatchConfig,
) -> Result<Option<(f64, f64)>, &'static str> {
    let lines = lines(content);
    let search = normalize(search);
    if search.is_empty() {
        return Ok(None);
    }
    let min = (start_line - 1.0 - config.max_line_search_distance).max(0.0);
    let max = (start_line - 1.0 + config.max_line_search_distance).min(lines.len() as f64 - 1.0);
    if min > max || min.is_nan() || max.is_nan() {
        return Ok(None);
    }
    if min.fract() != 0.0 || max.fract() != 0.0 {
        return Err("Invalid fuzzy search line");
    }
    let min = index(min);
    let max = index(max);
    let search_lines = search.iter().filter(|unit| **unit == 10).count() + 1;
    let mut best = None;
    for line in min..=max {
        let end = max.min(line + search_lines + 1);
        let offset: usize = lines[..line].iter().map(|line| line.len() + 1).sum();
        let mut window = Vec::new();
        for (i, part) in lines[line..=end].iter().enumerate() {
            if i > 0 {
                window.push(10);
            }
            window.extend_from_slice(part);
        }
        let normalized = normalize(&window);
        if let Some(exact) = find(&normalized, &search, 0) {
            let leading = window.iter().take_while(|unit| whitespace(**unit)).count();
            return Ok(Some(((offset + exact + leading) as f64, 1.0)));
        }
        if normalized.len() as f64 >= search.len() as f64 * 0.5 {
            for i in 0..=normalized.len().saturating_sub(search.len() / 2) {
                let length = (search.len() as f64 * 1.5).min((normalized.len() - i) as f64);
                let candidate = substring(&normalized, i as f64, i as f64 + length);
                let score = similarity(&search, candidate);
                if score >= config.min_similarity_threshold
                    && best.is_none_or(|(_, old)| score > old)
                {
                    best = Some(((offset + i) as f64, score));
                }
            }
        }
    }
    Ok(best)
}
