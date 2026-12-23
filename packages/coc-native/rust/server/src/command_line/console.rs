//! The lines a command tells the person on stderr, as `packages/coc/src/logger.ts`
//! writes them, and what it asks them.

use std::io::{BufRead, Write};

use super::parser::Parsed;
use super::{err, write};

const fn mark(unix: &'static str, windows: &'static str) -> &'static str {
    if cfg!(windows) {
        windows
    } else {
        unix
    }
}

/// How a command writes: with colors or without.
#[derive(Clone, Copy, Debug)]
pub struct Console {
    colors: bool,
}

impl Console {
    /// Before a command has read its options.
    pub const COLORED: Self = Self { colors: true };

    /// No colors with `--no-color` or `NO_COLOR`, an empty one included.
    pub fn of(parsed: &Parsed) -> Self {
        Self { colors: !parsed.turned_off("color") && std::env::var_os("NO_COLOR").is_none() }
    }

    fn paint(self, code: &str, text: &str) -> String {
        if self.colors {
            format!("\u{1b}[{code}m{text}\u{1b}[0m")
        } else {
            text.to_owned()
        }
    }
    pub fn red(self, text: &str) -> String {
        self.paint("31", text)
    }
    pub fn yellow(self, text: &str) -> String {
        self.paint("33", text)
    }
    pub fn cyan(self, text: &str) -> String {
        self.paint("36", text)
    }
    pub fn bold(self, text: &str) -> String {
        self.paint("1", text)
    }
    pub fn dim(self, text: &str) -> String {
        self.paint("2", text)
    }

    pub fn success(self, message: &str) {
        err(&format!("{} {message}", self.paint("32", mark("✓", "√"))));
    }
    pub fn error(self, message: &str) {
        err(&format!("{} {message}", self.red(mark("✗", "×"))));
    }
    pub fn warning(self, message: &str) {
        err(&format!("{} {message}", self.yellow(mark("⚠", "‼"))));
    }
    pub fn info(self, message: &str) {
        err(&format!("{} {message}", self.paint("34", mark("ℹ", "i"))));
    }

    /// An error that left the command: `index.ts` prints it.
    pub fn thrown(self, message: &str) -> u8 {
        self.error(message);
        1
    }
}

/// Ask on stderr for one line of stdin; empty when stdin has ended.
pub fn ask(question: &str) -> std::io::Result<String> {
    write(&mut std::io::stderr(), question);
    let mut line = Vec::new();
    std::io::stdin().lock().read_until(b'\n', &mut line)?;
    std::io::stderr().flush()?;
    let line = String::from_utf8_lossy(&line);
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}
