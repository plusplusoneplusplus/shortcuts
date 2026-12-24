//! The live config of this server: what the config file resolved to when it was
//! last taken up, where each setting came from, and a revision that goes up
//! with every save. This front holds it while it owns the `settings` store.
//!
//! Node opens it as it starts (`open-config`), naming the file, and tells the
//! address it listens on (`set-address`). Both processes save through
//! [`LiveConfig::update`], Node with `update-config`. Node keeps a copy, since
//! most of it reads settings without waiting: each answer here, and the
//! `config-saved` event after a save of this process, carries the whole
//! snapshot, and Node passes over one older than its own
//! (coc's `config/front-runtime-config.ts`).
//!
//! An edit of the file by hand is taken up with the next save.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::config_file::{self, Effect};
use coc_native_core::forge_skills::node_fs::{exists, read_text};
use coc_native_core::ralph::json::Js;
use coc_native_core::settings_files;
use serde_json::Value;
use tokio::sync::watch;

use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::stores::blocking;

/// The source of a setting that names what this server really does, not what
/// the file says: the address it listens on.
pub const RUNTIME: &str = "runtime";

#[derive(Clone, Debug)]
pub struct Snapshot {
    pub config: Js,
    /// `default`, `file` or [`RUNTIME`], by setting.
    pub sources: Vec<(&'static str, &'static str)>,
    pub revision: i64,
}

impl Snapshot {
    /// What `file`, the config file's content, resolves to.
    pub fn of(file: Option<&Js>, revision: i64) -> Self {
        let sources = config_file::sources(file).into_iter();
        Self {
            config: config_file::merge(config_file::default_config(), file),
            sources: sources.map(|(key, source)| (key, source.as_str())).collect(),
            revision,
        }
    }

    /// Say where the server listens.
    pub fn listens_on(&mut self, host: &str, port: f64) {
        let mut serve = self.config.prop("serve");
        serve.set("host", Js::str(host));
        serve.set("port", Js::Num(port));
        self.config.set("serve", serve);
        for (key, source) in &mut self.sources {
            if matches!(*key, "serve.host" | "serve.port") {
                *source = RUNTIME;
            }
        }
    }

    /// The JSON text Node reads.
    pub fn text(&self) -> String {
        self.with_effects(Vec::new())
    }

    fn with_effects(&self, effects: Vec<Effect>) -> String {
        let sources = self.sources.iter().map(|(key, source)| (*key, Js::str(*source)));
        let snapshot = Js::obj(vec![
            ("config", self.config.clone()),
            ("sources", Js::obj(sources.collect())),
            ("revision", Js::Num(self.revision as f64)),
            ("effects", Js::Arr(effects.iter().map(Effect::to_js).collect())),
        ]);
        snapshot.stringify().unwrap_or_default()
    }
}

/// Why a change was not saved.
#[derive(Debug)]
pub enum NotSaved {
    /// The values don't fit, or the file is not one this server can read.
    Refused(String),
    Failed(String),
    /// Node hasn't opened the config yet.
    NotOpen,
}

pub const NOT_OPEN: &str = "the Node server has not opened the config yet";

struct Open {
    path: String,
    snapshot: Snapshot,
}

#[derive(Clone, Default)]
pub struct LiveConfig {
    open: Arc<Mutex<Option<Open>>>,
    changed: watch::Sender<()>,
}

impl LiveConfig {
    /// `None` until Node opened it.
    pub fn snapshot(&self) -> Option<Snapshot> {
        self.lock().as_ref().map(|open| open.snapshot.clone())
    }

    /// Whether the feature switch `name` is on now.
    pub fn feature(&self, name: &str) -> bool {
        let features = self.lock().as_ref().map(|open| open.snapshot.config.prop("features"));
        features.is_some_and(|features| features.prop(name) == Js::Bool(true))
    }

    /// Told after each change.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    pub fn path(&self) -> Option<String> {
        self.lock().as_ref().map(|open| open.path.clone())
    }

    /// Take up the config file at `path`; `config`: its content, when the
    /// caller has read it.
    pub fn open(&self, path: &str, config: Option<Js>) -> Result<Snapshot, String> {
        let file = match config {
            Some(config) => Some(config),
            None => {
                let text = exists(path).then(|| read_text(path)).transpose();
                parse(text.map_err(|error| error.to_string())?.as_deref(), path)?
            }
        };
        let snapshot = Snapshot::of(file.as_ref(), 0);
        *self.lock() = Some(Open { path: path.to_owned(), snapshot: snapshot.clone() });
        self.changed.send_replace(());
        Ok(snapshot)
    }

    /// Save `written` and drop the settings in `removed`, which go back to
    /// their defaults.
    pub fn update(
        &self,
        written: &[(String, Js)],
        removed: &[String],
    ) -> Result<(Snapshot, Vec<Effect>), NotSaved> {
        // Held until the snapshot is replaced, so revisions follow the file.
        let mut open = self.lock();
        let open = open.as_mut().ok_or(NotSaved::NotOpen)?;
        let mut saved = None;
        settings_files::try_change(&open.path, |text| {
            let (config, effects) =
                config_file::update(parse(text, &open.path)?, written, removed)?;
            let text = config_file::dump(&config);
            saved = Some((config, effects));
            Ok(text)
        })
        .map_err(NotSaved::Failed)?
        .map_err(NotSaved::Refused)?;
        let (config, effects) = saved.expect("the change ran");
        open.snapshot = Snapshot::of(Some(&config), open.snapshot.revision + 1);
        self.changed.send_replace(());
        Ok((open.snapshot.clone(), effects))
    }

    pub fn set_address(&self, host: &str, port: f64) -> Option<Snapshot> {
        let mut open = self.lock();
        let snapshot = &mut open.as_mut()?.snapshot;
        snapshot.listens_on(host, port);
        Some(snapshot.clone())
    }

    /// Serve `open-config`, `set-address` and `update-config`.
    pub fn register(&self, registry: &mut Registry, store: &str) {
        let live = self.clone();
        registry.register(store, "open-config", move |body| {
            let live = live.clone();
            async move {
                let path = text(&body, "configPath")?;
                let config = body.get("config").filter(|config| !config.is_null());
                let config = config.map(Js::from_value);
                blocking(move || live.open(&path, config).map(|snapshot| snapshot.text())).await
            }
        });
        let live = self.clone();
        registry.register(store, "set-address", move |body| {
            let live = live.clone();
            async move {
                let host = text(&body, "host")?;
                let port = body["port"].as_f64().ok_or_else(|| invalid("port is required"))?;
                let snapshot = live.set_address(&host, port).ok_or_else(|| invalid(NOT_OPEN))?;
                Ok(Value::String(snapshot.text()))
            }
        });
        let live = self.clone();
        registry.register(store, "update-config", move |body| {
            let live = live.clone();
            async move {
                let written = Js::from_value(&body["set"]).spread_entries();
                let removed = body["remove"].as_array().into_iter().flatten();
                let removed: Vec<String> =
                    removed.filter_map(|key| key.as_str().map(str::to_owned)).collect();
                let work = move || live.update(&written, &removed);
                let done = tokio::task::spawn_blocking(work).await;
                let failed = |error: String| ChannelError::new(ErrorCode::Internal, error);
                match done.map_err(|error| failed(error.to_string()))? {
                    Ok((snapshot, effects)) => Ok(Value::String(snapshot.with_effects(effects))),
                    Err(NotSaved::Refused(why)) => Err(invalid(why)),
                    Err(NotSaved::Failed(error)) => Err(failed(error)),
                    Err(NotSaved::NotOpen) => Err(invalid(NOT_OPEN)),
                }
            }
        });
    }

    fn lock(&self) -> MutexGuard<'_, Option<Open>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The content of the config file's text (`None`: there is no file).
pub fn parse(text: Option<&str>, path: &str) -> Result<Option<Js>, String> {
    let Some(text) = text else { return Ok(None) };
    let parsed = config_file::parse(text, path)?;
    if parsed.dropped_retired_routing {
        eprintln!(
            "[coc-server] ignoring removed OpenCode provider routing in {path}. \
             Save routing settings to remove it from the file."
        );
    }
    Ok(parsed.config)
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn text(body: &Value, key: &str) -> Result<String, ChannelError> {
    let text = body[key].as_str().filter(|text| !text.is_empty());
    text.map(str::to_owned).ok_or_else(|| invalid(format!("{key} is required")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(key: &str, value: Js) -> Vec<(String, Js)> {
        vec![(key.to_owned(), value)]
    }

    fn source(snapshot: &Snapshot, key: &str) -> &'static str {
        snapshot.sources.iter().find(|(named, _)| *named == key).unwrap().1
    }

    #[test]
    fn a_save_takes_up_the_file_and_raises_the_revision() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yaml");
        std::fs::write(&path, "timeout: 45\n").unwrap();
        let live = LiveConfig::default();
        assert!(live.snapshot().is_none());
        assert!(matches!(live.update(&set("timeout", Js::Num(1.0)), &[]), Err(NotSaved::NotOpen)));

        let opened = live.open(path.to_str().unwrap(), None).unwrap();
        assert_eq!((opened.revision, opened.config.prop("timeout")), (0, Js::Num(45.0)));
        assert_eq!((source(&opened, "timeout"), source(&opened, "model")), ("file", "default"));

        // Edited by hand: not live before the next save.
        std::fs::write(&path, "timeout: 50\n").unwrap();
        assert_eq!(live.snapshot().unwrap().config.prop("timeout"), Js::Num(45.0));
        let (saved, effects) = live.update(&set("model", Js::str("m")), &[]).unwrap();
        assert_eq!((saved.revision, saved.config.prop("timeout")), (1, Js::Num(50.0)));
        assert_eq!((effects.len(), effects[0].key), (1, "model"));
    }

    #[test]
    fn a_refused_save_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yaml");
        let live = LiveConfig::default();
        live.open(path.to_str().unwrap(), None).unwrap();
        let refused = live.update(&set("timeout", Js::Num(-1.0)), &[]);
        assert!(matches!(refused, Err(NotSaved::Refused(_))));
        std::fs::write(&path, "timeout: [\n").unwrap();
        assert!(matches!(
            live.update(&set("timeout", Js::Num(9.0)), &[]),
            Err(NotSaved::Refused(_))
        ));
        assert_eq!(live.snapshot().unwrap().revision, 0);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "timeout: [\n");
    }

    #[test]
    fn the_address_shows_until_the_next_save() {
        let dir = tempfile::tempdir().unwrap();
        let live = LiveConfig::default();
        live.open(dir.path().join("config.yaml").to_str().unwrap(), None).unwrap();
        let snapshot = live.set_address("127.0.0.1", 4321.0).unwrap();
        assert_eq!(snapshot.config.prop("serve").prop("port"), Js::Num(4321.0));
        assert_eq!((source(&snapshot, "serve.port"), snapshot.revision), (RUNTIME, 0));
        let (saved, _) = live.update(&set("timeout", Js::Num(9.0)), &[]).unwrap();
        assert_eq!(source(&saved, "serve.port"), "default");
    }

    #[test]
    fn saves_at_the_same_time_each_get_a_revision() {
        let dir = tempfile::tempdir().unwrap();
        let live = LiveConfig::default();
        live.open(dir.path().join("config.yaml").to_str().unwrap(), None).unwrap();
        std::thread::scope(|scope| {
            for (key, value) in [("timeout", Js::Num(9.0)), ("model", Js::str("m"))] {
                let live = &live;
                scope.spawn(move || live.update(&set(key, value), &[]).unwrap());
            }
        });
        let snapshot = live.snapshot().unwrap();
        assert_eq!(snapshot.revision, 2);
        assert_eq!(snapshot.config.prop("timeout"), Js::Num(9.0));
        assert_eq!(snapshot.config.prop("model"), Js::str("m"));
    }
}
