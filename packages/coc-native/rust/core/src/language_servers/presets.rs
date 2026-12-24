//! Built-in definitions (`presets.json`) and their layering under a
//! workspace's own definitions.
//!
//! Built-ins are ordinary definitions: the runtime treats them like
//! user-supplied ones, so language-specific behavior stays in adapters. They
//! are available in every workspace and start only on demand. Notes on the
//! choices in `presets.json`:
//!
//! - `coc-symbols` is CoC's own C-family symbol index. It claims exactly the
//!   files clangd claims at a lower priority: clangd is the precise answer
//!   when it has a compilation database, the index is the fuzzy one that
//!   still answers across translation units. Both attach to one document and
//!   the client merges them, so priority only orders the merge. Its only root
//!   is the workspace root (one database per workspace; a nested marker would
//!   shard it), and `maxSessions: 2` leaves room for the per-editing-session
//!   fallback without several watchers walking one tree.
//! - The toolchain presets (Go onwards) are servers CoC does not bundle; each
//!   is found on the host and reports itself as not installed, with an
//!   install command where one is known, when the host has no copy. JSON, CSS
//!   and HTML are absent on purpose: Monaco ships its own workers for them.
//! - C#, Java and Kotlin run one process per workspace from the workspace
//!   root (Roslyn and the JVM servers load every project below it; one per
//!   module of a multi-module build would not fit any memory budget).
//! - YAML sets `workspaceSymbols: false`: nearly every repository has YAML
//!   and its server has no symbols worth searching, so Go To All never
//!   starts it.

use std::sync::LazyLock;

use serde_json::value::RawValue;

use super::ordered::{minify, raw, OrderedObject};

/// Ids of the presets whose server is found on the host rather than bundled,
/// in preset order.
pub const TOOLCHAIN_PRESET_IDS: [&str; 12] = [
    "go",
    "csharp",
    "java",
    "kotlin",
    "swift",
    "ruby",
    "php",
    "shell",
    "yaml",
    "lua",
    "terraform",
    "zig",
];

static BUILT_INS: LazyLock<Vec<OrderedObject>> = LazyLock::new(|| {
    serde_json::from_str(&minify(include_str!("presets.json")))
        .expect("presets.json is a list of objects")
});

static BUILT_INS_JSON: LazyLock<String> =
    LazyLock::new(|| serde_json::to_string(&*BUILT_INS).expect("presets serialize"));

/// Definitions shipped with CoC, in preset order.
pub fn built_in_definitions() -> &'static [OrderedObject] {
    &BUILT_INS
}

/// [`built_in_definitions`] as compact JSON text.
pub fn built_in_definitions_json() -> &'static str {
    &BUILT_INS_JSON
}

/// `Map` key of a definition: its `id` as JSON text, so `"1"` and `1` stay
/// apart and a missing id is its own key, as `undefined` was.
fn id_key(definition: &OrderedObject) -> Option<String> {
    definition.get("id").map(|id| id.get().to_owned())
}

/// Built-ins layered with workspace definitions. A workspace definition that
/// shares a preset's id replaces the preset's fields it names
/// (`{ ...preset, ...definition, builtIn: true }`); others follow the
/// built-ins in their own order. A repeated id layers over the earlier entry
/// the same way, in its place.
pub fn merge_with_built_ins(configured: &[OrderedObject]) -> Vec<OrderedObject> {
    let mut by_id: Vec<(Option<String>, OrderedObject)> =
        built_in_definitions().iter().map(|preset| (id_key(preset), preset.clone())).collect();
    let built_in_true: Box<RawValue> = raw(&true);
    for definition in configured {
        let key = id_key(definition);
        // Whatever the id holds by now, a preset or an earlier entry, is the
        // base, as `byId.get(definition.id)` was.
        match by_id.iter_mut().find(|(k, _)| *k == key) {
            Some((_, existing)) => {
                for (k, v) in &definition.0 {
                    existing.set(k, v.clone());
                }
                existing.set("builtIn", built_in_true.clone());
            }
            None => by_id.push((key, definition.clone())),
        }
    }
    by_id.into_iter().map(|(_, definition)| definition).collect()
}

/// [`merge_with_built_ins`] over JSON text: `configured` is a JSON array of
/// objects. Entries that are not objects are dropped.
pub fn merge_with_built_ins_json(configured: &str) -> String {
    let entries: Vec<Box<RawValue>> = serde_json::from_str(configured).unwrap_or_default();
    let configured: Vec<OrderedObject> =
        entries.iter().filter_map(|entry| serde_json::from_str(entry.get()).ok()).collect();
    serde_json::to_string(&merge_with_built_ins(&configured)).expect("definitions serialize")
}

/// The installable ids CoC still offers to install for a workspace: only a
/// preset whose effective definition still runs the preset's own command can
/// use CoC's install. `effective` holds `(id, command)` pairs.
pub fn installable_for_effective(
    installable: &[String],
    effective: &[(String, Option<String>)],
) -> Vec<String> {
    let preset_command = |id: &str| -> Option<String> {
        built_in_definitions()
            .iter()
            .find(|preset| preset.parse::<String>("id").as_deref() == Some(id))
            .and_then(|preset| preset.parse::<String>("command"))
    };
    installable
        .iter()
        .filter(|id| {
            let preset = preset_command(id);
            effective
                .iter()
                .any(|(effective_id, command)| effective_id == *id && *command == preset)
        })
        .cloned()
        .collect()
}
