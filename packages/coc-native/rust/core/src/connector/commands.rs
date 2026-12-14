//! The command grammar shared by the Teams and WhatsApp connectors.
//!
//! One spec table drives both the parser and the help text, so they cannot
//! drift. Rules:
//!
//! - Case-insensitive; the leading `/` is optional except for mode prefixes,
//!   whose free-text body would otherwise swallow ordinary messages.
//! - `/ask`, `/autopilot` and `/ralph` set chat mode; plain text leaves it
//!   unset (follow-ups keep the chat's current mode).
//! - Any other `/word` that is not a command is `invalid` (callers reply with
//!   "Unknown command" and the help). Bare `list|select|create` followed by a
//!   command noun (repo/agent/topic) but malformed is also `invalid`; other
//!   bare text is chat.
//! - `[chatid] message` targets an explicit chat; every mode prefix can
//!   precede `[chatid] message` to combine mode and target.
//! - `list topics <ref>` lists a remote repo's chats read-only; `<ref>` is an
//!   `n.m` number from `list remotes` or `name@server`. Bare `list topics`
//!   lists local repos together. A trailing `-v` on either form also shows
//!   topic ids.
//! - Platform-limited commands parse and show in help only when the caller
//!   names that platform, so no connector advertises a command it cannot
//!   handle.
//! - In a Teams channel bound to a fixed repo and Sentinel, repo and topic
//!   selection and `[chatid]` targets are `invalid`.
//!
//! The patterns are the TypeScript's `RegExp` sources, run by `regress` in
//! JavaScript's non-unicode mode over UTF-16 code units, so `\s`, `\b` and `.`
//! match exactly what the connectors matched before. The `i` flag is not
//! handed to `regress`, whose folding maps U+017F and U+212A onto ASCII `s`
//! and `k`; non-unicode JavaScript never folds a non-ASCII character onto
//! ASCII, so for these all-ASCII patterns `i` is ASCII case-insensitivity:
//! the subject is matched ASCII-lowercased and groups are read from the
//! original text.

use std::sync::OnceLock;

use regress::Regex;

use super::js;

/// A connector that limits which commands it parses and advertises.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Teams,
    WhatsApp,
}

impl Platform {
    /// `'teams'` or `'whatsapp'`; anything else is no platform.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "teams" => Some(Self::Teams),
            "whatsapp" => Some(Self::WhatsApp),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Teams => "teams",
            Self::WhatsApp => "whatsapp",
        }
    }
}

/// One control command: its grammar and its help entry.
#[derive(Debug)]
pub struct CommandSpec {
    /// The parsed command's `type`.
    pub kind: &'static str,
    pub group: &'static str,
    pub usage: &'static str,
    pub summary: &'static str,
    pub example: Option<&'static str>,
    /// Matched against the text after an optional leading `/`; group 1 is the
    /// argument, group 2 (`list-topics` only) the `-v` flag.
    pattern: &'static str,
    flags: &'static str,
    /// Only these connectors parse and advertise the command; all when unset.
    pub platforms: Option<&'static [Platform]>,
}

/// Every control command, in parse and help order.
pub const COMMAND_SPECS: &[CommandSpec] = &[
    CommandSpec {
        kind: "list-repos",
        group: "Repos",
        pattern: r"^list\s+(?:repos?|agents?)$",
        flags: "i",
        usage: "list repos",
        summary: "Show repos (alias: list agents)",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "select-repo",
        group: "Repos",
        pattern: r"^select\s+repos?\s+(.+)$",
        flags: "i",
        usage: "select repo <n|name|id>",
        summary: "Choose a repo; next message starts a new chat",
        example: Some("select repo 2"),
        platforms: None,
    },
    CommandSpec {
        kind: "list-remotes",
        group: "Repos",
        pattern: r"^list\s+remotes?$",
        flags: "i",
        usage: "list remotes",
        summary: "Show remote servers and repos",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "git-status",
        group: "Repos",
        pattern: r"^git\s+status$",
        flags: "i",
        usage: "git status",
        summary: "All accessible local repos: changes, conflicts, commits ahead (local tracking refs; no fetch)",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "list-topics",
        group: "Topics",
        pattern: r"^list\s+(?:chat\s+)?topics?(?:\s+(\d+\.\d+|[^\s@]+@[^\s@]+))?(\s+-v)?$",
        flags: "i",
        usage: "list topics [ref] [-v]",
        summary: "Local: all repos, last24hours, top5; -v adds ids. Remote ref: n.m or repo@server (read-only)",
        example: Some("list topics 1.2 -v"),
        platforms: None,
    },
    CommandSpec {
        kind: "create-topic",
        group: "Topics",
        pattern: r"^create\s+(?:chat\s+)?topic$",
        flags: "i",
        usage: "create topic",
        summary: "Next message starts a new chat",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "select-topic",
        group: "Topics",
        pattern: r"^select\s+(?:chat\s+)?topic\s+(.+)$",
        flags: "i",
        usage: "select topic <n|id>",
        summary: "Continue an existing chat",
        example: Some("select topic 1"),
        platforms: None,
    },
    CommandSpec {
        kind: "compact",
        group: "Topics",
        pattern: r"^compact(?:\s+(.+))?$",
        flags: "is",
        usage: "compact [instructions]",
        summary: "Summarize context: replied-to chat, else selected topic",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "help",
        group: "Tools",
        pattern: r"^help$",
        flags: "i",
        usage: "help",
        summary: "Show this help",
        example: None,
        platforms: None,
    },
    CommandSpec {
        kind: "quota",
        group: "Tools",
        pattern: r"^quota$",
        flags: "i",
        usage: "quota",
        summary: "Show AI provider quota",
        example: None,
        platforms: None,
    },
];

/// Mode prefixes and their help summaries. Names drive both parsing and help.
pub const MODE_SPECS: &[(&str, &str)] =
    &[("ask", "Read-only question"), ("autopilot", "Run a task"), ("ralph", "Work toward a goal")];

/// Commands a fixed Teams channel (one repo, one Sentinel) does not support.
const FIXED_TEAMS_CHANNEL_COMMANDS: &[&str] =
    &["list-repos", "select-repo", "list-remotes", "list-topics", "create-topic", "select-topic"];

const EXPLICIT_CHAT_PATTERN: &str = r"^\[([^\]]+)\]\s*(.+)$";
const COMMAND_LIKE_PATTERN: &str = r"^(?:list|select|create)\s+(?:repos?|agents?|remotes?|(?:chat\s+)?topics?)\b|^(?:list|select|create)$|^git\s+status\b";
const LEADING_TARGET_PATTERN: &str = r"^\[[^\]]+\]";

/// A compiled pattern and whether it was case-insensitive.
struct Pattern {
    regex: Regex,
    ascii_icase: bool,
}

struct Patterns {
    specs: Vec<Pattern>,
    mode: Pattern,
    explicit_chat: Pattern,
    command_like: Pattern,
    leading_target: Pattern,
}

fn compile(pattern: &str, flags: &str) -> Pattern {
    let ascii_icase = flags.contains('i');
    debug_assert!(!ascii_icase || !pattern.chars().any(|c| c.is_ascii_uppercase()));
    let flags: String = flags.chars().filter(|&f| f != 'i').collect();
    let regex =
        Regex::with_flags(pattern, flags.as_str()).expect("built-in command pattern compiles");
    Pattern { regex, ascii_icase }
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let modes: Vec<&str> = MODE_SPECS.iter().map(|(mode, _)| *mode).collect();
        Patterns {
            specs: COMMAND_SPECS.iter().map(|spec| compile(spec.pattern, spec.flags)).collect(),
            mode: compile(&format!(r"^/({})(?:\s+(.*))?$", modes.join("|")), "is"),
            explicit_chat: compile(EXPLICIT_CHAT_PATTERN, "s"),
            command_like: compile(COMMAND_LIKE_PATTERN, "i"),
            leading_target: compile(LEADING_TARGET_PATTERN, "s"),
        }
    })
}

/// A regex match over UTF-16 code units, as JavaScript's `exec` sees them.
struct Exec {
    units: Vec<u16>,
    groups: Vec<Option<std::ops::Range<usize>>>,
}

impl Exec {
    fn run(pattern: &Pattern, text: &str) -> Option<Self> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let groups = if pattern.ascii_icase {
            let folded: Vec<u16> = units
                .iter()
                .map(|&u| if (0x41..=0x5A).contains(&u) { u + 0x20 } else { u })
                .collect();
            pattern.regex.find_from_ucs2(&folded, 0).next()?.groups().collect()
        } else {
            pattern.regex.find_from_ucs2(&units, 0).next()?.groups().collect()
        };
        Some(Self { units, groups })
    }

    /// `match[index]`, or `None` for an unmatched group.
    fn group(&self, index: usize) -> Option<String> {
        let range = self.groups.get(index)?.clone()?;
        Some(String::from_utf16_lossy(&self.units[range]))
    }
}

fn test(pattern: &Pattern, text: &str) -> bool {
    Exec::run(pattern, text).is_some()
}

fn supports(spec: &CommandSpec, platform: Option<Platform>) -> bool {
    match spec.platforms {
        None => true,
        Some(platforms) => platform.is_some_and(|p| platforms.contains(&p)),
    }
}

fn is_fixed_teams_channel(platform: Option<Platform>, fixed_teams_channel: bool) -> bool {
    platform == Some(Platform::Teams) && fixed_teams_channel
}

/// One parsed message, flattened. Which optional fields apply depends on
/// `kind`: `chat_id` for `chat-explicit`, `mode` for `chat`/`chat-explicit`
/// (unset keeps the chat's current mode), `verbose` for `list-topics`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCommand {
    pub kind: String,
    pub args: String,
    pub chat_id: Option<String>,
    pub mode: Option<String>,
    pub verbose: Option<bool>,
}

impl ParsedCommand {
    fn simple(kind: &str, args: impl Into<String>) -> Self {
        Self { kind: kind.into(), args: args.into(), chat_id: None, mode: None, verbose: None }
    }

    fn invalid(value: &str) -> Self {
        Self::simple("invalid", value)
    }

    /// Whether this is a control command rather than chat text or `invalid`.
    pub fn is_control(&self) -> bool {
        !matches!(self.kind.as_str(), "chat" | "chat-explicit" | "invalid")
    }
}

fn parse_chat(text: &str, mode: Option<String>) -> ParsedCommand {
    if let Some(explicit) = Exec::run(&patterns().explicit_chat, text) {
        let chat_id = explicit.group(1).unwrap_or_default();
        let args = explicit.group(2).unwrap_or_default();
        return ParsedCommand {
            kind: "chat-explicit".into(),
            args: js::trim(&args).into(),
            chat_id: Some(js::trim(&chat_id).into()),
            mode,
            verbose: None,
        };
    }
    ParsedCommand { kind: "chat".into(), args: text.into(), chat_id: None, mode, verbose: None }
}

/// Parse one inbound message. `platform` enables that connector's
/// platform-limited commands; `fixed_teams_channel` applies only with
/// [`Platform::Teams`].
pub fn parse_command(
    text: &str,
    platform: Option<Platform>,
    fixed_teams_channel: bool,
) -> ParsedCommand {
    let p = patterns();
    let value = js::trim(text);
    let body = js::trim(value.strip_prefix('/').unwrap_or(value));
    let fixed_channel = is_fixed_teams_channel(platform, fixed_teams_channel);
    for (spec, regex) in COMMAND_SPECS.iter().zip(&p.specs) {
        if !supports(spec, platform) {
            continue;
        }
        let Some(found) = Exec::run(regex, body) else { continue };
        if fixed_channel && FIXED_TEAMS_CHANNEL_COMMANDS.contains(&spec.kind) {
            return ParsedCommand::invalid(value);
        }
        let args = found.group(1).map(|arg| js::trim(&arg).to_string()).unwrap_or_default();
        let mut command = ParsedCommand::simple(spec.kind, args);
        if spec.kind == "list-topics" {
            // `(\s+-v)` is never empty when it participates.
            command.verbose = Some(found.group(2).is_some());
        }
        return command;
    }
    if let Some(found) = Exec::run(&p.mode, value) {
        let message = found.group(2).map(|m| js::trim(&m).to_string()).unwrap_or_default();
        let mode = found.group(1).unwrap_or_default().to_ascii_lowercase();
        // An empty body stays a chat so callers can ask for the message.
        if fixed_channel && test(&p.leading_target, &message) {
            return ParsedCommand::invalid(value);
        }
        if message.is_empty() {
            return ParsedCommand {
                kind: "chat".into(),
                args: String::new(),
                chat_id: None,
                mode: Some(mode),
                verbose: None,
            };
        }
        return parse_chat(&message, Some(mode));
    }
    if value.starts_with('/') || test(&p.command_like, body) {
        return ParsedCommand::invalid(value);
    }
    if fixed_channel && test(&p.leading_target, value) {
        return ParsedCommand::invalid(value);
    }
    parse_chat(value, None)
}

/// How a help segment is styled by the caller's formatter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HelpStyle {
    /// Literal layout text; never passed to a formatter.
    Text,
    /// User-facing prose: `escape`, else as is.
    Escape,
    /// A heading: `strong`, else (see [`HelpSegment::escape_fallback`]).
    Strong,
    /// A command or example: `code`, else (see [`HelpSegment::escape_fallback`]).
    Code,
}

impl HelpStyle {
    pub fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Escape => "escape",
            Self::Strong => "strong",
            Self::Code => "code",
        }
    }
}

/// One run of help text. Concatenating every segment, each passed through
/// its formatter, gives the help.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HelpSegment {
    pub style: HelpStyle,
    pub text: String,
    /// For `Strong`/`Code` without that formatter: use `escape` (the grouped
    /// command layout) rather than the text as is (the help's own headings).
    pub escape_fallback: bool,
}

/// One entry of the grouped command layout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HelpCommand {
    pub group: String,
    pub usage: String,
    pub summary: String,
    /// Shown as `Example: …` when present and non-empty.
    pub example: Option<String>,
}

#[derive(Default)]
struct Segments(Vec<HelpSegment>);

impl Segments {
    fn push(&mut self, style: HelpStyle, text: &str, escape_fallback: bool) {
        if style == HelpStyle::Text {
            if text.is_empty() {
                return;
            }
            if let Some(last) = self.0.last_mut().filter(|s| s.style == HelpStyle::Text) {
                last.text.push_str(text);
                return;
            }
        }
        self.0.push(HelpSegment { style, text: text.into(), escape_fallback });
    }

    fn text(&mut self, text: &str) {
        self.push(HelpStyle::Text, text, false);
    }
}

/// Groups in first-seen order, entries under their group, blank lines between.
fn push_commands(out: &mut Segments, commands: &[HelpCommand]) {
    let mut groups: Vec<&str> = Vec::new();
    for command in commands {
        if !groups.contains(&command.group.as_str()) {
            groups.push(&command.group);
        }
    }
    for (index, group) in groups.iter().enumerate() {
        if index > 0 {
            out.text("\n\n");
        }
        out.push(HelpStyle::Strong, group, true);
        for command in commands.iter().filter(|c| c.group == *group) {
            out.text("\n\n");
            out.push(HelpStyle::Code, &command.usage, true);
            out.text("\n");
            out.push(HelpStyle::Escape, &command.summary, false);
            if let Some(example) = command.example.as_deref().filter(|e| !e.is_empty()) {
                out.text("\nExample: ");
                out.push(HelpStyle::Code, example, true);
            }
        }
    }
}

/// The grouped layout for consumers with their own command grammar.
pub fn help_command_segments(commands: &[HelpCommand]) -> Vec<HelpSegment> {
    let mut out = Segments::default();
    push_commands(&mut out, commands);
    out.0
}

/// The connectors' help. Teams supplies Markdown styling, WhatsApp bold
/// headings; `platform` adds that connector's platform-limited commands.
pub fn help_segments(platform: Option<Platform>, fixed_teams_channel: bool) -> Vec<HelpSegment> {
    use HelpStyle::{Code, Escape, Strong};
    let fixed_channel = is_fixed_teams_channel(platform, fixed_teams_channel);
    let mut out = Segments::default();
    out.push(Strong, "CoC help", false);
    out.text("\nCommands ignore case; leading / is optional.\n<...> required · [...] optional");
    if !fixed_channel {
        out.text(" · n = list number");
    }
    out.text("\n\n");
    let commands: Vec<HelpCommand> = COMMAND_SPECS
        .iter()
        .filter(|spec| {
            supports(spec, platform)
                && (!fixed_channel || !FIXED_TEAMS_CHANNEL_COMMANDS.contains(&spec.kind))
        })
        .map(|spec| HelpCommand {
            group: spec.group.into(),
            usage: spec.usage.into(),
            summary: spec.summary.into(),
            example: spec.example.map(Into::into),
        })
        .collect();
    push_commands(&mut out, &commands);
    out.text("\n\n");
    out.push(Strong, "Chat", false);
    if fixed_channel {
        out.text("\nSend plain text to the Sentinel bound to this Teams channel.\n");
        out.push(Code, "/binding show", false);
        out.text(" — Show the channel binding.\n");
        out.push(Code, "/binding set <workspace-id> <sentinel-id>", false);
        out.text(" — Bind this channel (connected account only).");
    } else {
        out.text("\nSend plain text to continue the selected chat in its current mode.\nWithout a topic, a new chat starts.\n");
        out.push(Code, "[chatid] <message>", false);
        out.text("\nSend to a specific chat.");
    }
    out.text("\n\n");
    out.push(Strong, "Modes (/ required)", false);
    for (mode, summary) in MODE_SPECS {
        out.text("\n");
        out.push(Code, &format!("/{mode} <message>"), false);
        out.text(" — ");
        out.push(Escape, summary, false);
    }
    out.text(if fixed_channel {
        "\nSet the mode for this message.\nExample: "
    } else {
        "\nSet the mode for this message; prefixes can also target a chat.\nExample: "
    });
    out.push(
        Code,
        if fixed_channel { "/ask What changed?" } else { "/ask [chatid] What changed?" },
        false,
    );
    out.text("\n\nUnknown /commands reply with this help.");
    out.0
}

/// Apply formatters to segments, as the TypeScript wrapper does with the
/// caller's `strong`/`code`/`escape` functions. `None` is an absent formatter.
pub fn render_help(
    segments: &[HelpSegment],
    strong: Option<&dyn Fn(&str) -> String>,
    code: Option<&dyn Fn(&str) -> String>,
    escape: Option<&dyn Fn(&str) -> String>,
) -> String {
    let apply = |f: Option<&dyn Fn(&str) -> String>, text: &str| {
        f.map_or_else(|| text.to_string(), |f| f(text))
    };
    segments
        .iter()
        .map(|segment| {
            let own = match segment.style {
                HelpStyle::Text => return segment.text.clone(),
                HelpStyle::Escape => return apply(escape, &segment.text),
                HelpStyle::Strong => strong,
                HelpStyle::Code => code,
            };
            match own {
                Some(f) => f(&segment.text),
                None if segment.escape_fallback => apply(escape, &segment.text),
                None => segment.text.clone(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> ParsedCommand {
        parse_command(text, None, false)
    }

    #[test]
    fn parses_control_commands_case_insensitively() {
        assert_eq!(parse("/LIST Repo"), ParsedCommand::simple("list-repos", ""));
        let topics = parse("/List Chat Topics  -V");
        assert_eq!(topics.kind, "list-topics");
        assert_eq!(topics.verbose, Some(true));
        assert_eq!(parse("/compact  keep\nthis ").args, "keep\nthis");
    }

    #[test]
    fn keeps_javascript_case_folding_and_whitespace() {
        // Non-unicode `i` never folds U+017F (long s) onto ASCII `s`.
        assert_eq!(parse("ſelect repo 1").kind, "chat");
        assert_eq!(parse("git \u{17F}tatus").kind, "chat");
        // U+FEFF is JavaScript whitespace; U+0085 is not.
        assert_eq!(parse("\u{FEFF}help\u{FEFF}").kind, "help");
        assert_eq!(parse("help\u{85}").kind, "chat");
        // `.` stops at U+2028.
        assert_eq!(parse("select repo a\u{2028}b").kind, "invalid");
    }

    #[test]
    fn modes_and_targets() {
        let command = parse("/AUTOPILOT [abc] go");
        assert_eq!(command.kind, "chat-explicit");
        assert_eq!(command.chat_id.as_deref(), Some("abc"));
        assert_eq!(command.mode.as_deref(), Some("autopilot"));
        assert_eq!(parse("/asking").kind, "invalid");
        assert_eq!(parse_command("[a] hi", Some(Platform::Teams), true).kind, "invalid");
        assert_eq!(parse_command("[a] hi", Some(Platform::WhatsApp), true).kind, "chat-explicit");
    }

    #[test]
    fn help_renders_without_formatters() {
        let help = render_help(&help_segments(None, false), None, None, None);
        assert!(help.starts_with("CoC help\n"));
        assert!(help.contains("\n\nRepos\n\nlist repos\nShow repos (alias: list agents)"));
        assert!(help.ends_with("Unknown /commands reply with this help."));
    }
}
