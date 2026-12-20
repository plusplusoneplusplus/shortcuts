use super::{array, number, string, text, truthy, undefined};
use crate::transcripts::js_trim;
use serde_json::{json, Value};

pub(super) fn concrete(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        ["copilot", "codex", "claude", "opencode", "freehand"].contains(&value)
    })
}

fn numeric(value: f64) -> Value {
    if value.is_nan() {
        super::wire("number", json!("NaN"))
    } else if value.is_infinite() {
        super::wire("number", json!(if value > 0.0 { "Infinity" } else { "-Infinity" }))
    } else {
        json!(value)
    }
}

fn percent(value: &Value, used: bool) -> f64 {
    let remaining = if value.is_null() || undefined(value) { 1.0 } else { number(value) };
    let value = if used { (1.0 - remaining) * 100.0 } else { remaining * 100.0 };
    if value.is_nan() {
        value
    } else {
        (value + 0.5).floor().clamp(0.0, 100.0)
    }
}

fn tightest(types: &[Value], rounded: bool) -> Option<usize> {
    let mut best = None;
    for (index, quota) in types.iter().enumerate() {
        if truthy(&quota["isUnlimitedEntitlement"]) {
            continue;
        }
        if !rounded && !number(&quota["remainingPercentage"]).is_finite() {
            continue;
        }
        let remaining = if rounded {
            percent(&quota["remainingPercentage"], false)
        } else {
            number(&quota["remainingPercentage"])
        };
        if best.is_none_or(|best: usize| {
            let prior = if rounded {
                percent(&types[best]["remainingPercentage"], false)
            } else {
                number(&types[best]["remainingPercentage"])
            };
            remaining < prior
        }) {
            best = Some(index);
        }
    }
    best
}

fn state(provider: &Value, options: &Value) -> Value {
    options["providerAvailability"].get(text(provider)).filter(|state| truthy(state)).cloned()
        .unwrap_or_else(|| if provider == "copilot" { json!({"enabled":true,"available":true}) }
            else { json!({"enabled":false,"available":false,"reason":"Provider status is unavailable."}) })
}

fn availability(state: &Value) -> Option<Value> {
    state
        .get("error")
        .filter(|value| !value.is_null() && !undefined(value))
        .or_else(|| state.get("reason").filter(|value| !undefined(value)))
        .cloned()
}

fn quota<'a>(provider: &Value, options: &'a Value) -> Option<&'a Value> {
    array(&options["quotaData"]["providers"]).iter().find(|entry| entry["id"] == *provider)
}

fn usable(quota: Option<&Value>) -> bool {
    quota.is_some_and(|quota| {
        !truthy(&quota["error"])
            && array(&quota["quotaTypes"]).iter().any(|pool| {
                truthy(&pool["isUnlimitedEntitlement"])
                    || number(&pool["remainingPercentage"]).is_finite()
            })
    })
}

fn check(threshold: &Value, status: &str, reason: String) -> Value {
    json!({"status":status,"minimumRemainingPercent":threshold,"reason":reason})
}

fn not_checked(threshold: &Value) -> Value {
    check(threshold,"not_checked","Quota was not checked because provider priority, enabled state, or availability failed first.".into())
}

fn weekly_type(value: &Value) -> bool {
    ["seven_day", "7_day", "7day", "7d", "week", "weekly", "weekly_quota", "seven-day"]
        .contains(&js_trim(&text(value)).to_lowercase().as_str())
}

fn quota_check(quota: Option<&Value>, threshold: &Value, weekly: Option<bool>) -> Value {
    let mut result = if weekly == Some(false) {
        check(threshold, "disabled", "Weekly guard is disabled for this provider.".into())
    } else if quota
        .is_none_or(|quota| truthy(&quota["error"]) || array(&quota["quotaTypes"]).is_empty())
    {
        let reason = if let Some(error) =
            quota.and_then(|quota| quota.get("error")).filter(|error| truthy(error))
        {
            if weekly.is_some() {
                format!("Weekly guard could not inspect provider quota: {}", text(error))
            } else {
                format!("Provider quota unavailable: {}", text(error))
            }
        } else if weekly.is_some() {
            "Weekly guard enabled but provider has no weekly quota snapshot; falling back to the normal threshold.".into()
        } else {
            "Provider has no quota data; normal routing rules require quota data.".into()
        };
        check(threshold, "missing", reason)
    } else {
        let types: Vec<_> = array(&quota.unwrap()["quotaTypes"])
            .iter()
            .filter(|pool| weekly.is_none() || weekly_type(&pool["type"]))
            .cloned()
            .collect();
        let finite: Vec<_> = types
            .iter()
            .filter(|pool| {
                !truthy(&pool["isUnlimitedEntitlement"])
                    && number(&pool["remainingPercentage"]).is_finite()
            })
            .cloned()
            .collect();
        if weekly.is_some() && types.is_empty() {
            check(threshold,"missing","Weekly guard enabled but provider has no weekly quota snapshot; falling back to the normal threshold.".into())
        } else if finite.is_empty()
            && types.iter().any(|pool| truthy(&pool["isUnlimitedEntitlement"]))
        {
            let mut result = check(
                threshold,
                "unlimited",
                if weekly.is_some() {
                    "Weekly quota snapshot is unlimited."
                } else {
                    "Provider has only unlimited quota pools."
                }
                .into(),
            );
            result["quotaTypes"] =
                json!(types.iter().map(|pool| pool["type"].clone()).collect::<Vec<_>>());
            result
        } else if let Some(index) = tightest(&finite, false) {
            let pool = &finite[index];
            let remaining =
                (number(&pool["remainingPercentage"]).clamp(0.0, 1.0) * 100.0 + 0.5).floor();
            let passed = number(&pool["remainingPercentage"]) >= number(threshold) / 100.0;
            let label = if weekly.is_some() { "Weekly quota" } else { "Tightest quota" };
            let reason = format!(
                "{label} '{}' has {remaining}% remaining, {} the {}% {}.",
                text(&pool["type"]),
                if passed { "meeting" } else { "below" },
                number(threshold),
                if weekly.is_some() { "guard" } else { "minimum" }
            );
            let mut result = check(threshold, if passed { "passed" } else { "failed" }, reason);
            result["remainingPercent"] = json!(remaining);
            result["quotaType"] = pool["type"].clone();
            result["quotaTypes"] = json!(if weekly.is_some() { &types } else { &finite }
                .iter()
                .map(|pool| pool["type"].clone())
                .collect::<Vec<_>>());
            result
        } else {
            let mut result = check(threshold,"missing",if weekly.is_some() {
                "Weekly guard enabled but provider has no usable weekly quota snapshot; falling back to the normal threshold."
            } else { "Provider has no usable finite quota data." }.into());
            result["quotaTypes"] =
                json!(types.iter().map(|pool| pool["type"].clone()).collect::<Vec<_>>());
            result
        }
    };
    if let Some(enabled) = weekly {
        result["enabled"] = json!(enabled);
    }
    result
}

fn rule(rule: &Value, options: &Value) -> Value {
    let state = state(&rule["provider"], options);
    let enabled = truthy(&rule["weeklyGuard"]["enabled"]);
    let mut weekly = not_checked(&rule["weeklyGuard"]["minimumRemainingPercent"]);
    weekly["enabled"] = json!(enabled);
    let mut decision = json!({
        "provider":rule["provider"],"ruleEnabled":rule["enabled"],
        "providerEnabled":state["enabled"],"providerAvailable":state["available"],
        "eligible":false,"selected":false,
        "normalThreshold":not_checked(&rule["minimumRemainingPercent"]),"weeklyGuard":weekly,"warnings":[]
    });
    let early = if !truthy(&rule["enabled"]) {
        Some("Routing rule is disabled.".into())
    } else if !truthy(&state["enabled"]) {
        Some("Provider is disabled.".into())
    } else if !truthy(&state["available"]) {
        Some(
            availability(&state)
                .map(|value| text(&value))
                .unwrap_or("Provider is unavailable.".into()),
        )
    } else {
        None
    };
    if let Some(reason) = early {
        decision["reason"] = json!(reason);
        decision["availabilityReason"] = availability(&state).unwrap_or_else(super::absent);
        return decision;
    }
    let quota = quota(&rule["provider"], options);
    let normal = quota_check(quota, &rule["minimumRemainingPercent"], None);
    let weekly = quota_check(quota, &rule["weeklyGuard"]["minimumRemainingPercent"], Some(enabled));
    let reason = if normal["status"] != "passed" && normal["status"] != "unlimited" {
        normal["reason"].clone()
    } else if weekly["status"] == "failed" {
        weekly["reason"].clone()
    } else {
        decision["eligible"] = json!(true);
        json!("Provider passed availability, normal quota, and weekly guard checks.")
    };
    if enabled && weekly["status"] == "missing" {
        decision["warnings"] = json!([weekly["reason"]]);
    }
    decision["reason"] = reason;
    decision["normalThreshold"] = normal;
    decision["weeklyGuard"] = weekly;
    decision
}

fn resolve(routing: &Value, options: &Value) -> Value {
    let mut warnings = Vec::new();
    if !truthy(&options["quotaData"]) {
        warnings
            .push(json!("Quota cache is missing; normal auto routing rules require quota data."));
    } else if truthy(&options["quotaStale"]) {
        let suffix = if truthy(&options["quotaData"]["lastUpdated"]) {
            format!(" Last updated: {}.", text(&options["quotaData"]["lastUpdated"]))
        } else {
            String::new()
        };
        warnings.push(json!(format!(
            "Quota cache is stale; selection used the cached provider quota snapshot.{suffix}"
        )));
    }
    let mut decisions = Vec::new();
    for candidate in array(&routing["rules"]) {
        let mut decision = rule(candidate, options);
        if decision["eligible"] == true {
            decision["selected"] = json!(true);
            warnings.extend_from_slice(array(&decision["warnings"]));
            decisions.push(decision);
            return json!({"provider":candidate["provider"],"selectedByAuto":true,"fallbackUsed":false,"decisions":decisions,"warnings":warnings});
        }
        decisions.push(decision);
    }
    let provider = &routing["fallbackProvider"];
    let state = state(provider, options);
    let fallback_warnings = if usable(quota(provider, options)) {
        Vec::new()
    } else {
        vec![json!(format!(
            "Fallback provider '{}' is being considered without usable quota data.",
            text(provider)
        ))]
    };
    warnings.extend_from_slice(&fallback_warnings);
    let reason = if !truthy(&state["enabled"]) {
        "Fallback provider is disabled.".into()
    } else if !truthy(&state["available"]) {
        availability(&state)
            .map(|value| text(&value))
            .unwrap_or("Fallback provider is unavailable.".into())
    } else {
        format!("Fallback provider '{}' is enabled and available.", text(provider))
    };
    let mut fallback = json!({"provider":provider,"used":false,"providerEnabled":state["enabled"],"providerAvailable":state["available"],"reason":reason,"warnings":fallback_warnings});
    let mut result = json!({"selectedByAuto":true,"fallbackUsed":false,"decisions":decisions,"warnings":warnings});
    if truthy(&state["enabled"]) && truthy(&state["available"]) {
        fallback["used"] = json!(true);
        fallback["reason"] = json!(format!(
            "No auto provider rule passed; using fallback provider '{}'.",
            text(provider)
        ));
        result["provider"] = provider.clone();
        result["fallbackUsed"] = json!(true);
    } else {
        let reasons = decisions
            .iter()
            .map(|decision| {
                format!("{}: {}", text(&decision["provider"]), text(&decision["reason"]))
            })
            .collect::<Vec<_>>()
            .join("; ");
        result["error"] = json!(format!(
            "Auto provider routing failed. {reasons}; fallback {}: {reason}",
            text(provider)
        ));
    }
    result["fallback"] = fallback;
    result
}

fn usage_error(error: &Value) -> bool {
    if !truthy(error) {
        return false;
    }
    let source = concat!(
        "hit your usage limit|usage[_ ]limit[_ ]reached|usage limit reached|\\b\\d+-hour limit reached|",
        "\\bweekly limit reached|you've hit your limit|credit balance is too low|premium requests? (allowance|limit|quota)|",
        "quota (exceeded|exhausted)|exceeded your (current )?quota|insufficient[_ ]quota|",
        "rate[_ ]limit(ed|[_ ]exceeded|[_ ]error)?|too many requests"
    );
    regress::Regex::with_flags(source, "i").unwrap().find(&text(error)).is_some()
}

fn reset(error: &Value, now: f64) -> Value {
    let error = text(error);
    if error.is_empty() {
        return Value::Null;
    }
    let re = regex::Regex::new(r"(?i)retry[- ]after:?\s*(\d{1,8})\s*(?:s|sec|secs|seconds?)?\b")
        .unwrap();
    if let Some(hit) = re.captures(&error) {
        return json!({"at":numeric(now+hit[1].parse::<f64>().unwrap()*1000.0)});
    }
    let re = regex::Regex::new(r"(?i)limit reached\s*\|\s*(\d{10,13})\b").unwrap();
    if let Some(hit) = re.captures(&error) {
        let epoch = hit[1].parse::<f64>().unwrap();
        return json!({"at":numeric(if epoch < 10000000000.0 { epoch*1000.0 } else { epoch })});
    }
    let re = regex::Regex::new(
        r"\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b",
    )
    .unwrap();
    let iso = re.captures(&error).map(|hit| hit[1].to_string());
    let re = regex::Regex::new(r"(?i)try again at ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}(?::\d{2})?\s*[AP]M)").unwrap();
    let local = re.captures(&error).map(|hit| format!("{}, {} {}", &hit[1], &hit[2], &hit[3]));
    let re = regex::Regex::new(r"(?i)(?:try again|retry|resets?)\s+in\s+([^.;\n]+)").unwrap();
    let mut duration = 0.0;
    if let Some(hit) = re.captures(&error) {
        let units =
            regex::Regex::new(r"(?i)(\d+(?:\.\d+)?)\s*(second|sec|minute|min|hour|hr|day)s?\b")
                .unwrap();
        for part in units.captures_iter(&hit[1]) {
            let factor = match part[2].to_ascii_lowercase().as_str() {
                "second" | "sec" => 1000.0,
                "minute" | "min" => 60000.0,
                "hour" | "hr" => 3600000.0,
                _ => 86400000.0,
            };
            duration += part[1].parse::<f64>().unwrap() * factor;
        }
    }
    json!({"iso":iso,"local":local,"at":if duration > 0.0 { numeric(now+duration) } else { Value::Null }})
}

pub(super) fn call(operation: &str, args: &Value) -> Result<Value, String> {
    Ok(match operation {
        "resolveAutoAgentProvider" => resolve(&args[0], &args[1]),
        "resolveDefaultAgentProvider" => {
            if args[0]["features"]["autoAgentProviderRouting"] == true {
                resolve(&args[0]["agentProviderRouting"]["auto"], &args[1])
            } else {
                json!({"provider":args[0]["defaultProvider"],"selectedByAuto":false,"fallbackUsed":false,"decisions":[],"warnings":[]})
            }
        }
        "isConcreteAgentProvider" => json!(concrete(&args[0])),
        "quotaPercent" => numeric(percent(&args[0], false)),
        "quotaUsedPercent" => numeric(percent(&args[0], true)),
        "quotaIndexes" => json!(array(&args[0])
            .iter()
            .enumerate()
            .filter(|(_, pool)| truthy(&pool["isUnlimitedEntitlement"]) == truthy(&args[1]))
            .map(|(index, _)| index)
            .collect::<Vec<_>>()),
        "tightestQuotaIndex" => json!(tightest(array(&args[0]), true)),
        "mostConstrainedQuota" => {
            let mut best: Option<(usize, usize, f64)> = None;
            for (index, provider) in array(&args[0]["providers"]).iter().enumerate() {
                if truthy(&provider["error"]) {
                    continue;
                }
                if !args[1].is_null()
                    && !undefined(&args[1])
                    && !array(&args[1]).contains(&provider["id"])
                {
                    continue;
                }
                if let Some(pool) = tightest(array(&provider["quotaTypes"]), true) {
                    let remaining =
                        percent(&provider["quotaTypes"][pool]["remainingPercentage"], false);
                    if best.is_none_or(|(_, _, prior)| remaining < prior) {
                        best = Some((index, pool, remaining));
                    }
                }
            }
            best.map(|(provider,pool,remaining)| json!({"provider":provider,"pool":pool,"remainingPercent":numeric(remaining),
                "usedPercent":numeric(percent(&args[0]["providers"][provider]["quotaTypes"][pool]["remainingPercentage"],true))})).unwrap_or(Value::Null)
        }
        "isUsageLimitError" => json!(usage_error(&args[0])),
        "usageResetAt" => reset(&args[0], number(&args[1])),
        "exhaustedQuotaResetAt" => {
            let now = number(&args[1]);
            let mut latest: Option<f64> = None;
            for pool in array(&args[0]) {
                if truthy(&pool["isUnlimitedEntitlement"])
                    || truthy(&pool["usageAllowedWithExhaustedQuota"])
                    || undefined(&pool["remainingPercentage"])
                    || number(&pool["remainingPercentage"]) > 0.0
                {
                    continue;
                }
                let reset = number(&pool["parsedResetAt"]);
                if !reset.is_finite() || reset <= now {
                    continue;
                }
                if latest.is_none_or(|latest| reset > latest) {
                    latest = Some(reset);
                }
            }
            json!(latest)
        }
        "usageRetryValid" => json!(
            truthy(&args[0])
                && args[0].is_object()
                && string(&args[0]["wakeupId"])
                && string(&args[0]["firesAt"])
        ),
        "usageWaitValid" => json!(
            args[0] == "failed"
                && string(&args[1]["firesAt"])
                && truthy(&args[1]["resetsAt"])
                && args[2] == true
        ),
        _ => return Err(format!("Unknown provider helper: {operation}")),
    })
}
