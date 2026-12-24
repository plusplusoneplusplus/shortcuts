//! The data folder and config file of a command: `data-dir.ts` and
//! `resolveServeConfigPath` of `packages/coc/src/config.ts`.

use std::path::Path;

use coc_native_core::config_file;
use coc_native_core::forge_skills::node_fs::{exists, node_error, read_text};
use coc_native_core::forge_skills::node_path::{join, resolve};
use coc_native_core::ralph::json::Js;

use super::console::Console;
use super::parser::Parsed;

/// Where the data is, and what the config file holds.
pub struct Place {
    pub data_dir: String,
    /// `undefined` for no file, and for one without settings.
    pub config: Js,
    pub config_file: String,
}

impl Place {
    pub fn of(parsed: &Parsed, console: Console) -> Result<Self, String> {
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let failed = |error: std::io::Error| error.to_string();
        let cwd = text(&std::env::current_dir().map_err(failed)?);
        let home = coc_base::paths::home_dir().map(|home| text(&home)).unwrap_or_default();
        let filled = |path: &&str| !path.is_empty();
        let env = std::env::var("COC_DATA_DIR").ok();
        let chosen = parsed.text("data-dir").filter(filled).or(env.as_deref().filter(filled));
        let path = |given: &str| match given.strip_prefix('~') {
            Some(rest) => join(&[&home, rest]),
            None => resolve(&cwd, &[given]),
        };
        // A chosen data folder has its own config file.
        let config_file = match parsed.text("config").filter(filled) {
            Some(file) => path(file),
            None => {
                let dir = chosen.map_or_else(|| join(&[&home, ".coc"]), path);
                join(&[&dir, "config.yaml"])
            }
        };
        let config = read(&config_file, console)?;
        let saved = match config.prop("serve").prop("dataDir") {
            Js::Str(dir) if !dir.is_empty() => Some(dir),
            _ => None,
        };
        let data_dir = path(chosen.or(saved.as_deref()).unwrap_or("~/.coc"));
        Ok(Self { data_dir, config, config_file })
    }

    /// The config file as it is now.
    pub fn read_again(&self, console: Console) -> Result<Js, String> {
        read(&self.config_file, console)
    }
}

fn read(file: &str, console: Console) -> Result<Js, String> {
    if !exists(file) {
        return Ok(Js::Undef);
    }
    let text = read_text(file).map_err(|error| node_error(&error, "open", Some(file), None))?;
    let read = config_file::parse(&text, file)?;
    if read.dropped_retired_routing {
        console.warning(&format!("Ignoring removed OpenCode provider routing in {file}. Save routing settings to remove it from the file."));
    }
    Ok(read.config.unwrap_or(Js::Undef))
}
