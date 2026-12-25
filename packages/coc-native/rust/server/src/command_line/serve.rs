//! `coc serve`: read its options and the config file's address as
//! `packages/coc/src/cli.ts` does, and run this binary's own server there with
//! the Node server behind it, which gets the other options.
//!
//! The `coc` script, if there is one, waits for this process and passes signals on
//! (`commands/serve-front.ts`). A server that ends before it was ready says why
//! and answers [`CANNOT_START`], which a service manager does not restart on.

use std::ffi::OsString;

use coc_native_core::ado::response::parse_int;
use coc_native_core::config_file;
use coc_native_core::ralph::json::Js;

use super::console::Console;
use super::parser::Parsed;
use super::place::Place;
use super::{err, Script};
use crate::cli;

/// `FRONT_CANNOT_START_EXIT` of `serve-front.ts`.
const CANNOT_START: u8 = 78;
const HINT: &str = "Rebuild it on this machine (`npm run build:native -w packages/coc-native`), or serve without it: set COC_SERVE_RUST_FRONT=0 and remove every COC_STORE_OWNER_* / COC_SERVICE_OWNER_* switch.";

/// Where the server listens, as the options, the config file and the defaults
/// say, in this order.
struct Address {
    host: String,
    port: f64,
}

pub fn run(words: &[String], parsed: &Parsed, script: &Script) -> u8 {
    // The script starts Node by itself then.
    if script.alone && std::env::var("COC_SERVE_RUST_FRONT").is_ok_and(|on| on.trim() == "0") {
        err("coc serve: COC_SERVE_RUST_FRONT is 0, but this coc is coc-server itself. Remove it.");
        return CANNOT_START;
    }
    let address = match address(parsed) {
        Ok(address) => address,
        Err(error) => return Console::COLORED.thrown(&error),
    };
    match serve(address, words, script) {
        Ok(code) => code,
        Err(reason) => {
            let hint = if script.alone { String::new() } else { format!(" {HINT}") };
            err(&format!("coc serve: coc-server can't start: {reason}.{hint}"));
            CANNOT_START
        }
    }
}

fn address(parsed: &Parsed) -> Result<Address, String> {
    let place = Place::of(parsed, Console::COLORED)?;
    let file = Some(&place.config).filter(|config| !config.is_nullish());
    let serve = config_file::merge(config_file::default_config(), file).prop("serve");
    Ok(Address {
        host: match (parsed.text("host"), serve.prop("host")) {
            (Some(host), _) => host.to_owned(),
            (None, Js::Str(host)) => host,
            _ => "127.0.0.1".into(),
        },
        port: match (parsed.text("port"), serve.prop("port")) {
            (Some(port), _) => parse_int(port),
            (None, Js::Num(port)) => port,
            _ => 4000.0,
        },
    })
}

/// Run the server until it ends; the error says why it never was ready.
fn serve(address: Address, words: &[String], script: &Script) -> Result<u8, String> {
    let Address { host, port } = address;
    if port.fract() != 0.0 || !(0.0..=65535.0).contains(&port) {
        return Err(format!("{port} is not a port"));
    }
    let mut options = cli::Options::new(|key| std::env::var_os(key));
    options.host = host;
    options.port = port as u16;
    options.extra = node_args(words);
    options.ready_file = script.ready_file.clone();
    // A server archive has no Node server.
    let entry = cli::entry(options.entry.clone());
    options.without_node |= entry.is_some_and(|entry| cli::is_without_script(&entry));
    // The script opens the page itself.
    options.open_page = script.alone && !words.iter().any(|word| word == "--no-open");
    if let Some(node) = &script.node {
        options.node = node.into();
    }
    if let Some(entry) = &script.entry {
        options.entry = Some(entry.into());
    }
    let ended = crate::run_to_end(options)?;
    // The server has said why already with this code.
    if ended.ready || ended.stopped || ended.code == i32::from(CANNOT_START) {
        return Ok(u8::try_from(ended.code).unwrap_or(1));
    }
    let binary = std::env::current_exe().unwrap_or_default();
    let code = ended.code;
    Err(format!("{} exited (code {code}) before the server was ready", binary.display()))
}

/// The words after `serve` but the address, which is this process's, and
/// `--no-open`, which the Node server always gets.
fn node_args(words: &[String]) -> Vec<OsString> {
    const ADDRESS: [&str; 4] = ["-p", "--port", "-H", "--host"];
    let mut kept = Vec::new();
    let mut words = words.iter().skip_while(|word| *word != "serve").skip(1);
    while let Some(word) = words.next() {
        let named = word.split_once('=').map_or(word.as_str(), |(name, _)| name);
        if ADDRESS.contains(&word.as_str()) {
            words.next();
        } else if word != "--no-open"
            && !ADDRESS.contains(&named)
            && !(word.len() > 2 && (word.starts_with("-p") || word.starts_with("-H")))
        {
            kept.push(word.into());
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_address_and_the_browser_from_the_node_server() {
        let words =
            "serve -p 1 --host=::1 -d /data --port 2 -H0.0.0.0 -p3 --no-open --mcp --theme=dark";
        let words: Vec<String> = words.split(' ').map(str::to_owned).collect();
        assert_eq!(node_args(&words), ["-d", "/data", "--mcp", "--theme=dark"].map(OsString::from));
    }
}
