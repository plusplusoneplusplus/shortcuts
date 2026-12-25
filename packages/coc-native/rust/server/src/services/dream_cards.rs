//! AutomationService's dream cards: what a repo's dream runs suggest, and the
//! review of each. The cards are in the chat database
//! (`coc_native_core::dreams::store`, which Node runs through the addon).
//!
//! Node says whether dreams are turned on (`dreams-enabled`), and queues the
//! run that a person starts ([`run`], `dreams-enqueue`).

use coc_api::v1::{
    Automation, AutomationRun, AutomationRunStatus, DreamCard, DreamConversion, DreamSourceRange,
    ListDreamCardsRequest, ListDreamCardsResponse, RunAutomationResponse, UpdateDreamCardRequest,
    UpdateDreamCardResponse,
};
use coc_native_core::dreams::candidate::is_dream_status;
use coc_native_core::dreams::store::{DreamError, DreamResult, DreamStore, SystemClock};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::transcripts::json::Json;
use serde_json::json;

use super::automation_service::{automation_id, once_open};
use super::project_service::with_database;
use super::pull_request_cache::now_ms;
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{date_if_set, int32, items, text_or_empty, timestamp};
use crate::chat_messages::Read;
use crate::rpc::{self, Upstream};

pub const LIST: &str = "coc.v1.AutomationService/ListDreamCards";
pub const UPDATE: &str = "coc.v1.AutomationService/UpdateDreamCard";
/// The schedule id half of a repo's dreams automation id.
pub const AUTOMATION_KEY: &str = "dreams";
const ARTIFACT_TYPES: [&str; 5] = ["skill-hardening-task", "note", "memory", "work-item", "other"];

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let of = (node.clone(), chats.clone());
    registry.register_unary(LIST, move |req| list(of.0.clone(), of.1.clone(), req));
    let of = (node.clone(), chats.clone());
    registry.register_unary(UPDATE, move |req| update(of.0.clone(), of.1.clone(), req));
}

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

async fn check_enabled(node: &Upstream) -> Result<(), Answer> {
    let enabled = rpc::query(node, "dreams-enabled", &json!({})).await;
    let enabled =
        enabled.map_err(|error| node_query_failed("asking Node if dreams are on", error))?;
    match enabled.as_bool() {
        Some(true) => Ok(()),
        Some(false) => {
            let message = "Dreams are turned off (dreams.enabled)";
            Err(ConnectError::new(Code::FailedPrecondition, message).into())
        }
        None => Err(failed("asking Node if dreams are on", "not a yes or no")),
    }
}

/// A refusal of the store, with the code its text stands for.
fn refused(error: DreamError) -> Answer {
    match error {
        DreamError::Message(message) => refusal(message),
        error => failed("the dream cards", error),
    }
}

fn refusal(message: String) -> Answer {
    let has = |text: &str| message.contains(text);
    let code = if has("not found") {
        Code::NotFound
    } else if has("not enabled for workspace")
        || has("only candidate")
        || has("only visible")
        || has("cannot supersede")
    {
        Code::FailedPrecondition
    } else {
        Code::InvalidArgument
    };
    ConnectError::new(code, message).into()
}

async fn with_cards<T: Send + 'static>(
    chats: &ChatDatabase,
    work: impl FnOnce(&DreamStore) -> DreamResult<T> + Send + 'static,
) -> Result<T, Answer> {
    with_database(chats, |database, _| {
        let store = DreamStore::new(database.clone()).map_err(refused)?;
        work(&store).map_err(refused)
    })
    .await
    .map_err(once_open)
}

async fn list(
    node: Upstream,
    chats: ChatDatabase,
    req: ListDreamCardsRequest,
) -> Result<ListDreamCardsResponse, Answer> {
    if req.repo_id.is_empty() {
        return Err(invalid("repo_id is required"));
    }
    check_enabled(&node).await?;
    let statuses = req.statuses.iter().flat_map(|list| list.split(',')).map(js_trim);
    let statuses: Vec<&str> = statuses.filter(|status| !status.is_empty()).collect();
    if let Some(status) = statuses.iter().find(|status| !is_dream_status(status)) {
        return Err(invalid(format!("Invalid dream card status: {status}")));
    }
    let statuses: Vec<Json> = statuses.iter().map(|status| Json::Str((*status).into())).collect();
    let statuses = (!statuses.is_empty()).then_some(Json::Arr(statuses));
    let automation_id = automation_id(&req.repo_id, AUTOMATION_KEY);
    let cards = with_cards(&chats, move |store| {
        store.list_cards(&req.repo_id, req.include_hidden, statuses.as_ref())
    });
    Ok(ListDreamCardsResponse {
        cards: cards.await?.iter().map(message).collect::<Read<_>>()?,
        automation_id,
    })
}

/// A dream of `repo` that a person asked for, in the queue; it goes on after
/// the answer.
pub(super) async fn run(node: &Upstream, repo: String) -> Result<RunAutomationResponse, Answer> {
    if repo.is_empty() {
        return Err(invalid("repo_id is required"));
    }
    check_enabled(node).await?;
    let asked = json!({ "repo": repo, "manual": true });
    let queued = rpc::query_and_wait(node, "dreams-enqueue", &asked).await;
    let queued = queued.map_err(|error| node_query_failed("queueing the dream", error))?;
    if let Some(why) = queued["error"].as_str() {
        return Err(refusal(why.to_owned()));
    }
    let task = queued["id"].as_str().ok_or_else(|| failed("queueing the dream", "no task id"))?;
    let automation = Automation {
        id: automation_id(&repo, AUTOMATION_KEY),
        name: "Dreams".to_owned(),
        repo_id: repo,
        running: true,
        ..Default::default()
    };
    let run = AutomationRun {
        id: task.to_owned(),
        task_id: task.to_owned(),
        status: AutomationRunStatus::Running.into(),
        trigger: "manual".to_owned(),
        started_at: Some(timestamp(now_ms())),
        ..Default::default()
    };
    Ok(RunAutomationResponse { automation: Some(automation), run: Some(run), ..Default::default() })
}

async fn update(
    node: Upstream,
    chats: ChatDatabase,
    req: UpdateDreamCardRequest,
) -> Result<UpdateDreamCardResponse, Answer> {
    let card = req.card.unwrap_or_default();
    if card.id.is_empty() || card.repo_id.is_empty() {
        return Err(invalid("card.id and card.repo_id are required"));
    }
    if req.update_mask.unwrap_or_default().paths != ["status"] {
        return Err(invalid("update_mask must be [\"status\"]"));
    }
    check_enabled(&node).await?;
    let review = Review::of(&card)?;
    let reviewed = with_cards(&chats, move |store| {
        let (repo, id, clock) = (&*card.repo_id, &*card.id, &mut SystemClock);
        match review {
            Review::Approve => store.approve_card(repo, id, clock),
            Review::Dismiss(options) => store.dismiss_card(repo, id, &options, clock),
            Review::Convert(conversion) => store.convert_card(repo, id, &conversion, clock),
            Review::Supersede(options) => store.mark_superseded(repo, id, &options, clock),
        }
    });
    Ok(UpdateDreamCardResponse { card: Some(message(&reviewed.await?)?) })
}

/// The status to move a card to, with what that needs.
enum Review {
    Approve,
    Dismiss(Json),
    Convert(Json),
    Supersede(Json),
}

impl Review {
    fn of(card: &DreamCard) -> Result<Self, Answer> {
        let rationale = js_trim(&card.dedup_rationale);
        Ok(match &*card.status {
            "approved" => Review::Approve,
            "dismissed" => Review::Dismiss(options(&[("dedupRationale", rationale)])),
            "converted" => {
                let conversion = card.conversion.as_ref();
                let conversion = conversion
                    .ok_or_else(|| invalid("conversion is required to convert a card"))?;
                let kind = &*conversion.artifact_type;
                if !ARTIFACT_TYPES.contains(&kind) {
                    let kinds = ARTIFACT_TYPES.join(", ");
                    return Err(invalid(format!("artifactType must be one of: {kinds}")));
                }
                let id = js_trim(&conversion.artifact_id);
                if id.is_empty() {
                    return Err(invalid("artifactId is required"));
                }
                let url = js_trim(&conversion.artifact_url);
                Review::Convert(options(&[
                    ("artifactType", kind),
                    ("artifactId", id),
                    ("artifactUrl", url),
                ]))
            }
            "superseded" if rationale.is_empty() => {
                return Err(invalid("dedup_rationale is required to supersede a card"));
            }
            "superseded" => Review::Supersede(options(&[
                ("supersededByCardId", js_trim(&card.superseded_by_card_id)),
                ("dedupRationale", rationale),
            ])),
            other => {
                return Err(invalid(format!(
                    "status must be approved, dismissed, converted or superseded, not \"{other}\""
                )))
            }
        })
    }
}

/// An object of the texts that are set.
fn options(fields: &[(&str, &str)]) -> Json {
    let set = fields.iter().filter(|(_, value)| !value.is_empty());
    Json::Obj(set.map(|(key, value)| ((*key).to_owned(), Json::Str((*value).to_owned()))).collect())
}

fn message(card: &Json) -> Read<DreamCard> {
    let card = Js::parse(&card.stringify()).unwrap_or(Js::Null);
    let text = |value: &Js, key: &str| text_or_empty(value, key).map(str::to_owned);
    let time = |value: &Js, key: &str| Read::Ok(date_if_set(value, key)?.map(timestamp));
    let number = |value: &Js, key: &str| int32(key, value.prop(key).to_number());
    let range = |range: &Js| {
        Read::Ok(DreamSourceRange {
            chat_id: text(range, "processId")?,
            start_turn_index: number(range, "startTurnIndex")?,
            end_turn_index: number(range, "endTurnIndex")?,
        })
    };
    let conversion = card.prop("conversion");
    let conversion = match conversion.truthy() {
        false => None,
        true => Some(DreamConversion {
            artifact_type: text(&conversion, "artifactType")?,
            artifact_id: text(&conversion, "artifactId")?,
            artifact_url: text(&conversion, "artifactUrl")?,
            created_at: time(&conversion, "createdAt")?,
        }),
    };
    Ok(DreamCard {
        id: text(&card, "id")?,
        repo_id: text(&card, "workspaceId")?,
        run_id: text(&card, "runId")?,
        category: text(&card, "category")?,
        status: text(&card, "status")?,
        source_ranges: items(&card, "sourceRanges")?.iter().map(range).collect::<Read<_>>()?,
        observed_pattern: text(&card, "observedPattern")?,
        why_it_matters: text(&card, "whyItMatters")?,
        recommendation: text(&card, "recommendation")?,
        expected_impact: text(&card, "expectedImpact")?,
        confidence: card.prop("confidence").to_number(),
        dedup_fingerprint: text(&card, "dedupFingerprint")?,
        not_already_covered_rationale: text(&card, "notAlreadyCoveredRationale")?,
        critic_rationale: text(&card, "criticRationale")?,
        dedup_rationale: text(&card, "dedupRationale")?,
        superseded_by_card_id: text(&card, "supersededByCardId")?,
        conversion,
        created_at: time(&card, "createdAt")?,
        updated_at: time(&card, "updatedAt")?,
        visible_at: time(&card, "visibleAt")?,
        approved_at: time(&card, "approvedAt")?,
        dismissed_at: time(&card, "dismissedAt")?,
        converted_at: time(&card, "convertedAt")?,
        superseded_at: time(&card, "supersededAt")?,
    })
}
