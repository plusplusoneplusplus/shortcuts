//! A disallow-list matcher for shell commands an agent is about to run.
//!
//! Ask mode auto-approves `Bash`, so the only thing between a model and
//! `rm -rf /` is a screen like this one. The matcher is deliberately a
//! *disallow* list: it has no model of what a safe command looks like, only a
//! small hardcoded set of shapes that are almost never what anyone meant. A
//! command matching nothing runs exactly as it does today.
//!
//! One command is split into segments, because `ls && rm -rf /` is two commands
//! and only the second one matters. Each rule then matches either a single
//! segment or the whole command: pipe-to-shell (`curl … | sh`) is dangerous
//! *because* of the pipe, so it is the one shape that has to see the text the
//! splitter took apart.
//!
//! ## Two splitters, one union
//!
//! The first splitter ignores quotes. It breaks at `;`, `|`, `&`, newlines and
//! carriage returns (`&&` and `||` are two breaks). Because every command rule
//! anchors at the start of a segment, `echo "rm -rf /"` does **not** match, but
//! `echo "hi; rm -rf /"` does and prompts. That is the intended trade, and it
//! is why an apostrophe in a comment or heredoc can never hide a command.
//!
//! The second is a careful scanner, not a shell parser. It adds the commands
//! the first one cannot see: `$(…)`, backticks, `<(…)`, `>(…)`, subshells,
//! groups, the keywords before a command (`then`, `do`, `!`, `time`) and quoted
//! scripts after a shell (`bash -c "dd …"`). A command is flagged if a piece
//! from either splitter matches, so the scanner can only add prompts. A false
//! prompt costs a click; a missed `rm -rf /` costs a machine.

mod layers;

pub use layers::{match_layers, shell_command_layers};

use std::sync::OnceLock;

use regex::Regex;

/// Whether a rule looks at one segment of a command or the whole thing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Scope {
    /// Matched against each segment the splitter produces.
    Segment,
    /// Matched against the raw command, before splitting. Only for shapes
    /// defined by an operator the splitter would otherwise consume.
    Whole,
}

/// One hardcoded rule: a stable id, the text shown to the user, and the shape.
struct Rule {
    id: &'static str,
    description: &'static str,
    scope: Scope,
    pattern: &'static str,
}

/// What a matched rule reports back.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DangerousCommandMatch {
    /// Stable rule identifier — what a session-wide approval remembers.
    pub rule_id: String,
    /// Human-readable reason, shown in the approval prompt.
    pub description: String,
    /// The segment that matched, or the whole command for a whole-command rule.
    pub matched_segment: String,
}

/// The built-in rule set (v1).
///
/// Every rule anchoring on a command name repeats the same prefix —
/// `^\s*(?:NAME=value\s+)*(?:sudo\s+(?:-flag\s+)*)?` — spelled out inline
/// rather than assembled, so each pattern reads as one regex. It is there so
/// that `sudo reboot` and `FOO=1 rm -rf /` are not free bypasses.
///
/// Deliberately excluded, because they are ordinary work in this repository and
/// prompting on them would only train the user to click through: destructive
/// git commands, recursive `chmod`/`chown`, bare `sudo`, `npm publish`,
/// `docker push`.
static RULES: &[Rule] = &[
    Rule {
        id: "rm-recursive-dangerous-target",
        description: "Recursive delete targeting the filesystem root, the home directory, or an absolute path",
        scope: Scope::Segment,
        // `rm`, a recursive flag anywhere among its flags, and a target that is
        // absolute or home-anchored. A relative target (`rm -rf ./build`,
        // `rm -rf node_modules`) is ordinary work and does not match.
        pattern: r#"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo\s+(?:-\S+\s+)*)?rm\s+(?:\S+\s+)*?(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(?:\s+\S+)*?\s+['"]?(?:/|~|\$\{?HOME\}?(?:[/\s'"]|$))"#,
    },
    Rule {
        id: "disk-destructive-tool",
        description: "Raw disk or filesystem tool that overwrites a device",
        scope: Scope::Segment,
        pattern: r"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo\s+(?:-\S+\s+)*)?(?:dd|mkfs(?:\.[A-Za-z0-9_-]+)?|fdisk|sfdisk|parted|wipefs)(?:\s|$)",
    },
    Rule {
        id: "device-write-redirect",
        description: "Redirection into a raw block device",
        scope: Scope::Segment,
        pattern: r#">\s*['"]?/dev/(?:sd|nvme|hd|vd|mmcblk)[a-z0-9]*"#,
    },
    Rule {
        id: "pipe-to-shell",
        description: "Downloaded script piped straight into a shell",
        scope: Scope::Whole,
        pattern: r"\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:\S*/)?(?:ba|z|k|da)?sh\b",
    },
    Rule {
        id: "host-lifecycle",
        description: "Shuts down or restarts the host",
        scope: Scope::Segment,
        pattern: r"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo\s+(?:-\S+\s+)*)?(?:shutdown|reboot|halt|poweroff|systemctl\s+(?:poweroff|reboot|halt))(?:\s|$)",
    },
    Rule {
        id: "kill-every-process",
        description: "Sends SIGKILL to every process the user owns",
        scope: Scope::Segment,
        pattern: r"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo\s+(?:-\S+\s+)*)?kill\s+(?:-9\s+-1|-1\s+-9|-KILL\s+-1|-s\s+(?:9|KILL)\s+-1)(?:\s|$)",
    },
];

fn compiled() -> &'static Vec<(&'static Rule, Regex)> {
    static COMPILED: OnceLock<Vec<(&'static Rule, Regex)>> = OnceLock::new();
    COMPILED.get_or_init(|| {
        RULES
            .iter()
            .map(|rule| {
                let regex = Regex::new(rule.pattern).unwrap_or_else(|e| {
                    panic!("built-in rule {} is not a valid regex: {e}", rule.id)
                });
                (rule, regex)
            })
            .collect()
    })
}

/// Words that run their quoted argument as a command line.
const SHELL_WORDS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "dash",
    "ksh",
    "ash",
    "eval",
    "su",
    "ssh",
    "xargs",
    "watch",
    "cmd",
    "powershell",
    "pwsh",
];

/// Words that may sit in front of a command without changing what runs.
const LEADING_KEYWORDS: &[&str] =
    &["if", "then", "else", "elif", "while", "until", "do", "!", "time", "{", "}"];

/// Split a command into the pieces a shell would run separately.
///
/// The pieces of the quote-blind splitter come first, then whatever the
/// scanner finds on top: substitutions, parentheses, quoted shell scripts. A
/// piece that starts with a keyword (`then`, `!`) also appears without it.
/// `&` is not a separator inside `>&`, `<&` and `&>`. Empty and repeated pieces
/// are dropped.
pub fn segments(command: &str) -> Vec<&str> {
    let mut found = Vec::new();
    split_blind(command, &mut found);
    scan(command, 0, false, &mut found);
    let mut out: Vec<&str> = Vec::new();
    for piece in found {
        let piece = piece.trim();
        for candidate in [Some(piece), strip_keywords(piece)].into_iter().flatten() {
            if !candidate.is_empty() && !out.contains(&candidate) {
                out.push(candidate);
            }
        }
    }
    out
}

/// Break at `;`, `|`, `&`, `\n` and `\r`, with no regard for quotes.
fn split_blind<'a>(text: &'a str, out: &mut Vec<&'a str>) {
    let bytes = text.as_bytes();
    let mut start = 0;
    for (i, &byte) in bytes.iter().enumerate() {
        let separator = match byte {
            b';' | b'|' | b'\n' | b'\r' => true,
            b'&' => {
                !(bytes.get(i + 1) == Some(&b'>') || (i > 0 && matches!(bytes[i - 1], b'>' | b'<')))
            }
            _ => false,
        };
        if separator {
            out.push(&text[start..i]);
            start = i + 1;
        }
    }
    out.push(&text[start..]);
}

fn strip_keywords(mut piece: &str) -> Option<&str> {
    loop {
        piece = piece.trim();
        let word_end = piece.find(char::is_whitespace).unwrap_or(piece.len());
        let word = &piece[..word_end];
        if !LEADING_KEYWORDS.contains(&word) {
            break;
        }
        piece = &piece[word_end..];
        if word == "time" {
            // `time -p dd …`
            while let Some(rest) = piece.trim_start().strip_prefix('-') {
                piece = rest.find(char::is_whitespace).map_or("", |i| &rest[i..]);
            }
        }
    }
    (!piece.is_empty()).then_some(piece)
}

fn is_shell_prefix(prefix: &str) -> bool {
    prefix.split_whitespace().any(|word| {
        let name = word.rsplit(['/', '\\']).next().unwrap_or(word).to_ascii_lowercase();
        let name = name.strip_suffix(".exe").unwrap_or(&name);
        SHELL_WORDS.contains(&name)
    })
}

/// Collect pieces from `text[from..]`. With `nested`, stop at the `)` that
/// closes a substitution and return the index after it.
fn scan<'a>(text: &'a str, from: usize, nested: bool, out: &mut Vec<&'a str>) -> usize {
    let bytes = text.as_bytes();
    let mut start = from;
    let mut i = from;
    // Cut the piece that runs up to `end`, then continue after `resume`.
    macro_rules! cut {
        ($end:expr, $resume:expr) => {{
            out.push(&text[start..$end]);
            i = $resume;
            start = i;
        }};
    }
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b';' | b'|' | b'\n' | b'\r' => cut!(i, i + 1),
            b'&' => {
                let redirect = bytes.get(i + 1) == Some(&b'>')
                    || (i > from && matches!(bytes[i - 1], b'>' | b'<'));
                if redirect {
                    i += 1;
                } else {
                    cut!(i, i + 1);
                }
            }
            b')' if nested => {
                out.push(&text[start..i]);
                return i + 1;
            }
            b')' => cut!(i, i + 1),
            b'(' => {
                let open =
                    if i > from && matches!(bytes[i - 1], b'$' | b'<' | b'>') { i - 1 } else { i };
                out.push(&text[start..open]);
                i = scan(text, i + 1, true, out);
                start = i;
            }
            b'`' => match find_backtick(bytes, i + 1) {
                Some(close) => {
                    out.push(&text[start..i]);
                    scan(&text[i + 1..close], 0, false, out);
                    i = close + 1;
                    start = i;
                }
                None => i += 1,
            },
            b'\'' => match bytes[i + 1..].iter().position(|&b| b == b'\'') {
                Some(len) => {
                    let close = i + 1 + len;
                    if is_shell_prefix(&text[start..i]) {
                        scan(&text[i + 1..close], 0, false, out);
                    }
                    i = close + 1;
                }
                None => i += 1,
            },
            b'"' => {
                let mut inner = Vec::new();
                match scan_double(text, i + 1, &mut inner) {
                    Some(close) => {
                        if is_shell_prefix(&text[start..i]) {
                            scan(&text[i + 1..close], 0, false, out);
                        }
                        out.extend(inner);
                        i = close + 1;
                    }
                    None => i += 1,
                }
            }
            _ => i += 1,
        }
    }
    out.push(&text[start.min(text.len())..]);
    text.len()
}

fn find_backtick(bytes: &[u8], mut i: usize) -> Option<usize> {
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'`' => return Some(i),
            _ => i += 1,
        }
    }
    None
}

/// Walk a double-quoted string from `from`, collecting the commands inside
/// `$(…)` and backticks. Returns the index of the closing quote.
fn scan_double<'a>(text: &'a str, from: usize, out: &mut Vec<&'a str>) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some(i),
            b'$' if bytes.get(i + 1) == Some(&b'(') => {
                i = scan(text, i + 2, true, out);
            }
            b'`' => {
                let close = find_backtick(bytes, i + 1)?;
                scan(&text[i + 1..close], 0, false, out);
                i = close + 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// Match one command against the built-in rule set.
///
/// Returns the first rule that matches, in declaration order, so the reported
/// reason is stable for a command that trips more than one rule.
pub fn match_command(command: &str) -> Option<DangerousCommandMatch> {
    let parts = segments(command);
    for (rule, regex) in compiled() {
        let hit = match rule.scope {
            Scope::Whole => regex.is_match(command).then(|| command.trim()),
            Scope::Segment => parts.iter().copied().find(|segment| regex.is_match(segment)),
        };
        if let Some(segment) = hit {
            return Some(DangerousCommandMatch {
                rule_id: rule.id.to_string(),
                description: rule.description.to_string(),
                matched_segment: segment.to_string(),
            });
        }
    }
    None
}

/// Every built-in rule id, in declaration order. Exists so a caller can pin the
/// set in a test rather than restating the ids.
pub fn rule_ids() -> Vec<&'static str> {
    RULES.iter().map(|rule| rule.id).collect()
}
