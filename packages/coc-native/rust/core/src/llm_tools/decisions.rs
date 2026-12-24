//! `request_decision` and `close_decision`: decision cards. The chat puts one
//! multiple-choice question in front of the user and keeps working on the
//! option it recommends; unlike `ask_user` a card does not block the turn, and
//! the user's tap arrives as a "Decision: …" message.
//!
//! Cards live on the chat's process (`decisions`). An open card makes the
//! chat count as waiting on the user. A push or pull request the Git host
//! refused posts one too (`kind: 'not-authorized'`, no options).
//!
//! Host: `decisions.load()` → the chat's cards (null when there is no such
//! chat), `decisions.save(cards)`. `ctx.processId` names the chat. A card that
//! starts linked pull requests ([`super::linked_plans`]) also needs
//! `linkedPlans.add(project, plan)`.

use super::keyed_locks::KeyedLocks;
use super::{error_result, iso, now_ms, random_id, trimmed, Host, ToolError, ToolResult};
use crate::devtunnel::js::{is_integer, utf16_prefix};
use crate::ralph::json::Js;

const MAX_QUESTION: usize = 300;
const MAX_LABEL: usize = 60;
const MAX_CONSEQUENCE: usize = 300;
const MAX_REASON: usize = 300;
const MAX_ID: usize = 64;
/// The option of a `linkedPlan` card that starts it.
const START: f64 = 0.0;

/// Serializes the read-modify-write of one chat's cards within this server.
static LOCKS: KeyedLocks = KeyedLocks::new();

/// Load the chat's cards, let `change` edit them, and save them. Nothing is
/// saved when `change` fails.
async fn update<T>(
    ctx: &Js,
    host: &impl Host,
    change: impl FnOnce(&mut Vec<Js>) -> Result<T, ToolError>,
) -> Result<T, ToolError> {
    let chat = ctx.prop("processId").js_string();
    LOCKS.hold(&chat, update_unlocked(&chat, host, change)).await
}

async fn update_unlocked<T>(
    chat: &str,
    host: &impl Host,
    change: impl FnOnce(&mut Vec<Js>) -> Result<T, ToolError>,
) -> Result<T, ToolError> {
    let mut decisions = load(chat, host).await?;
    let result = change(&mut decisions)?;
    host.call("decisions.save", vec![Js::Arr(decisions)]).await?;
    Ok(result)
}

async fn load(chat: &str, host: &impl Host) -> Result<Vec<Js>, ToolError> {
    match host.call("decisions.load", vec![]).await? {
        Js::Arr(decisions) => Ok(decisions),
        _ => Err(ToolError::new(format!("chat {chat} not found"))),
    }
}

fn field_is(decision: &Js, key: &str, value: &str) -> bool {
    matches!(decision.get(key), Some(Js::Str(text)) if text == value)
}

fn is_open_refusal(decision: &Js) -> bool {
    field_is(decision, "kind", "not-authorized") && field_is(decision, "state", "open")
}

fn new_id() -> Js {
    Js::Str(random_id("dec_", 16))
}

/// Settle one open card in place and return it. Fails when it is unknown or
/// already settled. Without `chosen` the card is withdrawn.
fn settle(
    decisions: &mut [Js],
    id: &str,
    chosen: Option<f64>,
    by: &str,
    at: String,
) -> Result<Js, ToolError> {
    let current = decisions
        .iter_mut()
        .find(|d| field_is(d, "id", id))
        .ok_or_else(|| ToolError::new(format!("no decision {id} in this chat")))?;
    if !field_is(current, "state", "open") {
        let state = current.prop("state").js_string();
        return Err(ToolError::new(format!("decision {id} is already {state}")));
    }
    let options = current.prop("options").prop("length").to_number();
    if chosen.is_some_and(|c| !is_integer(c) || c < 0.0 || c >= options) {
        return Err(ToolError::new(format!(
            "chose must be an option index from 0 to {}",
            options - 1.0
        )));
    }
    current.set("state", Js::str(if chosen.is_some() { "answered" } else { "closed" }));
    if let Some(chosen) = chosen {
        current.set("chosen", Js::Num(chosen));
    }
    current.set("answeredBy", Js::str(by));
    current.set("settledAt", Js::Str(at));
    Ok(current.clone())
}

fn chosen_label(decision: &Js, chosen: f64) -> Js {
    decision.prop("options").prop(&chosen.to_string()).prop("label")
}

/// A field of the model's as text, trimmed and cut to `max` characters.
fn text(value: &Js, max: usize) -> String {
    utf16_prefix(trimmed(value), max)
}

pub(super) async fn request(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    let question = text(&args.prop("question"), MAX_QUESTION);
    let mut options = Vec::new();
    if let Js::Arr(given) = args.prop("options") {
        for option in &given {
            let label = text(&option.prop("label"), MAX_LABEL);
            if !label.is_empty() {
                let consequence = text(&option.prop("consequence"), MAX_CONSEQUENCE);
                options.push(Js::obj(vec![
                    ("label", Js::Str(label)),
                    ("consequence", Js::Str(consequence)),
                ]));
            }
        }
    }
    if question.is_empty() {
        return error_result("question is required");
    }
    if !(2..=4).contains(&options.len()) {
        return error_result("give two to four options, each with a label");
    }
    let recommended = args.prop("recommended").to_number();
    if !is_integer(recommended) || recommended < 0.0 || recommended >= options.len() as f64 {
        return error_result(format!(
            "recommended must be an option index from 0 to {}",
            options.len() - 1
        ));
    }
    let reason = text(&args.prop("reason"), MAX_REASON);
    let mut card = Js::obj(vec![
        ("question", Js::Str(question)),
        ("options", Js::Arr(options)),
        ("recommended", Js::Num(recommended)),
    ]);
    if !reason.is_empty() {
        card.set("reason", Js::Str(reason));
    }
    match post(card, ctx, host).await {
        Ok(id) => Js::obj(vec![
            ("decision_id", id),
            ("posted", Js::Bool(true)),
            (
                "note",
                Js::str(
                    "The card is in front of the user. Keep working on the recommended option \
                     unless it cannot be undone; do not repeat the question.",
                ),
            ),
        ]),
        Err(err) => err.into_result(),
    }
}

/// Puts a new open card in the chat; its id.
pub(super) async fn post(mut card: Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = new_id();
    card.set("id", id.clone());
    card.set("state", Js::str("open"));
    card.set("createdAt", Js::Str(iso(now_ms(ctx))?));
    update(ctx, host, |decisions| {
        decisions.push(card);
        Ok(id)
    })
    .await
}

pub(super) async fn close(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    let id = text(&args.prop("decision_id"), MAX_ID);
    if id.is_empty() {
        return error_result("decision_id is required");
    }
    let chose = args.prop("chose");
    let chosen = (!chose.is_nullish()).then(|| chose.to_number());
    let settled = update(ctx, host, |all| {
        let card = settle(all, &id, chosen, "agent", iso(now_ms(ctx))?)?;
        if card.prop("linkedPlan").truthy() && chosen == Some(START) {
            return Err(ToolError::new("Only the user can start this, on the card"));
        }
        Ok(card)
    })
    .await;
    match settled {
        Ok(card) => {
            let mut result =
                Js::obj(vec![("decision_id", Js::Str(id)), ("state", card.prop("state"))]);
            if let Some(chosen) = chosen {
                result.set("chose", chosen_label(&card, chosen));
            }
            result
        }
        Err(err) => err.into_result(),
    }
}

/// The user's tap: record option `args.chosen` of card `args.id`, and return
/// the message that tells the chat. The card stays open when what it starts
/// can't be stored.
pub(super) async fn answer(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("id").js_string();
    let chosen = args.prop("chosen").to_number();
    let chat = ctx.prop("processId").js_string();
    let settled = async {
        let mut decisions = load(&chat, host).await?;
        let card = settle(&mut decisions, &id, Some(chosen), "user", iso(now_ms(ctx))?)?;
        let linked = card.prop("linkedPlan");
        if linked.truthy() && chosen == START {
            let plan = vec![linked.prop("projectId"), linked.prop("plan")];
            host.call("linkedPlans.add", plan).await?;
        }
        host.call("decisions.save", vec![Js::Arr(decisions)]).await?;
        Ok::<_, ToolError>(card)
    };
    let card = LOCKS.hold(&chat, settled).await?;
    Ok(Js::Str(format!(
        "Decision: {} → {}",
        card.prop("question").js_string(),
        chosen_label(&card, chosen).js_string()
    )))
}

/// The one-line reason a refused push or pull request puts on the chat.
pub(super) fn auth_refusal_reason(args: &Js) -> Js {
    let host = if field_is(args, "provider", "ado") { "Azure DevOps" } else { "GitHub" };
    let step = if field_is(args, "step", "push") { "push" } else { "pull request" };
    Js::Str(format!("{host} refused the {step}: the connected account has no write access"))
}

/// Put the chat in the needs-you state because the Git host refused its push
/// or pull request. One open card at most; a new refusal replaces its text.
pub(super) async fn post_auth_refusal(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let reason = args.prop("reason");
    let created_at = iso(now_ms(ctx))?;
    update(ctx, host, |decisions| {
        if let Some(open) = decisions.iter_mut().find(|d| is_open_refusal(d)) {
            open.set("question", reason);
        } else {
            decisions.push(Js::obj(vec![
                ("id", new_id()),
                ("kind", Js::str("not-authorized")),
                ("question", reason),
                ("options", Js::Arr(vec![])),
                ("recommended", Js::Num(0.0)),
                ("state", Js::str("open")),
                ("createdAt", Js::Str(created_at)),
            ]));
        }
        Ok(Js::Undef)
    })
    .await
}

/// Clear the needs-you state a refusal left: a later push or pull request
/// worked, or the chat was resolved. Saves nothing when no refusal is open.
pub(super) async fn clear_auth_refusal(ctx: &Js, host: &impl Host) -> ToolResult {
    match host.call("decisions.load", vec![]).await? {
        Js::Arr(decisions) if decisions.iter().any(is_open_refusal) => {}
        _ => return Ok(Js::Undef),
    }
    let settled_at = iso(now_ms(ctx))?;
    update(ctx, host, |decisions| {
        close_auth_refusals(decisions, &settled_at);
        Ok(Js::Undef)
    })
    .await
}

/// Close the open refusals among a chat's cards; answers whether there was one.
pub fn close_auth_refusals(decisions: &mut [Js], settled_at: &str) -> bool {
    let mut closed = false;
    for card in decisions.iter_mut().filter(|d| is_open_refusal(d)) {
        card.set("state", Js::str("closed"));
        card.set("answeredBy", Js::str("agent"));
        card.set("settledAt", Js::str(settled_at));
        closed = true;
    }
    closed
}
