//! Replays `fixtures/lsp_uri_mapping/golden.json` (what coc's TypeScript
//! `uri-mapping.ts` answered with Node's POSIX and Windows `path`/`url`)
//! against `language_servers::uri_mapping`, both flavours on every host.

use std::collections::HashMap;

use coc_native_core::language_servers::uri_mapping::{
    browser_document_uri, collect_uris, external_resource_uri, is_inside_root,
    parse_browser_document_uri, parse_external_resource_uri, resolve_workspace_document,
    to_browser_uri, to_server_uri, translate_to_browser, translate_to_server, PathFlavor,
};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/lsp_uri_mapping/golden.json")).unwrap()
}

fn rows<'a>(g: &'a Json, key: &str) -> &'a [Json] {
    g.get(key).and_then(Json::as_array).unwrap_or_else(|| panic!("golden has no {key}"))
}

fn s<'a>(row: &'a Json, key: &str) -> &'a str {
    row.get(key).and_then(Json::as_str).unwrap_or_else(|| panic!("{key} is not a string"))
}

fn out(row: &Json) -> String {
    row.get("out").unwrap().stringify()
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn str_json(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn replay(flavour: &str) {
    let all = golden();
    let g = all.get(flavour).unwrap();
    // Roots in the golden are absolute, so the working directory never shows.
    let flavor = PathFlavor {
        win32: flavour == "win32",
        cwd: if flavour == "win32" { "C:\\cwd" } else { "/cwd" },
    };
    let mut failures = Vec::new();
    let mut check = |what: &str, row: &Json, actual: String| {
        let expected = out(row);
        if actual != expected {
            failures.push(format!(
                "{what} {}\n  expected {expected}\n  actual   {actual}",
                row.stringify()
            ));
        }
    };

    for row in rows(g, "browserDocumentUri") {
        let actual = browser_document_uri(s(row, "workspaceId"), s(row, "relativePath"));
        check("browserDocumentUri", row, str_json(&actual).stringify());
    }
    for row in rows(g, "parseBrowserDocumentUri") {
        let actual = match parse_browser_document_uri(s(row, "uri")) {
            Some((id, rel)) => {
                obj(vec![("workspaceId", str_json(&id)), ("relativePath", str_json(&rel))])
            }
            None => Json::Null,
        };
        check("parseBrowserDocumentUri", row, actual.stringify());
    }
    for row in rows(g, "externalResourceUri") {
        let actual = external_resource_uri(s(row, "resourceId"), s(row, "displayName"));
        check("externalResourceUri", row, str_json(&actual).stringify());
    }
    for row in rows(g, "parseExternalResourceUri") {
        let actual = match parse_external_resource_uri(s(row, "uri")) {
            Some((id, name)) => {
                obj(vec![("resourceId", str_json(&id)), ("displayName", str_json(&name))])
            }
            None => Json::Null,
        };
        check("parseExternalResourceUri", row, actual.stringify());
    }
    for row in rows(g, "collectUris") {
        let actual = collect_uris(row.get("value").unwrap());
        check(
            "collectUris",
            row,
            Json::Arr(actual.iter().map(|u| str_json(u)).collect()).stringify(),
        );
    }
    for row in rows(g, "resolveWorkspaceDocument") {
        let actual =
            match resolve_workspace_document(flavor, s(row, "root"), s(row, "relativePath")) {
                Ok(doc) => obj(vec![
                    ("ok", Json::Bool(true)),
                    ("relativePath", str_json(&doc.relative_path)),
                    ("absolutePath", str_json(&doc.absolute_path)),
                    ("uri", str_json(&doc.uri)),
                ]),
                Err(reason) => {
                    obj(vec![("ok", Json::Bool(false)), ("reason", str_json(reason.as_str()))])
                }
            };
        check("resolveWorkspaceDocument", row, actual.stringify());
    }
    for row in rows(g, "isInsideRoot") {
        let actual = is_inside_root(flavor, s(row, "root"), s(row, "candidate"));
        check("isInsideRoot", row, Json::Bool(actual).stringify());
    }
    for row in rows(g, "toServerUri") {
        let actual =
            match to_server_uri(flavor, s(row, "uri"), s(row, "workspaceId"), s(row, "root")) {
                Ok(uri) => obj(vec![("ok", Json::Bool(true)), ("uri", str_json(&uri))]),
                Err(reason) => {
                    obj(vec![("ok", Json::Bool(false)), ("reason", str_json(reason.as_str()))])
                }
            };
        check("toServerUri", row, actual.stringify());
    }
    for row in rows(g, "toBrowserUri") {
        let actual = to_browser_uri(flavor, s(row, "uri"), s(row, "workspaceId"), s(row, "root"));
        check("toBrowserUri", row, str_json(&actual).stringify());
    }
    for row in rows(g, "translateToServer") {
        let value = row.get("value").unwrap();
        let actual = match translate_to_server(flavor, value, s(row, "workspaceId"), s(row, "root"))
        {
            Ok(value) => obj(vec![("ok", Json::Bool(true)), ("value", value)]),
            Err(uri) => obj(vec![("ok", Json::Bool(false)), ("uri", str_json(&uri))]),
        };
        check("translateToServer", row, actual.stringify());
    }
    for row in rows(g, "translateToBrowser") {
        let external: Option<HashMap<String, String>> = match row.get("external") {
            Some(Json::Obj(entries)) => Some(
                entries.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned())).collect(),
            ),
            _ => None,
        };
        let value = row.get("value").unwrap();
        let actual = translate_to_browser(
            flavor,
            value,
            s(row, "workspaceId"),
            s(row, "root"),
            external.as_ref(),
        );
        check(
            "translateToBrowser",
            row,
            obj(vec![("ok", Json::Bool(true)), ("value", actual)]).stringify(),
        );
    }
    assert!(failures.is_empty(), "{} mismatches:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn posix_flavour_matches_the_typescript() {
    replay("posix");
}

#[test]
fn win32_flavour_matches_the_typescript() {
    replay("win32");
}
