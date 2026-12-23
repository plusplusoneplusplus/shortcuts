//! A stored conversation turn as a whole `Turn` (coc-api's `turnToProto`), for
//! clients that render every timeline entry.

use coc_api::json::{Entry, Kind as JsonKind, ListValue, Struct, Value};
use coc_api::v1::turn_timeline_entry::Kind;
use coc_api::v1::{
    GoalCheck, PrAutoFix, ProviderCompaction, SteeringMarker, ToolEvent, ToolEventKind,
    ToolPermissionRequest, ToolPermissionResult, Turn, TurnRole, TurnSource, TurnTimelineEntry,
    TurnTokenUsage, TurnToolCall, UsdCostBreakdown,
};
use coc_native_core::ralph::json::Js;

use super::steer::{is_user, turn_index};
use super::values::{
    date, date_if_set, date_or_epoch, int32, is_true, items, number, object, string, text,
    timestamp, Read,
};

fn owned(value: &Js, key: &str) -> String {
    text(value, key).to_owned()
}

/// A JSON object as a `Struct`, its fields in JavaScript's order.
pub fn json_struct(value: &Js) -> Struct {
    let field =
        |(key, value): &(String, Js)| Entry { key: key.clone(), value: Some(json_value(value)) };
    let fields = value.js_entries().into_iter().filter(|(_, value)| *value != Js::Undef);
    Struct { fields: fields.map(field).collect() }
}

fn json_value(value: &Js) -> Value {
    let kind = match value {
        Js::Undef | Js::Null => JsonKind::Null(0),
        // `JSON.stringify` writes `null` for these.
        Js::Num(n) if !n.is_finite() => JsonKind::Null(0),
        Js::Num(n) => JsonKind::Number(*n),
        Js::Bool(value) => JsonKind::Bool(*value),
        Js::Str(text) => JsonKind::Text(text.clone()),
        Js::Arr(items) => {
            JsonKind::List(ListValue { values: items.iter().map(json_value).collect() })
        }
        Js::Obj(_) => JsonKind::Struct(json_struct(value)),
    };
    Value { kind: Some(kind) }
}

fn tool_call(call: &Js) -> Read<TurnToolCall> {
    let request = object(call, "permissionRequest").map(|request| -> Read<_> {
        Ok(ToolPermissionRequest {
            kind: owned(request, "kind"),
            timestamp: Some(timestamp(date_or_epoch(request, "timestamp")?)),
            resource: owned(request, "resource"),
            operation: owned(request, "operation"),
        })
    });
    let result = object(call, "permissionResult").map(|result| -> Read<_> {
        Ok(ToolPermissionResult {
            approved: is_true(result, "approved"),
            timestamp: Some(timestamp(date_or_epoch(result, "timestamp")?)),
            reason: owned(result, "reason"),
        })
    });
    Ok(TurnToolCall {
        id: owned(call, "id"),
        name: owned(call, "name"),
        status: owned(call, "status"),
        start_time: Some(timestamp(date_or_epoch(call, "startTime")?)),
        end_time: date_if_set(call, "endTime")?.map(timestamp),
        args: Some(object(call, "args").map(json_struct).unwrap_or_default()),
        result: string(call, "result").map(str::to_owned),
        error: string(call, "error").map(str::to_owned),
        parent_tool_call_id: owned(call, "parentToolCallId"),
        progress_message: owned(call, "progressMessage"),
        approval_outcome: owned(call, "approvalOutcome"),
        permission_request: request.transpose()?,
        permission_result: result.transpose()?,
    })
}

/// `None` for an item type this API doesn't know.
fn timeline_entry(item: &Js) -> Read<Option<TurnTimelineEntry>> {
    let none = Js::Obj(Vec::new());
    let event = |kind: ToolEventKind| -> Read<Kind> {
        let call = object(item, "toolCall").map(tool_call).transpose()?;
        Ok(Kind::Tool(ToolEvent { kind: kind as i32, call }))
    };
    let kind = match text(item, "type") {
        "content" => Kind::Content(owned(item, "content")),
        "tool-start" => event(ToolEventKind::Start)?,
        "tool-complete" => event(ToolEventKind::Complete)?,
        "tool-failed" => event(ToolEventKind::Failed)?,
        "steering" => Kind::Steering(SteeringMarker {
            steering_id: owned(item, "steeringId"),
            content_offset: int32(number(item, "contentOffset").unwrap_or(0.0))?,
            timeline_index: number(item, "timelineIndex").map(int32).transpose()?,
            event_offset: number(item, "eventOffset").map(int32).transpose()?,
        }),
        "compaction" => {
            let compaction = object(item, "compaction").unwrap_or(&none);
            Kind::Compaction(ProviderCompaction {
                id: owned(compaction, "id"),
                phase: owned(compaction, "phase"),
                trigger: owned(compaction, "trigger"),
                execution: owned(compaction, "execution"),
                tokens_before: number(compaction, "tokensBefore"),
                tokens_after: number(compaction, "tokensAfter"),
                error: owned(compaction, "error"),
            })
        }
        "goal-check" => {
            let check = object(item, "goalCheck").unwrap_or(&none);
            Kind::GoalCheck(GoalCheck {
                id: owned(check, "id"),
                round: int32(number(check, "round").unwrap_or(0.0))?,
                phase: owned(check, "phase"),
                reason: owned(check, "reason"),
            })
        }
        _ => return Ok(None),
    };
    let timestamp = Some(timestamp(date_or_epoch(item, "timestamp")?));
    Ok(Some(TurnTimelineEntry { timestamp, kind: Some(kind) }))
}

/// Token usage, a turn's or a chat's running total.
pub fn token_usage(usage: &Js) -> TurnTokenUsage {
    let or_zero = |value: &Js, key: &str| number(value, key).unwrap_or(0.0);
    TurnTokenUsage {
        input_tokens: or_zero(usage, "inputTokens"),
        output_tokens: or_zero(usage, "outputTokens"),
        cache_read_tokens: or_zero(usage, "cacheReadTokens"),
        cache_write_tokens: or_zero(usage, "cacheWriteTokens"),
        total_tokens: or_zero(usage, "totalTokens"),
        cost: number(usage, "cost"),
        actual_usd_cost: number(usage, "actualUsdCost"),
        estimated_usd_cost: number(usage, "estimatedUsdCost"),
        displayed_usd_cost: number(usage, "displayedUsdCost"),
        displayed_usd_cost_source: owned(usage, "displayedUsdCostSource"),
        cost_breakdown: object(usage, "costBreakdown").map(|cost| UsdCostBreakdown {
            input_usd: or_zero(cost, "inputUsd"),
            cached_input_usd: or_zero(cost, "cachedInputUsd"),
            cache_write_usd: or_zero(cost, "cacheWriteUsd"),
            output_usd: or_zero(cost, "outputUsd"),
        }),
        pricing_source: owned(usage, "pricingSource"),
        pricing_unavailable: is_true(usage, "pricingUnavailable"),
        duration_ms: number(usage, "duration"),
        turn_count: or_zero(usage, "turnCount"),
        token_limit: number(usage, "tokenLimit"),
        current_tokens: number(usage, "currentTokens"),
        system_tokens: number(usage, "systemTokens"),
        tool_definitions_tokens: number(usage, "toolDefinitionsTokens"),
        conversation_tokens: number(usage, "conversationTokens"),
    }
}

fn turn_source(source: &Js) -> TurnSource {
    TurnSource {
        source: owned(source, "source"),
        cron_id: owned(source, "cronId"),
        wakeup_id: owned(source, "wakeupId"),
        trigger_id: owned(source, "triggerId"),
        delivery_id: owned(source, "deliveryId"),
        chat_id: owned(source, "chatId"),
        workspace_id: owned(source, "workspaceId"),
        title: owned(source, "title"),
        role: owned(source, "role"),
        pr_auto_fix: object(source, "prAutoFix").map(|fix| PrAutoFix {
            kind: owned(fix, "kind"),
            pr_number: owned(fix, "prNumber"),
            pr_url: owned(fix, "prUrl"),
            failing_checks: number(fix, "failingChecks")
                .filter(|count| *count >= 0.0)
                .and_then(|count| int32(count).ok()),
        }),
    }
}

fn strings(value: &Js, key: &str) -> Vec<String> {
    let Some(Js::Arr(items)) = value.get(key) else { return Vec::new() };
    let text = |item: &Js| match item {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    };
    items.iter().filter_map(text).collect()
}

pub fn turn(turn: &Js) -> Read<Turn> {
    let role = if is_user(turn) { TurnRole::User } else { TurnRole::Assistant };
    let timeline = items(turn, "timeline")?.iter().map(timeline_entry);
    Ok(Turn {
        turn_index: turn_index(turn)?,
        role: role as i32,
        content: owned(turn, "content"),
        timestamp: date(turn, "timestamp")?.map(timestamp),
        timeline: timeline.filter_map(Read::transpose).collect::<Read<_>>()?,
        tool_calls: items(turn, "toolCalls")?.iter().map(tool_call).collect::<Read<_>>()?,
        images: strings(turn, "images"),
        suggestions: strings(turn, "suggestions"),
        token_usage: object(turn, "tokenUsage").map(token_usage),
        streaming: is_true(turn, "streaming"),
        interrupted: is_true(turn, "interrupted"),
        interruption_reason: owned(turn, "interruptionReason"),
        historical: is_true(turn, "historical"),
        paste_externalized: is_true(turn, "pasteExternalized"),
        display_only: is_true(turn, "displayOnly"),
        compaction_summary: owned(turn, "compactionSummary"),
        repo_group_context: owned(turn, "repoGroupContext"),
        chat_mode_context: owned(turn, "chatModeContext"),
        model: owned(turn, "model"),
        mode: owned(turn, "mode"),
        provider: owned(turn, "provider"),
        segment_id: owned(turn, "segmentId"),
        pinned_at: date(turn, "pinnedAt")?.map(timestamp),
        archived: is_true(turn, "archived"),
        turn_source: object(turn, "turnSource").map(turn_source),
        optimistic_id: owned(turn, "optimisticId"),
        steered: is_true(turn, "steered"),
        relay_request_id: owned(turn, "relayRequestId"),
        sdk_event_id: owned(turn, "sdkEventId"),
        deleted_at: date(turn, "deletedAt")?.map(timestamp),
    })
}
