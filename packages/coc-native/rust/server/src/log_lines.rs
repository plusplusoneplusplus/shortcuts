//! Where this process's log lines go: to stderr, and to the recent lines that
//! `WatchLogs` shows ([`ServerLogs`]) when this process keeps those. Without a
//! Node server (`without_node`) also to `coc-service.ndjson` in the log folder.
//!
//! The file is the one Node writes (coc's `pino-setup.ts`), in the same form.
//! A line is plain text here, so its `[tag]` becomes the component, and one
//! that tells of a failure is a warning. `coc-native-core`'s lines come here
//! too ([`coc_base::lines`]).

use std::fs::OpenOptions;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use chrono::Utc;
use coc_api::v1::{LogEntry, LogLevel};
use coc_base::logging::{parse_pino_level, PinoConfig, PinoLayer};
use coc_native_core::ralph::json::Js;
use prost_types::Timestamp;
use tracing::dispatcher::{with_default, Dispatch};
use tracing_subscriber::layer::{Layer, SubscriberExt};

use crate::server_logs::ServerLogs;

/// The name of what the server logs, in the config file and as a file.
const STORE: &str = "coc-service";

/// `eprintln!` of the whole crate, in place of the standard one: the line also
/// goes to the log, once that is [`open`].
macro_rules! eprintln {
    ($($text:tt)*) => { ::coc_base::lines::line(&format!($($text)*)) };
}

/// What `coc serve` and the config file say about the log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogPlace {
    pub level: String,
    /// `None` when the config file turns the file off.
    pub file: Option<PathBuf>,
}

impl LogPlace {
    /// `level`: what the start asks for; `config`: the config file.
    pub fn of(level: Option<&str>, dir: PathBuf, config: &Js) -> Self {
        let logging = config.prop("logging");
        let own = logging.prop("stores").prop(STORE);
        let text = |value: Js| match value {
            Js::Str(text) if !text.is_empty() => Some(text),
            _ => None,
        };
        let level = text(own.prop("level")).or(level.map(str::to_owned));
        let keeps_file = own.prop("file") != Js::Bool(false);
        Self {
            level: level.or(text(logging.prop("level"))).unwrap_or_else(|| "info".into()),
            file: keeps_file.then(|| dir.join(format!("{STORE}.ndjson"))),
        }
    }
}

struct Log {
    file: Option<Dispatch>,
    recent: Option<ServerLogs>,
}

impl Log {
    fn open(place: &LogPlace, recent: Option<ServerLogs>) -> Result<Self, String> {
        let level = parse_pino_level(&place.level)
            .ok_or_else(|| format!("{} is not a log level", place.level))?;
        let open = |path: &PathBuf| {
            path.parent().map_or(Ok(()), std::fs::create_dir_all)?;
            OpenOptions::new().create(true).append(true).open(path)
        };
        let file = match &place.file {
            Some(path) => {
                let file = open(path)
                    .map_err(|error| format!("cannot open the log {}: {error}", path.display()))?;
                let config =
                    PinoConfig { writer: Arc::new(Mutex::new(file)), ..Default::default() };
                let layer = PinoLayer::new(config.binding("store", STORE)).with_filter(level);
                Some(Dispatch::new(tracing_subscriber::registry().with(layer)))
            }
            None => None,
        };
        Ok(Self { file, recent })
    }

    fn keep(&self, line: &str) {
        let (component, message) = split(line);
        let failure = tells_of_a_failure(message);
        if let Some(file) = &self.file {
            with_default(file, || match failure {
                true => tracing::warn!(component, "{message}"),
                false => tracing::info!(component, "{message}"),
            });
        }
        if let Some(recent) = &self.recent {
            let now = Utc::now();
            recent.append(vec![LogEntry {
                time: Some(Timestamp {
                    seconds: now.timestamp(),
                    nanos: now.timestamp_subsec_nanos() as i32,
                }),
                level: if failure { LogLevel::Warn } else { LogLevel::Info }.into(),
                component: component.unwrap_or_default().to_owned(),
                message: message.to_owned(),
                ..Default::default()
            }]);
        }
    }
}

static LOG: OnceLock<Log> = OnceLock::new();

/// Keep the lines from now on. Only for a process without a Node server, which
/// writes the same file otherwise.
pub fn open(place: &LogPlace, recent: Option<ServerLogs>) -> Result<(), String> {
    keep_in(Log::open(place, recent)?)
}

/// Show the lines from now on among the recent ones, beside those of the Node
/// server, which writes the file.
pub fn show(recent: ServerLogs) -> Result<(), String> {
    keep_in(Log { file: None, recent: Some(recent) })
}

fn keep_in(log: Log) -> Result<(), String> {
    LOG.set(log).map_err(|_| "the log is open already")?;
    coc_base::lines::keep_with(|line| {
        if let Some(log) = LOG.get() {
            log.keep(line);
        }
    });
    Ok(())
}

/// `[component] message`.
fn split(line: &str) -> (Option<&str>, &str) {
    let tagged = line.strip_prefix('[').and_then(|rest| rest.split_once("] "));
    tagged.map_or((None, line), |(tag, message)| (Some(tag), message))
}

fn tells_of_a_failure(message: &str) -> bool {
    let message = message.to_lowercase();
    ["cannot", "can't", "could not", "did not", "failed", "error", "lost"]
        .iter()
        .any(|word| message.contains(word))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn the_start_and_the_config_file_say_what_is_kept() {
        let config = |text: &str| Js::parse(text).unwrap();
        let file = Some(Path::new("logs").join("coc-service.ndjson"));
        let of = |level, text: &str| LogPlace::of(level, "logs".into(), &config(text));
        let place = |level: &str, file: &Option<PathBuf>| LogPlace {
            level: level.into(),
            file: file.clone(),
        };
        assert_eq!(of(None, "{}"), place("info", &file));
        assert_eq!(of(None, r#"{"logging":{"level":"error"}}"#), place("error", &file));
        assert_eq!(of(Some("debug"), r#"{"logging":{"level":"error"}}"#), place("debug", &file));
        let own = r#"{"logging":{"stores":{"coc-service":{"level":"warn","file":false}}}}"#;
        assert_eq!(of(Some("debug"), own), place("warn", &None));
    }

    #[test]
    fn a_line_is_kept_as_node_keeps_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join("coc-service.ndjson");
        let lines = |level: &str| {
            let place = LogPlace { level: level.into(), file: Some(path.clone()) };
            let log = Log::open(&place, None).unwrap();
            log.keep("[skills] installed grill-me");
            log.keep("cannot read it: \"no\"");
            let text = std::fs::read_to_string(&path).unwrap();
            std::fs::remove_file(&path).unwrap();
            let line = |line: &str| serde_json::from_str::<serde_json::Value>(line).unwrap();
            text.lines().map(line).collect::<Vec<_>>()
        };
        let all = lines("info");
        assert_eq!(all.len(), 2);
        assert_eq!((&all[0]["level"], &all[0]["store"]), (&30.into(), &STORE.into()));
        assert_eq!(
            (&all[0]["component"], &all[0]["msg"]),
            (&"skills".into(), &"installed grill-me".into())
        );
        assert_eq!(
            (&all[1]["level"], &all[1]["component"]),
            (&40.into(), &serde_json::Value::Null)
        );
        let warnings = lines("warn");
        assert_eq!((warnings.len(), &warnings[0]["msg"]), (1, &all[1]["msg"]));
        let wrong = Log::open(&LogPlace { level: "loud".into(), file: None }, None);
        assert_eq!(wrong.err().unwrap(), "loud is not a log level");
    }
}
