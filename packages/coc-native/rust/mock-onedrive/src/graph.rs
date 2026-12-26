//! The part of Microsoft Graph that CoC uses, under `/v1.0`.

use std::time::Instant;

use axum::http::Method;
use serde_json::{json, Value};

use super::{Call, Item, Link, Person, Reply, State};

fn failure(status: u16, code: &str) -> Reply {
    // Graph's messages may name files, so CoC must not show them.
    let message = "Secret plan.md failed";
    Reply::json(status, &json!({ "error": { "code": code, "message": message } }))
}

fn decoded(text: &str) -> String {
    let pair = format!("x={}", text.replace('+', "%2B"));
    let first = url::form_urlencoded::parse(pair.as_bytes()).next();
    first.map(|(_, text)| text.into_owned()).unwrap_or_default()
}

/// Whose token it is, if it still works and has `scope`.
fn who(state: &State, call: &Call, scope: &str) -> Result<&'static Person, Reply> {
    let known = call.token.as_ref().and_then(|token| state.access.get(token));
    let Some((grant, _)) = known.filter(|(_, end)| *end > Instant::now()) else {
        return Err(failure(401, "InvalidAuthenticationToken"));
    };
    let has = grant.scope.split(' ').any(|one| one.rsplit('/').next() == Some(scope));
    has.then_some(grant.who).ok_or_else(|| failure(403, "accessDenied"))
}

pub fn answer(state: &mut State, address: &str, call: &Call, path: &str) -> Option<Reply> {
    let scope = if path == "/me" { "User.Read" } else { "Files.ReadWrite" };
    let who = match who(state, call, scope) {
        Ok(who) => who,
        Err(refusal) => return Some(refusal),
    };
    match state.trouble.fail {
        Some((method, status)) if call.method == method => {
            return Some(failure(status, "someCode"));
        }
        _ => {}
    }
    let is_full = state.trouble.is_full && call.method == Method::PUT;
    if is_full {
        return Some(failure(507, "quotaLimitReached"));
    }
    if (&call.method, path) == (&Method::GET, "/me") {
        let me = json!({
            "id": who.object_id, "displayName": who.name, "userPrincipalName": who.login,
        });
        return Some(Reply::json(200, &me));
    }
    if (&call.method, path) == (&Method::GET, "/me/drive") {
        return Some(Reply::json(200, &json!({ "driveType": who.drive_type })));
    }
    if let Some(name) = path.strip_prefix("/me/drive/special/approot:/") {
        let name = decoded(name.strip_suffix(":/content")?);
        let renames = call.query == "@microsoft.graph.conflictBehavior=rename";
        return (call.method == Method::PUT && renames).then(|| add(state, call, who, name));
    }
    let mut rest = path.strip_prefix("/me/drive/items/")?.split('/').map(decoded);
    let id = rest.next()?;
    let (part, link) = (rest.next(), rest.next());
    let is_it = |item: &Item| item.id == id && item.owner == who;
    let Some(at) = state.items.iter().position(is_it) else {
        return Some(failure(404, "itemNotFound"));
    };
    let reply = match (call.method.as_str(), part.as_deref(), link) {
        ("DELETE", None, None) => {
            state.items.remove(at);
            Reply::empty(204)
        }
        ("PUT", Some("content"), None) => {
            state.items[at].bytes = call.body.to_vec();
            state.items[at].content_type.clone_from(&call.content_type);
            Reply::json(200, &json!({ "id": id }))
        }
        ("POST", Some("createLink"), None) => create_link(state, address, call, at),
        ("DELETE", Some("permissions"), Some(link)) => {
            let links = &mut state.items[at].links;
            let before = links.len();
            links.retain(|known| known.id != link);
            if links.len() == before {
                failure(404, "itemNotFound")
            } else {
                Reply::empty(204)
            }
        }
        _ => return None,
    };
    Some(reply)
}

fn add(state: &mut State, call: &Call, owner: &'static Person, name: String) -> Reply {
    state.made += 1;
    let id = format!("ABC!{}", state.made);
    let taken = state.items.iter().filter(|item| item.name == name && item.owner == owner).count();
    let name = match name.rsplit_once('.') {
        Some((stem, extension)) if taken > 0 => format!("{stem} {taken}.{extension}"),
        _ => name,
    };
    state.items.push(Item {
        owner,
        id: id.clone(),
        name,
        content_type: call.content_type.clone(),
        bytes: call.body.to_vec(),
        links: Vec::new(),
    });
    Reply::json(201, &json!({ "id": id }))
}

fn create_link(state: &mut State, address: &str, call: &Call, at: usize) -> Reply {
    if let Some(status) = state.trouble.fail_links {
        return failure(status, "someCode");
    }
    let asked: Value = serde_json::from_slice(&call.body).unwrap_or(Value::Null);
    let (kind, scope) = (asked["type"].as_str(), asked["scope"].as_str().unwrap_or_default());
    let scope = if state.trouble.widen_links { "anonymous" } else { scope };
    let is_work = state.items[at].owner.drive_type == "business";
    match (kind, scope) {
        (Some("view"), "anonymous") if state.trouble.no_links_for_anyone => {
            return failure(403, "accessDenied");
        }
        (Some("view"), "anonymous") => {}
        (Some("view"), "organization") if is_work => {}
        _ => return failure(400, "invalidRequest"),
    }
    let links = &mut state.items[at].links;
    // OneDrive answers the link it already has for these people.
    let known = links.iter().find(|link| link.scope == scope).map(|link| link.id.clone());
    let id = known.unwrap_or_else(|| {
        let id = uuid::Uuid::new_v4().simple().to_string();
        links.push(Link { id: id.clone(), scope: scope.to_owned() });
        id
    });
    let link = json!({ "type": "view", "scope": scope, "webUrl": format!("{address}/s/{id}") });
    Reply::json(201, &json!({ "id": id, "link": link }))
}
