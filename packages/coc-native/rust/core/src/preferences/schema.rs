//! The preference schemas, with Zod 4's semantics (see the module docs).

use super::value::Val;
use super::{ToolPolicy, AUTO_PULL_MAX_INTERVAL_MINUTES, RALPH_MAX_ITERATIONS_LIMIT};

/// `Err` is a Zod issue; `Ok(None)` is `undefined`.
type R = Result<Option<Val>, ()>;

/// `.optional()`: an absent value is `undefined` without running `f`.
fn opt(value: Option<&Val>, f: impl FnOnce(&Val) -> R) -> R {
    match value {
        None | Some(Val::Undef) => Ok(None),
        Some(v) => f(v),
    }
}

/// `.catch(undefined)`.
fn caught(result: R) -> R {
    result.or(Ok(None))
}

fn some(v: Val) -> R {
    Ok(Some(v))
}

/// Zod string lengths count code points.
fn code_points(s: &str) -> usize {
    s.chars().count()
}

fn string(v: &Val) -> R {
    match v {
        Val::Str(_) => some(v.clone()),
        _ => Err(()),
    }
}

fn string_len(v: &Val, min: usize, max: usize) -> R {
    match v {
        Val::Str(s) if (min..=max).contains(&code_points(s)) => some(v.clone()),
        _ => Err(()),
    }
}

fn boolean(v: &Val) -> R {
    match v {
        Val::Bool(_) => some(v.clone()),
        _ => Err(()),
    }
}

fn one_of(v: &Val, allowed: &[&str]) -> R {
    match v {
        Val::Str(s) if allowed.contains(&s.as_str()) => some(v.clone()),
        _ => Err(()),
    }
}

/// `z.number().int().min(min).max(max)`: a safe integer in range.
fn int(v: &Val, min: f64, max: f64) -> R {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    match v {
        Val::Num(n) if n.is_finite() && n.fract() == 0.0 && n.abs() <= MAX_SAFE => {
            if *n >= min && *n <= max {
                some(v.clone())
            } else {
                Err(())
            }
        }
        _ => Err(()),
    }
}

fn array(v: &Val) -> Result<&[Val], ()> {
    match v {
        Val::Arr(items) => Ok(items),
        _ => Err(()),
    }
}

/// Strings of an array, in order.
fn strings(items: &[Val]) -> impl Iterator<Item = &str> {
    items.iter().filter_map(Val::as_str)
}

fn str_array<'a>(items: impl Iterator<Item = &'a str>) -> Val {
    Val::Arr(items.map(|s| Val::Str(s.to_owned())).collect())
}

/// `Array.from(new Set(items))`.
fn dedupe<'a>(items: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

/// A `z.object({...}).strip()` being parsed: shape order, unknown keys gone.
struct Shape<'a> {
    input: &'a [(String, Val)],
    out: Vec<(String, Val)>,
}

impl<'a> Shape<'a> {
    fn new(v: &'a Val) -> Result<Self, ()> {
        match v {
            Val::Obj(entries) => Ok(Shape { input: entries, out: Vec::new() }),
            _ => Err(()),
        }
    }

    fn get(&self, key: &str) -> Option<&'a Val> {
        self.input.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    /// A value is kept; `undefined` keeps a slot only when the key was given.
    fn field(&mut self, key: &str, result: R) -> Result<(), ()> {
        match result? {
            Some(v) => self.out.push((key.to_owned(), v)),
            None if self.get(key).is_some() => self.out.push((key.to_owned(), Val::Undef)),
            None => {}
        }
        Ok(())
    }

    fn finish(self) -> Val {
        Val::Obj(self.out)
    }
}

/// `dropIfEmpty`: `undefined` slots removed, `undefined` when nothing is left.
fn drop_if_empty(v: Val) -> Option<Val> {
    match v {
        Val::Obj(mut entries) => {
            entries.retain(|(_, v)| *v != Val::Undef);
            (!entries.is_empty()).then_some(Val::Obj(entries))
        }
        other => Some(other),
    }
}

/// One field's schema.
type Check<'a> = &'a dyn Fn(&Val) -> R;

/// A shape of fields that are all `<schema>.optional().catch(undefined)`.
fn caught_fields(v: &Val, fields: &[(&str, Check<'_>)]) -> Result<Val, ()> {
    let mut shape = Shape::new(v)?;
    for (key, f) in fields {
        let input = shape.get(key);
        shape.field(key, caught(opt(input, f)))?;
    }
    Ok(shape.finish())
}

/// `z.record(z.string(), z.unknown())` kept to non-empty keys whose value
/// passes `keep`; `undefined` when none do.
fn record(v: &Val, keep: impl Fn(&Val) -> Option<Val>) -> R {
    let Val::Obj(entries) = v else { return Err(()) };
    let out: Vec<(String, Val)> = entries
        .iter()
        .filter(|(k, _)| !k.is_empty())
        .filter_map(|(k, v)| keep(v).map(|v| (k.clone(), v)))
        .collect();
    Ok((!out.is_empty()).then_some(Val::Obj(out)))
}

// ── Per-repo ────────────────────────────────────────────────────────────────

/// `lastSkillsMode`: a non-empty string becomes `[s]`, an array keeps its
/// non-empty strings, anything else is `undefined`.
fn last_skills_mode(v: &Val) -> R {
    match v {
        Val::Str(s) if code_points(s) >= 1 => some(str_array(std::iter::once(s.as_str()))),
        Val::Arr(items) => some(str_array(strings(items).filter(|s| !s.is_empty()))),
        _ => Ok(None),
    }
}

fn last_skills(v: &Val) -> R {
    let mut shape = Shape::new(v)?;
    for key in ["task", "ask"] {
        let input = shape.get(key);
        shape.field(key, opt(input, last_skills_mode))?;
    }
    Ok(drop_if_empty(shape.finish()))
}

fn last_models(v: &Val) -> R {
    Ok(drop_if_empty(caught_fields(v, &[("task", &string), ("ask", &string), ("note", &string)])?))
}

fn default_models(v: &Val) -> R {
    let max100 = |v: &Val| string_len(v, 0, 100);
    let fields: Vec<(&str, Check<'_>)> =
        ["task", "ask", "note", "schedule", "followUp", "memory", "quickAsk"]
            .into_iter()
            .map(|k| (k, &max100 as Check<'_>))
            .collect();
    Ok(drop_if_empty(caught_fields(v, &fields)?))
}

fn string_record(v: &Val) -> R {
    record(v, |v| matches!(v, Val::Str(_)).then(|| v.clone()))
}

/// `remoteUrl` / `branch`: trimmed; blank or non-string is `undefined`.
fn trimmed(v: Option<&Val>, max: usize) -> R {
    let pre = match v {
        Some(Val::Str(s)) => {
            let t = js_trim(s);
            (!t.is_empty()).then(|| Val::Str(t.to_owned()))
        }
        _ => None,
    };
    caught(opt(pre.as_ref(), |v| string_len(v, 0, max)))
}

fn notes_git(v: &Val) -> R {
    let mut shape = Shape::new(v)?;
    let enabled = shape.get("enabled");
    shape.field("enabled", enabled.map_or(Err(()), boolean))?;
    let auto = shape.get("autoCommit");
    shape.field(
        "autoCommit",
        caught(opt(auto, |v| {
            let mut inner = Shape::new(v)?;
            let enabled = inner.get("enabled");
            inner.field("enabled", enabled.map_or(Err(()), boolean))?;
            let interval = inner.get("intervalMs");
            inner.field("intervalMs", caught(opt(interval, |v| int(v, 1.0, f64::INFINITY))))?;
            some(inner.finish())
        })),
    )?;
    let remote = shape.get("remoteUrl");
    shape.field("remoteUrl", trimmed(remote, 2048))?;
    let branch = shape.get("branch");
    shape.field("branch", trimmed(branch, 255))?;
    some(shape.finish())
}

fn activity_filters(v: &Val) -> R {
    Ok(drop_if_empty(caught_fields(v, &[("statusFilter", &string), ("typeFilter", &string)])?))
}

fn sync(v: &Val) -> R {
    let interval = |v: &Val| int(v, 1.0, f64::INFINITY);
    some(caught_fields(v, &[("gitRemote", &string), ("intervalMinutes", &interval)])?)
}

fn auto_pull(v: &Val) -> R {
    let mut shape = Shape::new(v)?;
    let enabled = shape.get("enabled");
    shape.field("enabled", enabled.map_or(Err(()), boolean))?;
    let interval = shape.get("intervalMinutes");
    shape.field(
        "intervalMinutes",
        interval.map_or(Err(()), |v| int(v, 1.0, f64::from(AUTO_PULL_MAX_INTERVAL_MINUTES))),
    )?;
    some(shape.finish())
}

fn dreams(v: &Val) -> R {
    Ok(drop_if_empty(caught_fields(v, &[("enabled", &boolean)])?))
}

fn required<'a>(shape: &Shape<'a>, key: &str) -> Result<&'a Val, ()> {
    shape.get(key).ok_or(())
}

fn script_template(v: &Val) -> Result<Val, ()> {
    let mut shape = Shape::new(v)?;
    shape.field("id", string_len(required(&shape, "id")?, 1, usize::MAX))?;
    shape.field("name", string(required(&shape, "name")?))?;
    shape.field("scriptPath", string(required(&shape, "scriptPath")?))?;
    for key in ["args", "workingDirectory", "model"] {
        let input = shape.get(key);
        shape.field(key, opt(input, string))?;
    }
    let pause = shape.get("pauseOnFailure");
    shape.field("pauseOnFailure", opt(pause, boolean))?;
    Ok(shape.finish())
}

fn skill_template(v: &Val) -> Result<Val, ()> {
    let mut shape = Shape::new(v)?;
    shape.field("id", string_len(required(&shape, "id")?, 1, usize::MAX))?;
    let name = shape.get("name");
    shape.field("name", opt(name, string))?;
    shape.field("model", string(required(&shape, "model")?))?;
    shape.field("mode", one_of(required(&shape, "mode")?, &["ask", "task"]))?;
    let skills = array(required(&shape, "skills")?)?;
    shape.field("skills", some(str_array(strings(skills))))?;
    Ok(shape.finish())
}

fn enabled_mcp_tools(v: &Val) -> R {
    record(v, |tools| match tools {
        Val::Arr(items) => Some(str_array(strings(items).filter(|s| !s.is_empty()))),
        _ => None,
    })
}

/// `String.prototype.trim` (ECMAScript white space and line terminators).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200A}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202F}'
                    | '\u{205F}'
                    | '\u{3000}'
                    | '\u{FEFF}'
        )
    })
}

fn notes_roots(items: &[Val], max: usize) -> Val {
    let roots: Vec<String> = strings(items)
        .filter(|r| {
            let len = r.encode_utf16().count();
            len > 0 && len <= 500
        })
        .map(|r| r.replace('\\', "/").trim_end_matches('/').to_owned())
        .filter(|r| {
            !r.is_empty() && !r.starts_with('/') && !r.starts_with("..") && !r.contains("/../")
        })
        .collect();
    str_array(dedupe(roots.iter().map(String::as_str)).into_iter().take(max))
}

fn per_repo(v: &Val, policy: &ToolPolicy) -> Result<Val, ()> {
    let mut s = Shape::new(v)?;
    let removed = |name: &str| policy.removed_llm_tools.iter().any(|r| r == name);
    macro_rules! field {
        ($key:literal, $f:expr) => {{
            let input = s.get($key);
            s.field($key, $f(input))?;
        }};
    }
    field!("lastModel", |i| opt(i, string));
    field!("lastModels", |i| opt(i, last_models));
    field!("lastDepth", |i| opt(i, |v| one_of(v, &["deep", "normal"])));
    field!("lastEffort", |i| opt(i, |v| one_of(v, &["very-low", "low", "medium", "high"])));
    field!("lastSkills", |i| opt(i, last_skills));
    field!("skillUsageMap", |i| opt(i, string_record));
    field!("commitSkillUsageMap", |i| opt(i, string_record));
    field!("linkedRepoIds", |i| opt(i, |v| some(str_array(
        strings(array(v)?).filter(|s| !s.is_empty())
    ))));
    field!("scriptTemplates", |i| opt(i, |v| some(Val::Arr(
        array(v)?.iter().filter_map(|e| script_template(e).ok()).collect()
    ))));
    field!("skillTemplates", |i| opt(i, |v| some(Val::Arr(
        array(v)?.iter().filter_map(|e| skill_template(e).ok()).collect()
    ))));
    field!("filesViewMode", |i| opt(i, |v| one_of(v, &["flat", "tree"])));
    field!("notesGit", |i| caught(opt(i, notes_git)));
    field!("activityFilters", |i| opt(i, activity_filters));
    field!("disabledLlmTools", |i| opt(i, |v| some(str_array(
        strings(array(v)?).filter(|s| !s.is_empty() && !removed(s))
    ))));
    field!("approvalRequiredLlmTools", |i| opt(i, |v| some(str_array(
        dedupe(strings(array(v)?).filter(|s| {
            !s.is_empty() && !removed(s) && !policy.non_gateable_llm_tools.iter().any(|n| n == s)
        }))
        .into_iter()
    ))));
    field!("approvalOptOutLlmTools", |i| opt(i, |v| some(str_array(
        dedupe(strings(array(v)?).filter(|s| {
            *s == "mcp_call" || policy.default_approval_required_llm_tools.iter().any(|d| d == s)
        }))
        .into_iter()
    ))));
    field!("defaultModel", |i| opt(i, |v| string_len(v, 0, 100)));
    field!("defaultModels", |i| opt(i, default_models));
    field!("lastChatProvider", |i| opt(i, |v| one_of(
        v,
        &["copilot", "codex", "claude", "freehand", "auto"]
    )));
    field!("maxRalphIterations", |i| opt(i, |v| int(
        v,
        1.0,
        f64::from(RALPH_MAX_ITERATIONS_LIMIT)
    )));
    field!("additionalNotesRoots", |i| opt(i, |v| some(notes_roots(
        array(v)?,
        policy.max_additional_notes_roots
    ))));
    field!("sync", |i| opt(i, sync));
    field!("autoPull", |i| caught(opt(i, auto_pull)));
    field!("dreams", |i| caught(opt(i, dreams)));
    field!("enabledMcpTools", |i| opt(i, enabled_mcp_tools));
    Ok(s.finish())
}

/// Drops top-level `undefined` slots, as the validators did.
fn without_undefined(v: Val) -> Val {
    match v {
        Val::Obj(mut entries) => {
            entries.retain(|(_, v)| *v != Val::Undef);
            Val::Obj(entries)
        }
        other => other,
    }
}

/// `validatePerRepoPreferences`: sanitized per-repo preferences; `{}` for a
/// non-object or when any strict field fails.
pub fn validate_per_repo_preferences(raw: &Val, policy: &ToolPolicy) -> Val {
    per_repo(raw, policy).map(without_undefined).unwrap_or_else(|()| Val::empty_obj())
}

// ── Global ──────────────────────────────────────────────────────────────────

/// Non-empty strings of an array; `undefined` when there are none.
fn non_empty_list(v: &Val, unique_max: Option<usize>, keep: impl Fn(&str) -> bool) -> R {
    let kept = strings(array(v)?).filter(|s| keep(s));
    let list: Vec<&str> = match unique_max {
        Some(max) => dedupe(kept).into_iter().take(max).collect(),
        None => kept.collect(),
    };
    Ok((!list.is_empty()).then(|| str_array(list.into_iter())))
}

/// `/^(?:repo|group):.+/`.
fn pinned_scope(s: &str) -> bool {
    let rest = s.strip_prefix("repo:").or_else(|| s.strip_prefix("group:"));
    rest.and_then(|r| r.chars().next())
        .is_some_and(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

fn global_activity_filters(v: &Val) -> R {
    let excluded = |v: &Val| some(str_array(strings(array(v)?).filter(|s| !s.is_empty())));
    Ok(drop_if_empty(caught_fields(
        v,
        &[("workspace", &string), ("myWorkExcludedTypes", &excluded)],
    )?))
}

fn prompt_autocomplete_ai(v: &Val) -> R {
    let model = |v: &Val| string_len(v, 1, 100);
    let debounce = |v: &Val| int(v, 100.0, 5000.0);
    let timeout = |v: &Val| int(v, 100.0, 10000.0);
    let history = |v: &Val| int(v, 1.0, 50.0);
    let chars = |v: &Val| int(v, 20.0, 500.0);
    Ok(drop_if_empty(caught_fields(
        v,
        &[
            ("enabled", &boolean),
            ("model", &model),
            ("debounceMs", &debounce),
            ("timeoutMs", &timeout),
            ("maxHistoryItems", &history),
            ("maxCompletionChars", &chars),
            ("includeGlobalHistory", &boolean),
        ],
    )?))
}

fn prompt_autocomplete(v: &Val) -> R {
    let mut shape = Shape::new(v)?;
    let enabled = shape.get("enabled");
    shape.field("enabled", enabled.map_or(Err(()), boolean))?;
    let ai = shape.get("ai");
    shape.field("ai", caught(opt(ai, prompt_autocomplete_ai)))?;
    some(shape.finish())
}

fn html_embed(v: &Val) -> R {
    let mut shape = Shape::new(v)?;
    let enabled = shape.get("enabled");
    shape.field("enabled", enabled.map_or(Err(()), boolean))?;
    some(shape.finish())
}

fn global(v: &Val) -> Result<Val, ()> {
    let progress = |v: &Val| {
        Ok(drop_if_empty(caught_fields(
            v,
            &[
                ("hasUsedChat", &boolean),
                ("hasRunWorkflow", &boolean),
                ("settingsVisited", &boolean),
                ("dismissed", &boolean),
                ("hasCompletedTour", &boolean),
            ],
        )?))
    };
    let theme = |v: &Val| one_of(v, &["light", "dark", "auto"]);
    // coc-shared/i18n LANGUAGE_SETTINGS: absent or 'auto' follows the device.
    let language = |v: &Val| one_of(v, &["auto", "en", "zh-Hans"]);
    let plain_list = |v: &Val| non_empty_list(v, None, |s| !s.is_empty());
    let recent = |v: &Val| non_empty_list(v, Some(8), |s| !s.is_empty());
    let pinned = |v: &Val| non_empty_list(v, Some(8), pinned_scope);
    let links = |v: &Val| record(v, |v| matches!(v, Val::Bool(_)).then(|| v.clone()));
    caught_fields(
        v,
        &[
            ("theme", &theme),
            ("language", &language),
            ("reposSidebarCollapsed", &boolean),
            ("gitGroupOrder", &plain_list),
            ("repoTabOrder", &plain_list),
            ("recentRemotes", &recent),
            ("pinnedScopes", &pinned),
            ("hasSeenWelcome", &boolean),
            ("onboardingProgress", &progress),
            ("dismissedTips", &plain_list),
            ("activityFilters", &global_activity_filters),
            ("diffWordWrap", &boolean),
            ("linkHandlers", &links),
            ("htmlEmbed", &html_embed),
            ("promptAutocomplete", &prompt_autocomplete),
        ],
    )
}

/// `validateGlobalPreferences`: sanitized global preferences; `{}` for a
/// non-object.
pub fn validate_global_preferences(raw: &Val) -> Val {
    global(raw).map(without_undefined).unwrap_or_else(|()| Val::empty_obj())
}

/// `normalizeGlobalPreferencesForRead`: someone who saw the welcome modal
/// before the tour existed counts as having completed the tour.
pub fn normalize_global_preferences_for_read(global: &Val) -> Val {
    let progress = global.get("onboardingProgress");
    let flag = |key: &str| progress.and_then(|p| p.get(key)) == Some(&Val::Bool(true));
    if global.get("hasSeenWelcome") == Some(&Val::Bool(true))
        && !flag("dismissed")
        && !flag("hasCompletedTour")
    {
        let mut out = Vec::new();
        super::value::spread(&mut out, Some(global));
        let mut next = Vec::new();
        super::value::spread(&mut next, progress);
        super::value::obj_set(&mut next, "hasCompletedTour", Val::Bool(true));
        super::value::obj_set(&mut out, "onboardingProgress", Val::Obj(next));
        return Val::Obj(out);
    }
    global.clone()
}
