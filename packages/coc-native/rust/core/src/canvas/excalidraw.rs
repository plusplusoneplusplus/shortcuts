//! Excalidraw scene validation and normalization for the canvas write path:
//! skeleton elements the AI emits get Excalidraw's bookkeeping and default
//! style fields, without overwriting any field the author set. Pure and
//! deterministic (`seed` / `versionNonce` derive from the element index).

use super::js::{self, num};
use crate::transcripts::json::Json;

/// `normaliseExcalidrawScene`'s answer: the pretty-printed scene, or an error.
pub type SceneResult = Result<String, &'static str>;

fn pseudo_nonce(index: usize, salt: u32) -> f64 {
    ((index as f64 + 1.0) * 1_000_003.0 + salt as f64 * 97.0) % 2_147_483_647.0
}

fn fill_defaults(el: &mut Json, defaults: Vec<(&str, Json)>) {
    for (key, value) in defaults {
        if js::get(el, key).is_none() {
            js::set(el, key, value);
        }
    }
}

fn str_json(s: &str) -> Json {
    Json::Str(s.to_owned())
}

fn complete_element(raw: &Json, index: usize) -> Json {
    let mut el = raw.clone();
    fill_defaults(
        &mut el,
        vec![
            ("id", Json::Str(format!("el-{index}"))),
            ("x", num(0.0)),
            ("y", num(0.0)),
            ("width", num(0.0)),
            ("height", num(0.0)),
            ("angle", num(0.0)),
            ("strokeColor", str_json("#1e1e1e")),
            ("backgroundColor", str_json("transparent")),
            ("fillStyle", str_json("solid")),
            ("strokeWidth", num(2.0)),
            ("strokeStyle", str_json("solid")),
            ("roughness", num(1.0)),
            ("opacity", num(100.0)),
            ("groupIds", Json::Arr(vec![])),
            ("frameId", Json::Null),
            ("roundness", Json::Null),
            ("seed", num(pseudo_nonce(index, 1))),
            ("version", num(1.0)),
            ("versionNonce", num(pseudo_nonce(index, 2))),
            ("isDeleted", Json::Bool(false)),
            ("boundElements", Json::Null),
            ("updated", num(1.0)),
            ("link", Json::Null),
            ("locked", Json::Bool(false)),
        ],
    );
    let kind = js::str_of(js::get(&el, "type")).map(str::to_owned);
    if kind.as_deref() == Some("text") {
        fill_defaults(
            &mut el,
            vec![
                ("text", str_json("")),
                ("fontSize", num(20.0)),
                ("fontFamily", num(1.0)),
                ("textAlign", str_json("left")),
                ("verticalAlign", str_json("top")),
                ("containerId", Json::Null),
                ("lineHeight", num(1.25)),
                ("autoResize", Json::Bool(true)),
            ],
        );
        if js::get(&el, "originalText").is_none() {
            let text = js::get(&el, "text").cloned().unwrap_or(Json::Null);
            js::set(&mut el, "originalText", text);
        }
    }
    if matches!(kind.as_deref(), Some("arrow") | Some("line")) {
        // `el.width ?? 0`: null and a missing field both read as 0.
        let or_zero = |v: Option<&Json>| match v {
            None | Some(Json::Null) => num(0.0),
            Some(other) => other.clone(),
        };
        let points = Json::Arr(vec![
            Json::Arr(vec![num(0.0), num(0.0)]),
            Json::Arr(vec![or_zero(js::get(&el, "width")), or_zero(js::get(&el, "height"))]),
        ]);
        let arrow = kind.as_deref() == Some("arrow");
        fill_defaults(
            &mut el,
            vec![
                ("points", points),
                ("lastCommittedPoint", Json::Null),
                ("startBinding", Json::Null),
                ("endBinding", Json::Null),
                ("startArrowhead", Json::Null),
                ("endArrowhead", if arrow { str_json("arrow") } else { Json::Null }),
            ],
        );
    }
    el
}

/// Complete skeleton elements; non-object entries are dropped (their index
/// still counts for the derived ids and nonces).
pub fn normalise_scene_elements(elements: &[Json]) -> Vec<Json> {
    elements
        .iter()
        .enumerate()
        .filter(|(_, el)| el.is_object())
        .map(|(index, el)| complete_element(el, index))
        .collect()
}

/// Validate and normalise a scene given as JSON text (`is_text`: the raw
/// string the tool received) or as an already-parsed value serialized to
/// JSON. Answers the `JSON.stringify(scene, null, 2)` to store.
pub fn normalise_excalidraw_scene(raw: &str, is_text: bool) -> SceneResult {
    let value = js::parse(raw);
    let value = match value {
        Some(v) => v,
        None if is_text => {
            return Err(
                "Excalidraw canvas content must be valid scene JSON ({ elements, appState }).",
            )
        }
        None => Json::Null,
    };
    if !value.is_object() {
        return Err("Excalidraw scene must be a JSON object with \"elements\" and \"appState\".");
    }
    let elements = js::get(&value, "elements");
    if elements.is_some() && elements.and_then(Json::as_array).is_none() {
        return Err("Excalidraw scene \"elements\" must be an array.");
    }
    let app_state = js::get(&value, "appState");
    if app_state.is_some() && !app_state.is_some_and(Json::is_object) {
        return Err("Excalidraw scene \"appState\" must be an object.");
    }
    let elements =
        Json::Arr(normalise_scene_elements(elements.and_then(Json::as_array).unwrap_or(&[])));
    let app_state = app_state.cloned().unwrap_or(Json::Obj(vec![]));
    let kind = match js::get(&value, "type") {
        Some(Json::Str(s)) => Json::Str(s.clone()),
        _ => str_json("excalidraw"),
    };
    let mut scene = value.clone();
    js::set(&mut scene, "type", kind);
    js::set(&mut scene, "elements", elements);
    js::set(&mut scene, "appState", app_state);
    Ok(js::pretty(&scene))
}
