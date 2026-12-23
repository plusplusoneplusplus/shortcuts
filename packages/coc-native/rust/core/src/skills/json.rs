//! `JSON.stringify` of the shapes the TypeScript built, so skills cross the
//! N-API boundary as text that parses back to the very same objects: keys in
//! the order the TypeScript assigned them, `undefined` fields left out, and a
//! lone surrogate (a description cut at 97 code units) escaped as `\udXXX`.

use super::folder::SkillEntry;
use super::parse::ParsedSkillMd;

/// `JSON.stringify` of one string given as UTF-16 code units.
pub fn write_utf16_string(out: &mut String, text: &[u16]) {
    out.push('"');
    for unit in char::decode_utf16(text.iter().copied()) {
        match unit {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(lone) => out.push_str(&format!("\\u{:04x}", lone.unpaired_surrogate())),
        }
    }
    out.push('"');
}

fn write_str(out: &mut String, text: &str) {
    write_utf16_string(out, &text.encode_utf16().collect::<Vec<_>>());
}

fn write_key(out: &mut String, key: &str) {
    if !out.ends_with('{') {
        out.push(',');
    }
    out.push('"');
    out.push_str(key);
    out.push_str("\":");
}

fn write_array<T>(out: &mut String, items: &[T], mut write: impl FnMut(&mut String, &T)) {
    out.push('[');
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write(out, item);
    }
    out.push(']');
}

fn write_parsed_fields(out: &mut String, parsed: &ParsedSkillMd) {
    let texts = [("description", &parsed.description), ("version", &parsed.version)];
    for (key, value) in texts {
        if let Some(value) = value {
            write_key(out, key);
            write_utf16_string(out, value);
        }
    }
    for (key, value) in [("variables", &parsed.variables), ("output", &parsed.output)] {
        if let Some(items) = value {
            write_key(out, key);
            write_array(out, items, |out, item| write_utf16_string(out, item));
        }
    }
    if let Some(body) = &parsed.prompt_body {
        write_key(out, "promptBody");
        write_utf16_string(out, body);
    }
}

/// `JSON.stringify(parseSkillMd(content))`.
pub fn parsed_to_json(parsed: &ParsedSkillMd) -> String {
    let mut out = String::from("{");
    write_parsed_fields(&mut out, parsed);
    out.push('}');
    out
}

fn write_skill(out: &mut String, skill: &SkillEntry, more: &[(&str, &str)]) {
    out.push('{');
    write_key(out, "name");
    write_str(out, &skill.name);
    if let Some(parsed) = &skill.parsed {
        write_parsed_fields(out, parsed);
    }
    if let Some(error) = &skill.read_error {
        write_key(out, "readError");
        write_str(out, error);
    }
    write_key(out, "references");
    write_array(out, &skill.references, |out, name| write_str(out, name));
    write_key(out, "scripts");
    write_array(out, &skill.scripts, |out, name| write_str(out, name));
    for (key, value) in more {
        write_key(out, key);
        write_str(out, value);
    }
    out.push('}');
}

/// `JSON.stringify` of one skill as the TypeScript built it.
pub fn skill_to_json(skill: &SkillEntry) -> String {
    skill_to_json_with(skill, &[])
}

/// [`skill_to_json`] with text fields added.
pub fn skill_to_json_with(skill: &SkillEntry, more: &[(&str, &str)]) -> String {
    let mut out = String::new();
    write_skill(&mut out, skill, more);
    out
}

/// `JSON.stringify` of a skill list.
pub fn skills_to_json(skills: &[SkillEntry]) -> String {
    let mut out = String::new();
    write_array(&mut out, skills, |out, skill| write_skill(out, skill, &[]));
    out
}
