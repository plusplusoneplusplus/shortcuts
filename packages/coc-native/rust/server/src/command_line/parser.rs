//! commander 15's parsing for the commands `coc` declares: options anywhere,
//! `-abc` groups, `--name=value`, `--`, the help command and its messages.
//! Left out is what `coc` does not use (optional and variadic options,
//! choices, mandatory options, environment values).

use std::collections::HashMap;

use super::help;

/// An option's value: a flag's, or the text given to one that takes a value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OptionValue {
    Flag(bool),
    Text(String),
}

pub struct Opt {
    /// As declared: `-g, --global` or `--limit <n>`.
    pub flags: &'static str,
    pub description: &'static str,
    /// Shown in the help, and the value without the option.
    pub default: Option<OptionValue>,
}

impl Opt {
    pub fn short(&self) -> Option<&'static str> {
        self.words().find(|word| word.starts_with('-') && !word.starts_with("--"))
    }
    pub fn long(&self) -> Option<&'static str> {
        self.words().find(|word| word.starts_with("--"))
    }
    fn words(&self) -> impl Iterator<Item = &'static str> {
        self.flags.split([' ', ',']).filter(|word| !word.is_empty())
    }
    pub fn takes_value(&self) -> bool {
        self.flags.contains('<')
    }
    fn is(&self, arg: &str) -> bool {
        self.short() == Some(arg) || self.long() == Some(arg)
    }
    /// `--no-color` is the `color` option turned off.
    fn key(&self) -> (&'static str, bool) {
        let name = self.long().or(self.short()).unwrap_or_default().trim_start_matches('-');
        name.strip_prefix("no-").map_or((name, true), |name| (name, false))
    }
}

pub struct Arg {
    /// As declared: `<name>`, `[name]` or `[names...]`.
    pub declared: &'static str,
    pub description: &'static str,
}

impl Arg {
    pub fn name(&self) -> &'static str {
        self.declared.trim_matches(['<', '>', '[', ']']).trim_end_matches("...")
    }
    fn required(&self) -> bool {
        self.declared.starts_with('<')
    }
    fn variadic(&self) -> bool {
        self.declared.contains("...")
    }
}

#[derive(Default)]
pub struct Command {
    pub name: &'static str,
    pub alias: Option<&'static str>,
    pub description: &'static str,
    pub hidden: bool,
    /// The program's version, printed for `-V`.
    pub version: Option<String>,
    pub options: Vec<Opt>,
    pub arguments: Vec<Arg>,
    /// A command with subcommands runs nothing itself.
    pub commands: Vec<Command>,
}

impl Command {
    fn command(&self, name: &str) -> Option<&Command> {
        self.commands.iter().find(|command| command.name == name || command.alias == Some(name))
    }
    fn option(&self, arg: &str) -> Option<&Opt> {
        self.options.iter().find(|option| option.is(arg))
    }
    pub fn has_help_command(&self) -> bool {
        !self.commands.is_empty()
    }
}

/// A command to run, with its arguments and options.
#[derive(Debug, Default)]
pub struct Parsed {
    /// Names from below the program, never aliases.
    pub path: Vec<&'static str>,
    pub args: Vec<String>,
    options: HashMap<&'static str, OptionValue>,
}

impl Parsed {
    pub fn arg(&self, index: usize) -> Option<&str> {
        self.args.get(index).map(String::as_str)
    }
    pub fn text(&self, name: &str) -> Option<&str> {
        match self.options.get(name) {
            Some(OptionValue::Text(text)) => Some(text),
            _ => None,
        }
    }
    /// Whether `--no-<name>` was given.
    pub fn turned_off(&self, name: &str) -> bool {
        self.options.get(name) == Some(&OptionValue::Flag(false))
    }
    pub fn flag(&self, name: &str) -> bool {
        self.options.get(name) == Some(&OptionValue::Flag(true))
    }
}

#[derive(Debug)]
pub enum Outcome {
    Run(Parsed),
    /// Help, the version or a mistake: what to print and the exit code.
    Ended {
        stdout: String,
        stderr: String,
        code: u8,
    },
}

/// Parse the words after `coc`. The widths are the terminal's, for the help on
/// stdout and on stderr.
pub fn parse(
    program: &Command,
    words: &[String],
    widths: (Option<usize>, Option<usize>),
) -> Outcome {
    let mut at = Parser { chain: vec![program], options: HashMap::new(), widths };
    match at.command(Vec::new(), words.to_vec()) {
        Ok(args) => {
            let path = at.chain[1..].iter().map(|command| command.name).collect();
            Outcome::Run(Parsed { path, args, options: at.options })
        }
        Err(ended) => ended,
    }
}

struct Parser<'a> {
    /// The program, then each subcommand entered.
    chain: Vec<&'a Command>,
    options: HashMap<&'static str, OptionValue>,
    widths: (Option<usize>, Option<usize>),
}

type Ended<T> = Result<T, Outcome>;

fn printed(stdout: String) -> Outcome {
    Outcome::Ended { stdout, stderr: String::new(), code: 0 }
}

fn mistake(message: String) -> Outcome {
    Outcome::Ended { stdout: String::new(), stderr: format!("error: {message}\n"), code: 1 }
}

fn maybe_option(arg: &str) -> bool {
    arg.len() > 1 && arg.starts_with('-')
}

/// `/^-(\d+|\d*\.\d+)(e[+-]?\d+)?$/`
fn negative_number(arg: &str) -> bool {
    let Some(number) = arg.strip_prefix('-') else { return false };
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let some_digits = |text: &str| !text.is_empty() && digits(text);
    let (mantissa, exponent) =
        number.split_once('e').map_or((number, None), |(mantissa, rest)| (mantissa, Some(rest)));
    let mantissa_fits = match mantissa.split_once('.') {
        Some((whole, part)) => digits(whole) && some_digits(part),
        None => some_digits(mantissa),
    };
    mantissa_fits
        && exponent.is_none_or(|text| some_digits(text.strip_prefix(['+', '-']).unwrap_or(text)))
}

impl<'a> Parser<'a> {
    fn current(&self) -> &'a Command {
        self.chain[self.chain.len() - 1]
    }

    /// `_parseCommand`: the operands and unread words the parent left.
    fn command(&mut self, mut operands: Vec<String>, unread: Vec<String>) -> Ended<Vec<String>> {
        let command = self.current();
        for option in &command.options {
            if let Some(default) = &option.default {
                self.options.insert(option.key().0, default.clone());
            }
        }
        let (more, unknown) = self.options(unread)?;
        operands.extend(more);
        if let Some(first) = operands.first() {
            if let Some(sub) = command.command(first) {
                self.chain.push(sub);
                return self.command(operands.split_off(1), unknown);
            }
            if command.has_help_command() && first == "help" {
                return Err(self.help_command(operands.get(1)));
            }
        }
        if !command.commands.is_empty() && operands.is_empty() && unknown.is_empty() {
            return Err(self.help_as_error());
        }
        if unknown.iter().any(|arg| arg == "-h" || arg == "--help") {
            return Err(printed(help::text(&self.chain, self.widths.0)));
        }
        if !command.commands.is_empty() {
            if let Some(first) = operands.first() {
                return Err(self.unknown_command(first));
            }
        }
        if let Some(flag) = unknown.first() {
            return Err(self.unknown_option(flag));
        }
        self.check_arguments(&operands)?;
        Ok(operands)
    }

    /// `parseOptions`: the operands, and everything from the first unknown option on.
    fn options(&mut self, args: Vec<String>) -> Ended<(Vec<String>, Vec<String>)> {
        let command = self.current();
        let (mut operands, mut unknown) = (Vec::new(), Vec::new());
        let mut in_unknown = false;
        let mut args = args.into_iter();
        // The rest of a group of short options, like `-abc`.
        let mut group: Option<String> = None;
        while let Some(arg) = group.take().or_else(|| args.next()) {
            if arg == "--" {
                let dest = if in_unknown {
                    unknown.push(arg);
                    &mut unknown
                } else {
                    &mut operands
                };
                dest.extend(args);
                break;
            }
            if maybe_option(&arg) {
                if let Some(option) = command.option(&arg) {
                    let value = match option.takes_value() {
                        true => Some(args.next().ok_or_else(|| {
                            mistake(format!("option '{}' argument missing", option.flags))
                        })?),
                        false => None,
                    };
                    self.set(command, option, value)?;
                    continue;
                }
                if !arg.starts_with("--") {
                    let mut letters = arg.trim_start_matches('-').chars();
                    let first = letters.next().map(|letter| format!("-{letter}"));
                    let rest = letters.as_str();
                    let option = first.as_deref().and_then(|short| command.option(short));
                    if let (Some(option), false) = (option, rest.is_empty()) {
                        if option.takes_value() {
                            self.set(command, option, Some(rest.to_owned()))?;
                        } else {
                            self.set(command, option, None)?;
                            group = Some(format!("-{rest}"));
                        }
                        continue;
                    }
                } else if let Some((name, value)) = arg.split_once('=') {
                    let option = command.option(name).filter(|option| option.takes_value());
                    if let Some(option) = option {
                        self.set(command, option, Some(value.to_owned()))?;
                        continue;
                    }
                }
                in_unknown |= !(command.commands.is_empty() && negative_number(&arg));
            }
            if in_unknown { &mut unknown } else { &mut operands }.push(arg);
        }
        Ok((operands, unknown))
    }

    fn set(&mut self, command: &Command, option: &Opt, value: Option<String>) -> Ended<()> {
        if let (Some(version), Some("--version")) = (&command.version, option.long()) {
            return Err(printed(format!("{version}\n")));
        }
        let (name, on) = option.key();
        let value = value.map_or(OptionValue::Flag(on), OptionValue::Text);
        self.options.insert(name, value);
        Ok(())
    }

    fn check_arguments(&self, args: &[String]) -> Ended<()> {
        let command = self.current();
        let declared = &command.arguments;
        for (index, argument) in declared.iter().enumerate() {
            if argument.required() && args.get(index).is_none() {
                let name = argument.name();
                return Err(mistake(format!("missing required argument '{name}'")));
            }
        }
        if declared.last().is_some_and(Arg::variadic) || args.len() <= declared.len() {
            return Ok(());
        }
        let (expected, got, name) = (declared.len(), args.len(), command.name);
        let plural = if expected == 1 { "" } else { "s" };
        Err(mistake(format!(
            "too many arguments for '{name}'. Expected {expected} argument{plural} but got {got}: {}.",
            args.join(", ")
        )))
    }

    fn help_as_error(&self) -> Outcome {
        let stderr = help::text(&self.chain, self.widths.1);
        Outcome::Ended { stdout: String::new(), stderr, code: 1 }
    }

    /// `help [command]`; the help of an unknown command is this one's, as an error.
    fn help_command(&mut self, name: Option<&String>) -> Outcome {
        let Some(name) = name else {
            return printed(help::text(&self.chain, self.widths.0));
        };
        match self.current().command(name) {
            Some(sub) => {
                self.chain.push(sub);
                printed(help::text(&self.chain, self.widths.0))
            }
            None => self.help_as_error(),
        }
    }

    fn unknown_command(&self, name: &str) -> Outcome {
        let shown = self.current().commands.iter().filter(|command| !command.hidden);
        let mut names: Vec<&str> =
            shown.flat_map(|command| std::iter::once(command.name).chain(command.alias)).collect();
        names.push("help");
        mistake(format!("unknown command '{name}'{}", suggestion(name, &names)))
    }

    fn unknown_option(&self, flag: &str) -> Outcome {
        let mut hint = String::new();
        if flag.starts_with("--") {
            let own = |command: &&'a Command| {
                command.options.iter().filter_map(Opt::long).chain(["--help"]).collect::<Vec<_>>()
            };
            let known: Vec<&str> = self.chain.iter().rev().flat_map(own).collect();
            hint = suggestion(flag, &known);
        }
        mistake(format!("unknown option '{flag}'{hint}"))
    }
}

const MAX_DISTANCE: usize = 3;

/// `suggestSimilar`: a line that names the closest candidates, or nothing.
fn suggestion(word: &str, candidates: &[&str]) -> String {
    let dashes = if word.starts_with("--") { "--" } else { "" };
    let word: Vec<u16> = word[dashes.len()..].encode_utf16().collect();
    let mut similar: Vec<&str> = Vec::new();
    let mut best = MAX_DISTANCE;
    for candidate in candidates {
        let candidate = &candidate[dashes.len()..];
        let units: Vec<u16> = candidate.encode_utf16().collect();
        if units.len() <= 1 {
            continue;
        }
        let distance = edit_distance(&word, &units);
        let length = word.len().max(units.len());
        // More than 0.4 alike.
        if (length - distance.min(length)) * 10 <= length * 4 {
            continue;
        }
        if distance < best {
            best = distance;
            similar = vec![candidate];
        } else if distance == best && !similar.contains(&candidate) {
            similar.push(candidate);
        }
    }
    similar.sort_unstable();
    let named: Vec<String> = similar.iter().map(|name| format!("{dashes}{name}")).collect();
    match named.as_slice() {
        [] => String::new(),
        [one] => format!("\n(Did you mean {one}?)"),
        many => format!("\n(Did you mean one of {}?)", many.join(", ")),
    }
}

/// Edits between two words, a swap of neighbours being one.
fn edit_distance(a: &[u16], b: &[u16]) -> usize {
    if a.len().abs_diff(b.len()) > MAX_DISTANCE {
        return a.len().max(b.len());
    }
    let mut rows: Vec<Vec<usize>> = vec![(0..=b.len()).collect()];
    for i in 1..=a.len() {
        let mut row = vec![i];
        for j in 1..=b.len() {
            let changed = usize::from(a[i - 1] != b[j - 1]);
            let mut edits =
                (rows[i - 1][j] + 1).min(row[j - 1] + 1).min(rows[i - 1][j - 1] + changed);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                edits = edits.min(rows[i - 2][j - 2] + 1);
            }
            row.push(edits);
        }
        rows.push(row);
    }
    rows[a.len()][b.len()]
}

#[cfg(test)]
mod tests {
    use super::super::program::program;
    use super::*;

    fn parsed(line: &str) -> Outcome {
        let words: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
        parse(&program("1.2.3", false), &words, (None, None))
    }

    fn command(line: &str) -> Parsed {
        match parsed(line) {
            Outcome::Run(parsed) => parsed,
            other => panic!("{line}: {other:?}"),
        }
    }

    fn message(line: &str) -> String {
        match parsed(line) {
            Outcome::Ended { stderr, code: 1, .. } => stderr,
            other => panic!("{line}: {other:?}"),
        }
    }

    #[test]
    fn options_stand_anywhere_and_in_groups() {
        let line = command("skills install -gw /repo ./src --replace --select=a,b");
        assert_eq!(line.path, ["skills", "install"]);
        assert_eq!(line.args, ["./src"]);
        assert_eq!((line.text("workspace"), line.text("select")), (Some("/repo"), Some("a,b")));
        assert!(line.flag("global") && line.flag("replace"));
        assert_eq!(command("plugins uninstall x").path, ["plugin", "remove"]);
        assert_eq!(command("skills delete -- --odd").args, ["--odd"]);
    }

    #[test]
    fn a_missing_option_has_its_default() {
        let line = command("queue submit hi");
        assert_eq!((line.text("mode"), line.text("model")), (Some("autopilot"), None));
        assert!(!command("skills list").flag("global"));
    }

    #[test]
    fn mistakes_are_worded_like_commander() {
        assert_eq!(message("skills lst"), "error: unknown command 'lst'\n(Did you mean list?)\n");
        assert_eq!(
            message("skills list --gobal"),
            "error: unknown option '--gobal'\n(Did you mean --global?)\n"
        );
        assert_eq!(message("skills install"), "error: missing required argument 'source'\n");
        assert_eq!(
            message("skills list -w"),
            "error: option '-w, --workspace <path>' argument missing\n"
        );
        assert_eq!(
            message("skills delete a b"),
            "error: too many arguments for 'delete'. Expected 1 argument but got 2: a, b.\n"
        );
    }

    #[test]
    fn the_version_ends_any_command() {
        match parsed("skills list --version") {
            Outcome::Ended { stdout, code: 0, .. } => assert_eq!(stdout, "1.2.3\n"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_negative_number_is_an_argument() {
        for number in ["-1", "-.5", "-1.5e+3"] {
            assert!(negative_number(number), "{number}");
        }
        for other in ["-", "-1.", "-e3", "-1e", "-x", "1"] {
            assert!(!negative_number(other), "{other}");
        }
    }
}
