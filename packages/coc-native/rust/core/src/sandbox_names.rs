//! Sandbox branch names and copy-pattern matching.

use sha1::{Digest, Sha1};

/// Max branch-slug length so branch names stay reasonable.
const MAX_SLUG_LENGTH: usize = 40;

/// A safe Git branch path component: lowercase, non-alphanumerics collapsed to
/// `-`, trimmed, length-capped; `run` when nothing usable remains.
pub fn slugify_branch_component(input: &str) -> String {
    let mut slug = String::new();
    for ch in input.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.truncate(MAX_SLUG_LENGTH);
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "run".to_owned()
    } else {
        slug.to_owned()
    }
}

/// `coc/<slug>-<8hex>`; the hex is the SHA-1 of `id`, so it is stable across retries.
pub fn build_worktree_branch(slug: &str, id: &str) -> String {
    let digest = Sha1::digest(id.as_bytes());
    let hex: String = digest[..4].iter().map(|byte| format!("{byte:02x}")).collect();
    format!("coc/{}-{hex}", slugify_branch_component(slug))
}

#[derive(Clone, Copy, PartialEq)]
enum Token {
    Unit(u16),
    AnyUnit,
    Segment,
    Deep,
}

fn is_js_space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}

fn is_line_terminator(unit: u16) -> bool {
    matches!(unit, 0x0a | 0x0d | 0x2028 | 0x2029)
}

fn tokenize(pattern: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut chars = pattern.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' if chars.peek() == Some(&'*') => {
                chars.next();
                tokens.push(Token::Deep);
            }
            '*' => tokens.push(Token::Segment),
            '?' => tokens.push(Token::AnyUnit),
            _ => {
                let mut buf = [0u16; 2];
                tokens.extend(ch.encode_utf16(&mut buf).iter().map(|unit| Token::Unit(*unit)));
            }
        }
    }
    tokens
}

fn matches_tokens(tokens: &[Token], text: &[u16]) -> bool {
    // reach[j]: the tokens consumed so far can match text[..j].
    let mut reach = vec![false; text.len() + 1];
    reach[0] = true;
    for token in tokens {
        let mut next = vec![false; text.len() + 1];
        match token {
            Token::Unit(unit) => {
                for j in 0..text.len() {
                    next[j + 1] = reach[j] && text[j] == *unit;
                }
            }
            Token::AnyUnit => {
                for j in 0..text.len() {
                    next[j + 1] = reach[j] && text[j] != u16::from(b'/');
                }
            }
            Token::Segment | Token::Deep => {
                let stops = |unit: u16| match token {
                    Token::Segment => unit == u16::from(b'/'),
                    _ => is_line_terminator(unit),
                };
                let mut open = false;
                for j in 0..=text.len() {
                    open |= reach[j];
                    next[j] = open;
                    if j < text.len() && stops(text[j]) {
                        open = false;
                    }
                }
            }
        }
        reach = next;
    }
    reach[text.len()]
}

/// Whether an ignored path (repo-relative, `/`-separated) matches a copy
/// pattern. `*` and `?` stay within one segment, `**` crosses them; a pattern
/// without `/` matches the last segment at any depth. Patterns that climb out
/// of the repo match nothing.
pub fn matches_copy_pattern(rel_path: &str, pattern: &str) -> bool {
    let mut clean = pattern.trim_matches(is_js_space).replace('\\', "/");
    while let Some(rest) = clean.strip_prefix("./") {
        clean = rest.to_owned();
    }
    let clean = clean.trim_matches('/');
    if clean.is_empty() || clean.split('/').any(|part| part == "..") {
        return false;
    }
    let target =
        if clean.contains('/') { rel_path } else { rel_path.rsplit('/').next().unwrap_or("") };
    let text: Vec<u16> = target.encode_utf16().collect();
    matches_tokens(&tokenize(clean), &text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_collapse_trim_and_cap() {
        assert_eq!(slugify_branch_component("  Fix: Login Bug!! "), "fix-login-bug");
        assert_eq!(slugify_branch_component(""), "run");
        assert_eq!(slugify_branch_component("!!!"), "run");
        assert_eq!(
            slugify_branch_component(&format!("{}-{}", "a".repeat(39), "b")),
            "a".repeat(39)
        );
        assert_eq!(slugify_branch_component(&"a".repeat(100)).len(), 40);
    }

    #[test]
    fn branch_hash_is_sha1_prefix_of_id() {
        assert_eq!(build_worktree_branch("Fix login", "abc"), "coc/fix-login-a9993e36");
        assert_eq!(build_worktree_branch("", "abc"), "coc/run-a9993e36");
    }

    #[test]
    fn copy_patterns_follow_segment_rules() {
        assert!(matches_copy_pattern("a/b/.env", ".env"));
        assert!(matches_copy_pattern("a/b/c.log", "*.log"));
        assert!(!matches_copy_pattern("a/b/c.log", "b/*.log"));
        assert!(matches_copy_pattern("a/b/c.log", "a/*/*.log"));
        assert!(matches_copy_pattern("a/b/c.log", "a/**"));
        assert!(matches_copy_pattern("a/b/c.log", "./a/**/c.log"));
        assert!(matches_copy_pattern("node_modules/x", "/node_modules/x/"));
        assert!(matches_copy_pattern("a.b", "a?b"));
        assert!(!matches_copy_pattern("a/b", "a?b"));
        assert!(!matches_copy_pattern("a(1)", "a1"));
        assert!(matches_copy_pattern("a(1)", "a(1)"));
        assert!(!matches_copy_pattern("a/b", "../a/b"));
        assert!(!matches_copy_pattern("a", "  "));
    }
}
