//! `Chat.detail`: the raw data behind a chat's row, and the whole record. Was
//! coc's `server/rpc/chat-detail.ts` and `chat-list-detail.ts`.

use std::sync::LazyLock;

use coc_api::v1::{
    ChatBotControl, ChatDecision, ChatDecisionOption, ChatListDetail, ChatProviderSession,
    ChatRalphInfo, ChatResolution, ChatTaskGroup,
};
use coc_native_core::agent_contract::{AgentCostSource, TokenUsage};
use coc_native_core::copilot::request::is_model_unavailable_error;
use coc_native_core::executors::js_trim;
use coc_native_core::messaging::control::{validate, Claim};
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_runtime;
use coc_native_core::usage_cost::{conversation_cost_estimate, CostTurn};
use prost_types::Timestamp;
use regress::Regex;
use serde_json::json;

use super::{chat_compaction, retry_at, Entry};
use crate::chat_messages::token_usage;
use crate::chat_messages::values::{
    date_if_set, int32, is_true, number, object, string, text, text_or_empty, timestamp,
    unreadable, Read,
};
use crate::json::json_struct;
use crate::services::failed;

/// The model a Copilot CLI refused.
static UNAVAILABLE_MODEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r#"model "([^"]+)" is not available"#, "i").expect("a pattern")
});

/// Fields of a process record with a place of their own in `Chat` or
/// `ChatListDetail`. Every other field goes into `extra`.
const TYPED: [&str; 45] = [
    "id",
    "type",
    "promptPreview",
    "fullPrompt",
    "status",
    "startTime",
    "endTime",
    "error",
    "result",
    "metadata",
    "parentProcessId",
    "sdkSessionId",
    "backend",
    "workingDirectory",
    "activeProviderSession",
    "title",
    "customTitle",
    "lastMessagePreview",
    "conversationTurns",
    "tokenLimit",
    "currentTokens",
    "systemTokens",
    "toolDefinitionsTokens",
    "conversationTokens",
    "cumulativeTokenUsage",
    "lastEventAt",
    "pinnedAt",
    "archived",
    "botControl",
    "jobPreview",
    "workspaceId",
    "duration",
    "activityAt",
    "resolution",
    "lastReplyPreview",
    "liveStatus",
    "mode",
    "sessionCategory",
    "folderId",
    "pendingAskUserCount",
    "compaction",
    "openDecisionCount",
    "decisions",
    "usageLimitRetry",
    "lastOutputAt",
];

/// What of the stored record a whole answer shows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Whole<'a> {
    /// Nothing read from the conversation.
    Record,
    /// The prompt and result too, and the cost of these turns.
    Conversation(&'a [Js]),
}

impl Entry<'_> {
    fn own(&self, key: &str) -> String {
        text(self.record, key).to_owned()
    }

    fn time(&self, key: &str) -> Read<Option<Timestamp>> {
        date_if_set(self.record, key).map(|at| at.map(timestamp))
    }

    fn metadata(&self) -> Option<&Js> {
        object(self.record, "metadata")
    }

    /// A text field of the record, else of its metadata.
    fn own_or_noted(&self, key: &str) -> String {
        match text(self.record, key) {
            "" => self.metadata().map_or("", |metadata| text(metadata, key)).to_owned(),
            own => own.to_owned(),
        }
    }

    /// An object of the record, else `noted` of its metadata.
    fn object_or_noted(&self, key: &str, noted: &str) -> Option<&Js> {
        let own = object(self.record, key);
        own.or_else(|| self.metadata().and_then(|metadata| object(metadata, noted)))
    }

    /// The bot control as the index stores it.
    pub fn stored_bot_control(&self) -> Option<ChatBotControl> {
        object(self.record, "botControl").map(|bot| ChatBotControl {
            state: text(bot, "state").to_owned(),
            source: text(bot, "source").to_owned(),
            controller_label: text(bot, "controllerLabel").to_owned(),
            external_thread_url: text(bot, "externalThreadUrl").to_owned(),
        })
    }

    /// The bot control a reader may see: none that is invalid, and never its
    /// thread link, which only the owning connection can vouch for.
    pub fn bot_control(&self, enabled: bool) -> Option<ChatBotControl> {
        let holder = if self.whole { self.metadata()? } else { self.record };
        let bot = object(holder, "botControl").filter(|_| enabled)?;
        let field = |key: &str| string(bot, key).map(str::to_owned);
        let keys = bot.js_entries().into_iter().map(|(key, _)| key.clone());
        let claim = Claim {
            keys: keys.filter(|key| key != "externalThreadUrl").collect(),
            state: field("state"),
            source: field("source"),
            controller_key: field("controllerKey"),
            controller_label: field("controllerLabel"),
            has_thread_url: false,
            thread_url: None,
        };
        let controller = validate(&claim).ok()?;
        Some(ChatBotControl {
            state: "active".to_owned(),
            source: controller.source.to_owned(),
            controller_label: controller.label.to_owned(),
            external_thread_url: String::new(),
        })
    }

    /// The detail every view and list row has.
    pub fn detail(&self, bot_control: Option<ChatBotControl>) -> Read<ChatListDetail> {
        let record = self.record;
        let count = |key: &str| int32(key, number(record, key).unwrap_or(0.0));
        let waiting = match record.get("pendingAskUser") {
            Some(Js::Arr(questions)) => questions.len() as i32,
            _ => count("pendingAskUserCount")?,
        };
        let deciding = match record.get("decisions") {
            Some(Js::Arr(decisions)) => {
                decisions.iter().filter(|decision| text(decision, "state") == "open").count() as i32
            }
            _ => count("openDecisionCount")?,
        };
        let resolution = self.object_or_noted("resolution", "threadResolution");
        let resolution = resolution.map(|mark| -> Read<_> {
            let at = date_if_set(mark, "at")?.map(timestamp);
            Ok(ChatResolution { resolved: is_true(mark, "resolved"), at })
        });
        let compaction = self.object_or_noted("compaction", "compaction");
        let retry = self.object_or_noted("usageLimitRetry", "usageLimitRetry");
        Ok(ChatListDetail {
            r#type: self.own("type"),
            status: self.own("status"),
            ended_at: self.time("endTime")?,
            error: self.own("error"),
            pinned_at: self.time("pinnedAt")?,
            bot_control,
            prompt_preview: self.own("promptPreview"),
            custom_title: self.own("customTitle"),
            last_message_preview: self.own("lastMessagePreview"),
            session_category: self.own_or_noted("sessionCategory"),
            parent_process_id: self.own("parentProcessId"),
            mode: self.own_or_noted("mode"),
            generated_title: self.own("title"),
            last_event_at: self.time("lastEventAt")?,
            activity_at: self.time("activityAt")?,
            last_reply_preview: self.own("lastReplyPreview"),
            live_status: self.own_or_noted("liveStatus"),
            last_output_at: self.time("lastOutputAt")?,
            compaction: compaction.map(chat_compaction).transpose()?,
            resolution: resolution.transpose()?,
            pending_question_count: waiting,
            open_decision_count: deciding,
            workspace_id: self.own_or_noted("workspaceId"),
            duration_ms: number(record, "duration"),
            usage_limit_retry_at: retry.map_or(Ok(None), |retry| retry_at(self.status, retry))?,
            ..Default::default()
        })
    }

    /// The detail with every other field of the record.
    pub fn whole_detail(
        &self,
        bot_control: Option<ChatBotControl>,
        whole: Whole,
    ) -> Read<ChatListDetail> {
        let record = self.record;
        let (with_prompt, turns) = match whole {
            Whole::Record => (false, None),
            Whole::Conversation(turns) => (true, Some(turns)),
        };
        let prompt = |key: &str| if with_prompt { self.own(key) } else { String::new() };
        let hidden = |key: &str| !with_prompt && key == "structuredResult";
        let session = object(record, "activeProviderSession").map(|session| -> Read<_> {
            Ok(ChatProviderSession {
                provider: text(session, "provider").to_owned(),
                session_id: text(session, "sessionId").to_owned(),
                segment_id: text(session, "segmentId").to_owned(),
                first_turn_index: int32(
                    "firstTurnIndex",
                    number(session, "firstTurnIndex").unwrap_or(0.0),
                )?,
                bound_at: date_if_set(session, "boundAt")?.map(timestamp),
            })
        });
        let decisions = match record.get("decisions") {
            Some(Js::Arr(decisions)) => {
                decisions.iter().filter_map(decision).collect::<Read<_>>()?
            }
            _ => Vec::new(),
        };
        let mut extra: Vec<(String, Js)> = (record.js_entries().into_iter())
            .filter(|(key, _)| !TYPED.contains(&key.as_str()) && !hidden(key))
            .filter(|(key, value)| key != "unavailableModel" && *value != Js::Undef)
            .cloned()
            .collect();
        let cost = turns.and_then(|turns| self.cost_estimate(turns));
        extra.extend(cost.map(|cost| ("conversationCostEstimate".to_owned(), cost)));
        let model = self.unavailable_model();
        extra.extend(model.map(|model| ("unavailableModel".to_owned(), Js::str(model))));
        Ok(ChatListDetail {
            full_prompt: prompt("fullPrompt"),
            result: prompt("result"),
            active_provider_session: session.transpose()?,
            cumulative_token_usage: object(record, "cumulativeTokenUsage").map(token_usage),
            token_limit: number(record, "tokenLimit"),
            current_tokens: number(record, "currentTokens"),
            system_tokens: number(record, "systemTokens"),
            tool_definitions_tokens: number(record, "toolDefinitionsTokens"),
            conversation_tokens: number(record, "conversationTokens"),
            sdk_session_id: self.own("sdkSessionId"),
            backend: self.own("backend"),
            working_directory: self.own("workingDirectory"),
            decisions,
            extra: (!extra.is_empty()).then(|| json_struct(&Js::Obj(extra))),
            ..self.detail(bot_control)?
        })
    }

    /// What a row of one repo's list carries. `seen`: when the chat was last
    /// seen.
    pub fn history_detail(
        &self,
        bot_control: Option<ChatBotControl>,
        seen: Option<&str>,
    ) -> Read<ChatListDetail> {
        let none = Js::Obj(Vec::new());
        let meta = self.metadata().unwrap_or(&none);
        let seen = Js::obj(vec![("at", Js::opt_str(seen))]);
        let ralph = match meta.get("ralph").filter(|ralph| ralph.truthy()) {
            Some(ralph @ Js::Obj(_)) => Some(ChatRalphInfo {
                session_id: text_or_empty(ralph, "sessionId")?.to_owned(),
                phase: text_or_empty(ralph, "phase")?.to_owned(),
                current_iteration: int32(
                    "currentIteration",
                    number(ralph, "currentIteration").unwrap_or(0.0),
                )?,
                original_goal: text_or_empty(ralph, "originalGoal")?.to_owned(),
            }),
            Some(_) => return Err(unreadable("ralph")),
            None => None,
        };
        Ok(ChatListDetail {
            r#type: self.own("type"),
            status: self.own("status"),
            ended_at: self.time("endTime")?,
            error: self.plain_error()?,
            plan_file_path: text_or_empty(meta, "planFilePath")?.to_owned(),
            pinned_at: self.time("pinnedAt")?,
            seen_at: date_if_set(&seen, "at")?.map(timestamp),
            ralph,
            task_group: object(meta, "taskGroup").map_or(Ok(None), task_group)?,
            bot_control,
            prompt_preview: self.own("promptPreview"),
            custom_title: self.own("customTitle"),
            last_message_preview: self.own("lastMessagePreview"),
            parent_process_id: self.own("parentProcessId"),
            mode: text_or_empty(meta, "mode")?.to_owned(),
            ..Default::default()
        })
    }

    /// What a repo's pinned row carries. `execution_mode`: how the chat runs in
    /// the queue.
    pub fn pinned_detail(
        &self,
        bot_control: Option<ChatBotControl>,
        execution_mode: Option<&str>,
    ) -> Read<ChatListDetail> {
        Ok(ChatListDetail {
            r#type: self.own("type"),
            status: self.own("status"),
            ended_at: self.time("endTime")?,
            error: self.plain_error()?,
            pinned_at: self.time("pinnedAt")?,
            bot_control,
            prompt_preview: self.own("promptPreview"),
            custom_title: self.own("customTitle"),
            last_message_preview: self.own("lastMessagePreview"),
            execution_mode: execution_mode.unwrap_or_default().to_owned(),
            session_category: self.own("sessionCategory"),
            parent_process_id: self.own("parentProcessId"),
            mode: self.own("mode"),
            ..Default::default()
        })
    }

    /// The failure in words: a chat of a closed sandbox says so.
    fn plain_error(&self) -> Read<String> {
        let plain = shared_runtime::call("plainChatFailure", &json!([text(self.record, "error")]));
        let plain = plain.map_err(|error| failed("wording a chat's failure", error))?;
        Ok(plain.as_str().unwrap_or_default().to_owned())
    }

    /// The model Copilot refused, when that is why the chat failed.
    fn unavailable_model(&self) -> Option<&str> {
        let error = text(self.record, "error");
        let copilot = self.metadata().is_some_and(|data| text(data, "provider") == "copilot");
        if !copilot || self.status != "failed" || !is_model_unavailable_error(error) {
            return None;
        }
        Some(&error[UNAVAILABLE_MODEL.find(error)?.group(1)?])
    }

    /// The cost of these turns, for a chat with a token count.
    fn cost_estimate(&self, turns: &[Js]) -> Option<Js> {
        if !self.record.prop("cumulativeTokenUsage").truthy() {
            return None;
        }
        let model = self.metadata().and_then(|metadata| string(metadata, "model"));
        let turns: Vec<CostTurn> = (turns.iter())
            .map(|turn| CostTurn {
                role: text(turn, "role").to_owned(),
                model: string(turn, "model").map(str::to_owned),
                token_usage: object(turn, "tokenUsage").map(counted),
            })
            .collect();
        let cost = conversation_cost_estimate(&turns, model)?;
        let source = cost.displayed_usd_cost_source.map(|source| match source {
            AgentCostSource::Native => "native",
            AgentCostSource::Estimated => "estimated",
            AgentCostSource::Mixed => "mixed",
        });
        let parts = &cost.cost_breakdown;
        let parts = Js::obj(vec![
            ("inputUsd", Js::Num(parts.input_usd)),
            ("cachedInputUsd", Js::Num(parts.cached_input_usd)),
            ("cacheWriteUsd", Js::Num(parts.cache_write_usd)),
            ("outputUsd", Js::Num(parts.output_usd)),
        ]);
        // Node's order: its native addon sets the optional fields last.
        Some(Js::obj(vec![
            ("estimatedUsdCost", Js::Num(cost.estimated_usd_cost)),
            ("costBreakdown", parts),
            ("unpricedTurnCount", Js::Num(cost.unpriced_turn_count)),
            ("pricingUnavailable", Js::Bool(cost.pricing_unavailable)),
            ("actualUsdCost", Js::opt_num(cost.actual_usd_cost)),
            ("displayedUsdCost", Js::opt_num(cost.displayed_usd_cost)),
            ("displayedUsdCostSource", Js::opt_str(source)),
            ("pricingSource", Js::opt_str(cost.pricing_source.as_deref())),
        ]))
    }
}

/// A turn's usage, as much as its cost needs. A missing count is `NaN`, as
/// `undefined` is in arithmetic.
fn counted(usage: &Js) -> TokenUsage {
    let count = |key: &str| number(usage, key).unwrap_or(f64::NAN);
    TokenUsage {
        input_tokens: count("inputTokens"),
        output_tokens: count("outputTokens"),
        cache_read_tokens: count("cacheReadTokens"),
        cache_write_tokens: count("cacheWriteTokens"),
        total_tokens: count("totalTokens"),
        cost: None,
        actual_usd_cost: number(usage, "actualUsdCost"),
        estimated_usd_cost: None,
        displayed_usd_cost: None,
        displayed_usd_cost_source: None,
        cost_breakdown: None,
        pricing_source: None,
        pricing_unavailable: None,
        duration: None,
        turn_count: count("turnCount"),
        token_limit: None,
        current_tokens: None,
        system_tokens: None,
        tool_definitions_tokens: None,
        conversation_tokens: None,
    }
}

/// Whether a chat's group tag is whole (`isTaskGroupRef`).
pub fn is_task_group(group: &Js) -> bool {
    let set = |key: &str| string(group, key).is_some_and(|value| !js_trim(value).is_empty());
    ["groupId", "groupType", "role", "workspaceId"].into_iter().all(set)
}

/// The group a chat was started in, when its tag is whole.
fn task_group(group: &Js) -> Read<Option<ChatTaskGroup>> {
    if !is_task_group(group) {
        return Ok(None);
    }
    Ok(Some(ChatTaskGroup {
        group_id: text(group, "groupId").to_owned(),
        group_type: text(group, "groupType").to_owned(),
        role: text(group, "role").to_owned(),
        item_key: text_or_empty(group, "itemKey")?.to_owned(),
        workspace_id: text(group, "workspaceId").to_owned(),
    }))
}

/// A stored decision card; `None` for one without an id.
fn decision(card: &Js) -> Option<Read<ChatDecision>> {
    let own = |key: &str| text(card, key).to_owned();
    let time = |key: &str| date_if_set(card, key).map(|at| at.map(timestamp));
    let option = |option: &Js| ChatDecisionOption {
        label: text(option, "label").to_owned(),
        consequence: text(option, "consequence").to_owned(),
    };
    let options = match card.get("options") {
        Some(Js::Arr(options)) => {
            options.iter().filter(|option| matches!(option, Js::Obj(_))).map(option).collect()
        }
        _ => Vec::new(),
    };
    string(card, "id")?;
    let read = || -> Read<_> {
        Ok(ChatDecision {
            id: own("id"),
            question: own("question"),
            options,
            recommended: int32("recommended", number(card, "recommended").unwrap_or(0.0))?,
            reason: own("reason"),
            state: own("state"),
            chosen: number(card, "chosen").map(|n| int32("chosen", n)).transpose()?,
            answered_by: own("answeredBy"),
            created_at: time("createdAt")?,
            settled_at: time("settledAt")?,
        })
    };
    Some(read())
}
