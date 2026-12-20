//! `{{variable}}` placeholder scanning and substitution.

use std::collections::HashMap;
use std::sync::LazyLock;

use regress::Regex;

static PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{(\w+)\}\}").expect("valid placeholder pattern"));

/// Variables the pipeline supplies itself; never validated against item fields.
pub const SPECIAL_VARIABLES: [&str; 6] =
    ["ITEMS", "RESULTS", "RESULTS_FILE", "COUNT", "SUCCESS_COUNT", "FAILURE_COUNT"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Missing {
    /// Replace the placeholder with an empty string.
    Empty,
    /// Leave `{{name}}` in the output.
    Preserve,
}

#[derive(Debug, Clone, Copy)]
pub struct Options {
    pub strict: bool,
    pub missing: Missing,
    pub preserve_special: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct MissingVariable(pub String);

fn names(template: &str) -> impl Iterator<Item = (std::ops::Range<usize>, &str)> {
    PLACEHOLDER.find_iter(template).filter_map(move |m| {
        let name = &template[m.group(1)?];
        Some((m.range(), name))
    })
}

/// Replace placeholders using already-rendered values.
pub fn substitute(
    template: &str,
    values: &HashMap<String, String>,
    options: Options,
) -> Result<String, MissingVariable> {
    let mut out = String::with_capacity(template.len());
    let mut last = 0;
    for (range, name) in names(template) {
        out.push_str(&template[last..range.start]);
        last = range.end;
        let original = &template[range];
        if options.preserve_special && SPECIAL_VARIABLES.contains(&name) {
            out.push_str(original);
        } else if let Some(value) = values.get(name) {
            out.push_str(value);
        } else if options.strict {
            return Err(MissingVariable(name.to_string()));
        } else if options.missing == Missing::Preserve {
            out.push_str(original);
        }
    }
    out.push_str(&template[last..]);
    Ok(out)
}

/// Unique variable names in order of first use.
pub fn extract_variables(template: &str, exclude_special: bool) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for (_, name) in names(template) {
        if exclude_special && SPECIAL_VARIABLES.contains(&name) {
            continue;
        }
        if !found.iter().any(|f| f == name) {
            found.push(name.to_string());
        }
    }
    found
}

pub fn has_variables(template: &str) -> bool {
    PLACEHOLDER.find(template).is_some()
}
