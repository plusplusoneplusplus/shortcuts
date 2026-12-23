//! A command's help text, laid out as commander's `Help.formatHelp` does.

use super::parser::{Command, Opt, OptionValue};
use super::{pad_end, units};

const DEFAULT_WIDTH: usize = 80;
/// A description narrower than this is not wrapped.
const MIN_WRAP: usize = 40;

const HELP_OPTION: Opt =
    Opt { flags: "-h, --help", description: "display help for command", default: None };

/// The help of the last command of `chain`, which starts with the program.
pub fn text(chain: &[&Command], width: Option<usize>) -> String {
    let width = width.unwrap_or(DEFAULT_WIDTH);
    let command = chain[chain.len() - 1];
    let argument = |argument: &super::parser::Arg| {
        (argument.name().to_owned(), argument.description.to_owned())
    };
    let arguments: Vec<_> = match command.arguments.iter().any(|a| !a.description.is_empty()) {
        true => command.arguments.iter().map(argument).collect(),
        false => Vec::new(),
    };
    let options: Vec<_> = command
        .options
        .iter()
        .chain([&HELP_OPTION])
        .map(|option| (option.flags.to_owned(), option_description(option)))
        .collect();
    let shown = command.commands.iter().filter(|command| !command.hidden);
    let mut commands: Vec<_> =
        shown.map(|command| (term(command), command.description.to_owned())).collect();
    if command.has_help_command() {
        commands.push(("help [command]".to_owned(), "display help for command".to_owned()));
    }

    let items = arguments.iter().chain(&options).chain(&commands);
    let term_width = items.map(|(term, _)| units(term)).max().unwrap_or(0);
    let mut lines = vec![format!("Usage: {}", usage(chain)), String::new()];
    if !command.description.is_empty() {
        lines.extend([wrap(command.description, width), String::new()]);
    }
    for (heading, items) in
        [("Arguments:", &arguments), ("Options:", &options), ("Commands:", &commands)]
    {
        if items.is_empty() {
            continue;
        }
        lines.push(heading.to_owned());
        lines.extend(items.iter().map(|(term, about)| item(term, about, term_width, width)));
        lines.push(String::new());
    }
    lines.join("\n")
}

/// `coc plugin|plugins [options] [command]`: only the command itself shows its alias.
fn usage(chain: &[&Command]) -> String {
    let (command, parents) = chain.split_last().expect("the program");
    let mut words: Vec<String> = parents.iter().map(|parent| parent.name.to_owned()).collect();
    words.push(name(command));
    words.push("[options]".to_owned());
    if !command.commands.is_empty() {
        words.push("[command]".to_owned());
    }
    words.extend(command.arguments.iter().map(|argument| argument.declared.to_owned()));
    words.join(" ")
}

fn name(command: &Command) -> String {
    let alias = command.alias.map(|alias| format!("|{alias}")).unwrap_or_default();
    format!("{}{alias}", command.name)
}

fn term(command: &Command) -> String {
    let mut term = name(command);
    if !command.options.is_empty() {
        term.push_str(" [options]");
    }
    for argument in &command.arguments {
        term.push(' ');
        term.push_str(argument.declared);
    }
    term
}

fn option_description(option: &Opt) -> String {
    let default = match &option.default {
        Some(OptionValue::Flag(on)) => on.to_string(),
        Some(OptionValue::Text(text)) => format!("\"{text}\""),
        None => return option.description.to_owned(),
    };
    format!("{} (default: {default})", option.description)
}

fn item(term: &str, description: &str, term_width: usize, width: usize) -> String {
    if description.is_empty() {
        return format!("  {term}");
    }
    let room = width.saturating_sub(term_width + 4);
    let indent = format!("\n{}", " ".repeat(term_width + 4));
    let about = wrap(description, room).replace('\n', &indent);
    format!("  {}  {about}", pad_end(term, term_width))
}

/// `boxWrap` for one line of text.
fn wrap(text: &str, width: usize) -> String {
    if width < MIN_WRAP {
        return text.to_owned();
    }
    let mut lines: Vec<String> = Vec::new();
    let mut line = String::new();
    // Each word keeps the spaces before it, unless it starts a line.
    let mut rest = text.trim_end();
    while !rest.is_empty() {
        let word_start = rest.len() - rest.trim_start().len();
        let end =
            rest[word_start..].find(char::is_whitespace).map_or(rest.len(), |at| word_start + at);
        let (chunk, more) = rest.split_at(end);
        if !line.is_empty() && units(&line) + units(chunk) > width {
            lines.push(std::mem::take(&mut line));
            line.push_str(chunk.trim_start());
        } else {
            line.push_str(chunk);
        }
        rest = more;
    }
    lines.push(line);
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_at_words_and_not_when_narrow() {
        let text = "one two three four five six seven eight nine ten eleven";
        assert_eq!(wrap(text, 40), "one two three four five six seven eight\nnine ten eleven");
        assert_eq!(wrap(text, 39), wrap(text, 1000));
    }
}
