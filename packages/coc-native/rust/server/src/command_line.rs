//! The `coc` commands answered here: `coc-server coc <where it runs> -- <args>`.
//!
//! The `coc` script (`packages/coc/src/commands/rust-cli.ts`) starts this
//! instead of its own command while `COC_CLI_OWNER=server`, and names what it
//! knows about itself first: the bundled skills folder, CoC's version and the
//! widths of its terminal. Commands, options, help and errors are the ones of
//! `coc`'s `cli.ts` ([`program`]), parsed as commander parses them ([`parser`]);
//! a command prints what the TypeScript one prints, on the same stream, and
//! ends with the same exit code.
//!
//! Started as `coc`, or with nothing before `--`, there is no script and
//! coc-server finds these by itself ([`alone`]).
//!
//! There is no way back to the TypeScript command. The script sends `coc serve`
//! too.

mod admin;
mod alone;
mod api;
mod console;
mod git_credential;
mod help;
mod move_db;
mod parser;
mod place;
mod plugins;
mod program;
mod queue;
mod serve;
mod skills;
mod update;

use std::io::Write;
use std::path::PathBuf;

use coc_native_core::ralph::json::Js;

pub use alone::is_coc;
use parser::Outcome;
pub use parser::Parsed;

/// What the `coc` script knows about itself, or coc-server found without it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Script {
    /// forge's `resources/bundled-skills`.
    bundled_skills: String,
    version: String,
    /// Columns of the terminal; `None` when the stream is not one.
    stdout_columns: Option<usize>,
    stderr_columns: Option<usize>,
    /// The Node that runs the script, and the script: what `coc serve` starts.
    node: Option<String>,
    entry: Option<String>,
    /// Made once `coc serve` answers, for the script.
    ready_file: Option<PathBuf>,
    /// No script waits for this process: it is the `coc` command itself.
    alone: bool,
    /// It is in a server archive (`cli::is_without_script`).
    archive: bool,
}

/// Whether coc-server was started as the `coc` command line.
pub fn is_command_line(first: Option<&std::ffi::OsStr>) -> bool {
    first.is_some_and(|first| first == "coc")
}

/// Run the command line after `coc-server coc` and answer its exit code.
pub fn run(args: impl Iterator<Item = std::ffi::OsString>) -> u8 {
    let args: Vec<String> = args.map(|arg| arg.to_string_lossy().into_owned()).collect();
    match script(&args) {
        Ok((script, words)) if script == Script::default() => run_alone(words),
        Ok((script, words)) => run_words(&script, words),
        Err(message) => {
            err(&format!("coc-server coc: {message}"));
            2
        }
    }
}

/// Run `coc <words>` with no script around it, and answer its exit code.
pub fn run_alone(words: &[String]) -> u8 {
    match alone::script() {
        Ok(script) => run_words(&script, words),
        Err(message) => {
            err(&format!("coc: {message}"));
            2
        }
    }
}

fn run_words(script: &Script, words: &[String]) -> u8 {
    let program = program::program(&script.version, script.archive);
    let widths = (script.stdout_columns, script.stderr_columns);
    match parser::parse(&program, words, widths) {
        Outcome::Ended { stdout, stderr, code } => {
            write(&mut std::io::stdout(), &stdout);
            write(&mut std::io::stderr(), &stderr);
            code
        }
        Outcome::Run(parsed) => dispatch(&parsed, words, script),
    }
}

fn dispatch(parsed: &Parsed, words: &[String], script: &Script) -> u8 {
    match parsed.path.as_slice() {
        ["serve"] => serve::run(words, parsed, script),
        ["skills", command] => skills::run(command, parsed, &script.bundled_skills),
        ["plugin", command @ ..] => plugins::run(command, parsed),
        ["queue", command] => queue::run(command, parsed),
        ["admin", command] => admin::run(command, parsed),
        ["update"] => update::run(parsed),
        ["git-credential"] => git_credential::run(parsed),
        path => {
            err(&format!("Error: coc {} is not in coc-server yet", path.join(" ")));
            1
        }
    }
}

/// What a `coc serve` command line says.
pub struct ServePlace {
    pub data_dir: String,
    pub config_file: String,
    /// The config file's content.
    pub config: Js,
    pub options: Parsed,
}

/// Read `words`, a `coc serve` command line.
pub fn serve_place(words: &[String]) -> Result<ServePlace, String> {
    let program = program::program("", false);
    match parser::parse(&program, words, (None, None)) {
        Outcome::Run(parsed) => {
            let place::Place { data_dir, config_file, config } =
                place::Place::of(&parsed, console::Console::COLORED)?;
            Ok(ServePlace { data_dir, config_file, config, options: parsed })
        }
        Outcome::Ended { stderr, .. } => Err(stderr.trim_end().to_owned()),
    }
}

/// The leading `--name value` pairs up to `--`, and the `coc` arguments after it.
fn script(args: &[String]) -> Result<(Script, &[String]), String> {
    let mut script = Script::default();
    let mut rest = args;
    loop {
        match rest {
            [end, words @ ..] if end == "--" => return Ok((script, words)),
            [name, value, more @ ..] => {
                let columns = || value.parse().map_err(|_| format!("invalid {name}: {value}"));
                match name.as_str() {
                    "--bundled-skills" => script.bundled_skills.clone_from(value),
                    "--coc-version" => script.version.clone_from(value),
                    "--stdout-columns" => script.stdout_columns = Some(columns()?),
                    "--stderr-columns" => script.stderr_columns = Some(columns()?),
                    "--node" => script.node = Some(value.clone()),
                    "--entry" => script.entry = Some(value.clone()),
                    "--ready-file" => script.ready_file = Some(value.into()),
                    _ => return Err(format!("unknown option {name}")),
                }
                rest = more;
            }
            _ => return Err("expected -- before the command".into()),
        }
    }
}

// ── Printing ────────────────────────────────────────────────────────────────

/// A closed pipe ends the output, not the command.
fn write(stream: &mut impl Write, text: &str) {
    let _ = stream.write_all(text.as_bytes()).and_then(|()| stream.flush());
}

/// `console.log`.
fn out(line: &str) {
    write(&mut std::io::stdout().lock(), &format!("{line}\n"));
}

/// `console.error`.
fn err(line: &str) {
    write(&mut std::io::stderr().lock(), &format!("{line}\n"));
}

/// `text.padEnd(width)`, counting UTF-16 units.
fn pad_end(text: &str, width: usize) -> String {
    format!("{text}{}", " ".repeat(width.saturating_sub(units(text))))
}

/// `text.length`.
fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_owned()).collect()
    }

    #[test]
    fn reads_where_it_runs_before_the_command() {
        let args =
            words(&["--bundled-skills", "/s", "--stderr-columns", "90", "--", "skills", "--x"]);
        let (script, rest) = script(&args).unwrap();
        assert_eq!((script.bundled_skills.as_str(), script.stderr_columns), ("/s", Some(90)));
        assert_eq!(rest, words(&["skills", "--x"]));
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        assert_eq!(script(&words(&["skills"])).unwrap_err(), "expected -- before the command");
        assert_eq!(script(&words(&["--x", "1", "--"])).unwrap_err(), "unknown option --x");
        assert!(script(&words(&["--stdout-columns", "wide", "--"])).is_err());
    }

    #[test]
    fn starts_only_for_the_coc_word() {
        assert!(is_command_line(Some("coc".as_ref())));
        assert!(!is_command_line(Some("--port".as_ref())));
        assert!(!is_command_line(None));
    }
}
