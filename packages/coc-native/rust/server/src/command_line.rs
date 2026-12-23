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
//! In Rust: `coc skills` and `coc plugin`. The script never sends the others,
//! and there is no way back to the TypeScript command: one that is not here is
//! an error.

mod help;
mod parser;
mod plugins;
mod program;
mod skills;

use std::io::Write;

use parser::{Outcome, Parsed};

/// What the `coc` script knows about itself.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Place {
    /// forge's `resources/bundled-skills`.
    bundled_skills: String,
    version: String,
    /// Columns of the terminal; `None` when the stream is not one.
    stdout_columns: Option<usize>,
    stderr_columns: Option<usize>,
}

/// Whether coc-server was started as the `coc` command line.
pub fn is_command_line(first: Option<&std::ffi::OsStr>) -> bool {
    first.is_some_and(|first| first == "coc")
}

/// Run the command line after `coc-server coc` and answer its exit code.
pub fn run(args: impl Iterator<Item = std::ffi::OsString>) -> u8 {
    let args: Vec<String> = args.map(|arg| arg.to_string_lossy().into_owned()).collect();
    let (place, words) = match place(&args) {
        Ok(found) => found,
        Err(message) => {
            err(&format!("coc-server coc: {message}"));
            return 2;
        }
    };
    let program = program::program(&place.version);
    let widths = (place.stdout_columns, place.stderr_columns);
    match parser::parse(&program, words, widths) {
        Outcome::Ended { stdout, stderr, code } => {
            write(&mut std::io::stdout(), &stdout);
            write(&mut std::io::stderr(), &stderr);
            code
        }
        Outcome::Run(parsed) => dispatch(&parsed, &place),
    }
}

fn dispatch(parsed: &Parsed, place: &Place) -> u8 {
    match parsed.path.as_slice() {
        ["skills", command] => skills::run(command, parsed, &place.bundled_skills),
        ["plugin", command @ ..] => plugins::run(command, parsed),
        path => {
            err(&format!("Error: coc {} is not in coc-server yet", path.join(" ")));
            1
        }
    }
}

/// The leading `--name value` pairs up to `--`, and the `coc` arguments after it.
fn place(args: &[String]) -> Result<(Place, &[String]), String> {
    let mut place = Place::default();
    let mut rest = args;
    loop {
        match rest {
            [end, words @ ..] if end == "--" => return Ok((place, words)),
            [name, value, more @ ..] => {
                let columns = || value.parse().map_err(|_| format!("invalid {name}: {value}"));
                match name.as_str() {
                    "--bundled-skills" => place.bundled_skills.clone_from(value),
                    "--coc-version" => place.version.clone_from(value),
                    "--stdout-columns" => place.stdout_columns = Some(columns()?),
                    "--stderr-columns" => place.stderr_columns = Some(columns()?),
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

/// An error that left the command: `index.ts` prints it with its error mark.
fn thrown(message: &str) -> u8 {
    let mark = if cfg!(windows) { '×' } else { '✗' };
    err(&format!("\u{1b}[31m{mark}\u{1b}[0m {message}"));
    1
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
        let (place, rest) = place(&args).unwrap();
        assert_eq!((place.bundled_skills.as_str(), place.stderr_columns), ("/s", Some(90)));
        assert_eq!(rest, words(&["skills", "--x"]));
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        assert_eq!(place(&words(&["skills"])).unwrap_err(), "expected -- before the command");
        assert_eq!(place(&words(&["--x", "1", "--"])).unwrap_err(), "unknown option --x");
        assert!(place(&words(&["--stdout-columns", "wide", "--"])).is_err());
    }

    #[test]
    fn starts_only_for_the_coc_word() {
        assert!(is_command_line(Some("coc".as_ref())));
        assert!(!is_command_line(Some("--port".as_ref())));
        assert!(!is_command_line(None));
    }
}
