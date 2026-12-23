//! CoC's plugin store logic (formerly `packages/coc/src/server/plugins`):
//! reading plugin folders and marketplace catalogs in the Claude Code, GitHub
//! Copilot CLI, Codex and Agent Plugins 1.0 layouts ([`manifest`]),
//! extracting GitHub tarballs ([`tar`]), parsing marketplace and plugin specs
//! and the install path rules ([`spec`]), the persisted `state.json` with its
//! installed-plugin records, enablement and update decisions ([`state`]),
//! GitHub downloads ([`github`]), and the store that installs, updates and
//! removes plugins with all of these ([`store`]).
//!
//! Values cross as [`Json`] so object keys keep the order the TypeScript
//! built them in; `state.json` is written as `JSON.stringify(state, null, 2)`.

pub mod github;
pub mod manifest;
pub mod spec;
pub mod state;
pub mod store;
pub mod tar;

pub use crate::transcripts::json::Json;

/// Why a plugin call failed: the caller's input, or something that is not there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PluginErrorKind {
    /// `PluginInputError`: a bad source, spec, manifest or request.
    Input,
    /// `PluginNotFoundError`: `<what> not found`.
    NotFound,
    /// `PluginSourceAccessError`: GitHub did not let the repo be read.
    Access { repo: String, status: u16 },
    /// An error the host threw, by the number it gave it.
    Host(u32),
    /// Anything else (an `fs` error), thrown as a plain `Error`.
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginError {
    pub kind: PluginErrorKind,
    pub message: String,
}

impl PluginError {
    pub fn input(message: impl Into<String>) -> Self {
        Self { kind: PluginErrorKind::Input, message: message.into() }
    }

    /// `new PluginNotFoundError(what)`: the message is `<what> not found`.
    pub fn not_found(what: &str) -> Self {
        Self { kind: PluginErrorKind::NotFound, message: format!("{what} not found") }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self { kind: PluginErrorKind::Other, message: message.into() }
    }

    pub fn kind_name(&self) -> &'static str {
        match self.kind {
            PluginErrorKind::Input => "input",
            PluginErrorKind::NotFound => "not-found",
            PluginErrorKind::Access { .. } => "access",
            PluginErrorKind::Host(_) => "host",
            PluginErrorKind::Other => "other",
        }
    }

    /// `{ kind, message }`, with `repo` and `status`, or the host's `id`.
    pub fn to_json(&self) -> Json {
        let mut out = vec![
            ("kind", Json::Str(self.kind_name().into())),
            ("message", Json::Str(self.message.clone())),
        ];
        match &self.kind {
            PluginErrorKind::Access { repo, status } => {
                out.push(("repo", Json::Str(repo.clone())));
                out.push(("status", Json::Num(f64::from(*status))));
            }
            PluginErrorKind::Host(id) => out.push(("id", Json::Num(f64::from(*id)))),
            _ => {}
        }
        obj(out)
    }
}

/// `{ ok: value }` or `{ error: { kind, message } }` as JSON text.
pub fn result_json(result: Result<Json, PluginError>) -> String {
    match result {
        Ok(value) => obj(vec![("ok", value)]).stringify(),
        Err(error) => obj(vec![("error", error.to_json())]).stringify(),
    }
}

// ---------------------------------------------------------------------------
// JavaScript value helpers
// ---------------------------------------------------------------------------

/// JavaScript's `\s`, which `String.prototype.trim` strips.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// The TypeScript's `str(value)`: a string that is not blank, trimmed.
pub(crate) fn str_of(value: Option<&Json>) -> Option<String> {
    let text = js_trim(value?.as_str()?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// JavaScript truthiness of a JSON value (`undefined` is `None`).
pub(crate) fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(Json::Arr(_) | Json::Obj(_)) => true,
    }
}

/// `value ?? undefined` for a property read: `None` for missing or `null`.
pub(crate) fn defined(value: Option<&Json>) -> Option<&Json> {
    value.filter(|v| !matches!(v, Json::Null))
}

/// `String(value)` as a template literal writes it.
pub(crate) fn js_string(value: Option<&Json>) -> String {
    match value {
        None => "undefined".into(),
        Some(Json::Str(s)) => s.clone(),
        Some(Json::Null) => "null".into(),
        Some(Json::Bool(b)) => b.to_string(),
        Some(Json::Num(n)) => {
            let mut out = String::new();
            crate::transcripts::json::write_js_number(&mut out, *n);
            out
        }
        Some(Json::Arr(items)) => {
            items.iter().map(|item| js_string(defined(Some(item)))).collect::<Vec<_>>().join(",")
        }
        Some(Json::Obj(_)) => "[object Object]".into(),
    }
}

/// `typeof value === 'object' && value !== null` (arrays included).
pub(crate) fn is_js_object(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Obj(_) | Json::Arr(_)))
}

/// An object literal with keys in this order.
pub(crate) fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// `obj[key] = value`: an existing key keeps its place, a new one goes last.
pub(crate) fn set_key(target: &mut Json, key: &str, value: Json) {
    if let Json::Obj(entries) = target {
        match entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => entries.push((key.to_owned(), value)),
        }
    }
}

/// `delete obj[key]`.
pub(crate) fn delete_key(target: &mut Json, key: &str) {
    if let Json::Obj(entries) = target {
        entries.retain(|(k, _)| k != key);
    }
}

/// Mutable `obj[key]`.
pub(crate) fn get_mut<'a>(target: &'a mut Json, key: &str) -> Option<&'a mut Json> {
    match target {
        Json::Obj(entries) => entries.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}

/// Default `Array.prototype.sort` order: UTF-16 code units.
pub(crate) fn sort_utf16(items: &mut [String]) {
    items.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// `JSON.parse(text)` when it gives an object that is not an array.
pub(crate) fn parse_record(text: &str) -> Option<Json> {
    Json::parse(text).filter(Json::is_object)
}

/// Strings of a JSON array; anything else counts as empty.
pub(crate) fn string_list(value: Option<&Json>) -> Vec<String> {
    value
        .and_then(Json::as_array)
        .map(|items| items.iter().filter_map(|i| i.as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}
