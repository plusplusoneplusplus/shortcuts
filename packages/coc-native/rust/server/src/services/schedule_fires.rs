//! A schedule that something outside CoC starts, with the token of its API
//! trigger: `POST /api/workspaces/<id>/schedules/<id>/fire`, answered here when
//! this process runs the schedules (`COC_STORE_OWNER_SCHEDULE_RUNS=server`).
//! For `node` it is coc's `server/schedule/schedule-handler.ts`.

use bytes::Bytes;
use coc_native_core::language_servers::uri_mapping::decode_uri_component;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::fire::{bearer_token, fire_text};
use http_body_util::BodyExt;
use hyper::{header, Method, StatusCode};

use super::project_service::registered_repos;
use super::{HttpCall, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::schedule_runs::ScheduleRuns;
use crate::without_node::json_answer;

/// The name of the route in [`Registry::register_http`].
pub const FIRE: &str = "/api/workspaces/:id/schedules/:id/fire";

/// Largest body read: the 64 KiB of text that `fire_text` takes, and its JSON.
const MAX_BODY: usize = 65 * 1024;

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let stores = &context.stores;
    let (Some(runs), Some(chats)) = (stores.schedule_runs.clone(), stores.chats.clone()) else {
        return;
    };
    registry.register_http(Method::POST, FIRE, move |call| {
        let (runs, chats) = (runs.clone(), chats.clone());
        async move {
            let (status, body) = fire(&runs, &chats, call).await.unwrap_or_else(|(status, why)| {
                if status.is_server_error() {
                    eprintln!("[coc-server] firing a schedule failed: {why}");
                }
                (status, Js::obj(vec![("error", Js::Str(why))]))
            });
            json_answer(status, body.to_json())
                .map(|body| body.map_err(|never| match never {}).boxed())
        }
    });
}

/// The workspace and the schedule that `path` names; `None` for another path.
pub fn named(path: &str) -> Option<(String, String)> {
    let mut parts = path.strip_prefix("/api/workspaces/")?.split('/');
    let mut part = || parts.next().filter(|part| !part.is_empty());
    let (workspace, schedules, schedule, fire) = (part()?, part()?, part()?, part()?);
    if (schedules, fire, parts.next()) != ("schedules", "fire", None) {
        return None;
    }
    Some((decode_uri_component(workspace)?, decode_uri_component(schedule)?))
}

type Refused = (StatusCode, String);

fn failed(error: impl ToString) -> Refused {
    (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
}

async fn fire(
    runs: &ScheduleRuns,
    chats: &ChatDatabase,
    call: HttpCall,
) -> Result<(StatusCode, Js), Refused> {
    let (workspace, schedule) = named(&call.path).ok_or_else(|| failed("not a schedule's path"))?;
    let token = call.headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok());
    let token = token.and_then(bearer_token);
    // Whatever is wrong with the address, the caller only learns that the
    // token does not fit.
    let fits = match token {
        Some(token) => {
            let repos = registered_repos(chats, vec![workspace.clone()]).await;
            let repos = repos.map_err(|_| failed("the repos could not be read"))?;
            match repos.into_iter().find(|repo| repo.id == workspace) {
                Some(repo) => runs
                    .token_fits(&workspace, Some(repo.root_path), &schedule, &token)
                    .await
                    .map_err(failed)?,
                None => false,
            }
        }
        None => false,
    };
    if !fits {
        return Err((StatusCode::UNAUTHORIZED, "Invalid or missing API token".into()));
    }
    let text = text_of(&call.body)?;
    let fired = runs.fire_from_outside(&workspace, &schedule, text).await.map_err(failed)?;
    if let Some(refused) = fired.get("refused") {
        let status = match refused["code"].as_str() {
            Some("not-found") => StatusCode::NOT_FOUND,
            Some("inactive") => StatusCode::CONFLICT,
            _ => StatusCode::TOO_MANY_REQUESTS,
        };
        return Err((status, refused["message"].as_str().unwrap_or_default().to_owned()));
    }
    let answer = match fired.get("position") {
        Some(position) => Js::obj(vec![
            ("status", Js::str("queued")),
            ("position", Js::from_value(position)),
        ]),
        None => {
            let run = &fired["run"];
            Js::obj(vec![
                ("status", Js::str("started")),
                ("runId", Js::from_value(&run["id"])),
                ("processId", Js::from_value(&run["processId"])),
            ])
        }
    };
    Ok((StatusCode::ACCEPTED, answer))
}

/// What the caller adds to the run; `Undef` for nothing.
fn text_of(body: &Bytes) -> Result<Js, Refused> {
    let bad = |why: String| (StatusCode::BAD_REQUEST, why);
    if body.len() > MAX_BODY {
        return Err((StatusCode::PAYLOAD_TOO_LARGE, "Request body too large".into()));
    }
    let body = String::from_utf8_lossy(body);
    let body = match body.trim() {
        "" => Js::obj(vec![]),
        text => Js::parse(text).ok_or_else(|| bad("Invalid JSON".into()))?,
    };
    // Anything but an object holds no text.
    let body = if matches!(body, Js::Obj(_)) { body } else { Js::obj(vec![]) };
    let text = fire_text(&body);
    match text.prop("ok").truthy() {
        true => Ok(text.prop("text")),
        false => Err(bad(text.prop("error").js_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_schedules_own_address_is_taken() {
        let at = |path: &str| named(path);
        assert_eq!(
            at("/api/workspaces/a%2Fb/schedules/repo%3Ax/fire"),
            Some(("a/b".into(), "repo:x".into()))
        );
        for path in [
            "/api/workspaces/a/schedules/b",
            "/api/workspaces/a/schedules/b/fire/",
            "/api/workspaces/a/schedules/b/c/fire",
            "/api/workspaces//schedules/b/fire",
            "/api/workspaces/%zz/schedules/b/fire",
            "/api/repos/a/schedules/b/fire",
        ] {
            assert_eq!(at(path), None, "{path}");
        }
    }

    #[test]
    fn a_body_is_optional_and_limited() {
        let text = |body: &str| text_of(&Bytes::copy_from_slice(body.as_bytes()));
        assert_eq!(text(" ").unwrap(), Js::Undef);
        assert_eq!(text("[1]").unwrap(), Js::Undef);
        assert_eq!(text(r#"{"text":"hi"}"#).unwrap(), Js::str("hi"));
        assert_eq!(text("{").unwrap_err(), (StatusCode::BAD_REQUEST, "Invalid JSON".into()));
        assert_eq!(text(r#"{"text":1}"#).unwrap_err().0, StatusCode::BAD_REQUEST);
        let large = format!(r#"{{"text":"{}"}}"#, "x".repeat(MAX_BODY));
        assert_eq!(text(&large).unwrap_err().0, StatusCode::PAYLOAD_TOO_LARGE);
    }
}
