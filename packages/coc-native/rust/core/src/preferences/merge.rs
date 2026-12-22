//! PATCH and import merges (`merge-policy.ts`).

use super::schema::{validate_global_preferences, validate_per_repo_preferences};
use super::value::{obj_set, spread, Val};
use super::ToolPolicy;

/// The merged preferences and the validated patch that went into them.
#[derive(Clone, Debug, PartialEq)]
pub struct PatchResult {
    pub preferences: Val,
    pub patch: Val,
}

/// `{ ...a, ...b }`.
fn spread2(a: Option<&Val>, b: Option<&Val>) -> Val {
    let mut out = Vec::new();
    spread(&mut out, a);
    spread(&mut out, b);
    Val::Obj(out)
}

fn truthy(v: Option<&Val>) -> bool {
    v.is_some_and(Val::truthy)
}

/// `merged[key] = { ...current[key], ...patch[key] }` when both are truthy.
fn deep_merge(merged: &mut Val, current: &Val, patch: &Val, key: &str) -> bool {
    if truthy(patch.get(key)) && truthy(current.get(key)) {
        merged.set(key, spread2(current.get(key), patch.get(key)));
        return true;
    }
    false
}

/// Deletes `merged[key][mode]` where `clear` holds, then `merged[key]` when it
/// has no keys left. The validated patch shares the object with `merged` when
/// it was not deep-merged, so it sees the same deletes.
fn clear_modes(
    merged: &mut Val,
    patch: &mut Val,
    key: &str,
    shares_patch: bool,
    modes: &[&str],
    clear: impl Fn(&Val) -> bool,
) {
    let Some(value) = merged.get_mut(key) else { return };
    if !value.truthy() {
        return;
    }
    for mode in modes {
        if value.get(mode).is_some_and(&clear) {
            value.remove(mode);
        }
    }
    let empty = value.key_count() == 0;
    if shares_patch {
        let cleaned = value.clone();
        patch.set(key, cleaned);
    }
    if empty {
        merged.remove(key);
    }
}

/// `applyRepoPreferencesPatch`.
pub fn apply_repo_preferences_patch(
    existing: Option<&Val>,
    raw_patch: &Val,
    policy: &ToolPolicy,
) -> PatchResult {
    let empty = Val::empty_obj();
    let current = existing.filter(|v| !v.nullish()).unwrap_or(&empty);
    let mut patch = validate_per_repo_preferences(raw_patch, policy);
    let raw = if raw_patch.is_obj() { raw_patch } else { &empty };
    let mut merged = spread2(Some(current), Some(&patch));

    let skills_merged = deep_merge(&mut merged, current, &patch, "lastSkills");
    let skills_shared = patch.get("lastSkills").is_some() && !skills_merged;
    clear_modes(
        &mut merged,
        &mut patch,
        "lastSkills",
        skills_shared,
        &["task", "ask"],
        |v| matches!(v, Val::Arr(items) if items.is_empty()),
    );

    deep_merge(&mut merged, current, &patch, "skillUsageMap");
    deep_merge(&mut merged, current, &patch, "commitSkillUsageMap");
    deep_merge(&mut merged, current, &patch, "lastModels");

    let models_merged = deep_merge(&mut merged, current, &patch, "defaultModels");
    let models_shared = patch.get("defaultModels").is_some() && !models_merged;
    clear_modes(
        &mut merged,
        &mut patch,
        "defaultModels",
        models_shared,
        &["task", "ask", "note", "schedule", "followUp", "memory"],
        |v| *v == Val::Str(String::new()),
    );
    if raw.get("defaultModel") == Some(&Val::Str(String::new())) {
        merged.remove("defaultModel");
    }

    deep_merge(&mut merged, current, &patch, "activityFilters");

    if truthy(patch.get("notesGit")) && truthy(current.get("notesGit")) {
        let (c, p) = (current.get("notesGit"), patch.get("notesGit"));
        let mut next = Vec::new();
        spread(&mut next, c);
        spread(&mut next, p);
        let auto = match p.and_then(|p| p.get("autoCommit")) {
            Some(v) if !v.nullish() => v.clone(),
            _ => c.and_then(|c| c.get("autoCommit")).cloned().unwrap_or(Val::Undef),
        };
        obj_set(&mut next, "autoCommit", auto);
        merged.set("notesGit", Val::Obj(next));
    }

    if matches!(raw.get("linkedRepoIds"), Some(Val::Arr(items)) if items.is_empty()) {
        merged.remove("linkedRepoIds");
    }

    PatchResult { preferences: merged, patch }
}

/// `applyGlobalPreferencesPatch`.
pub fn apply_global_preferences_patch(existing: Option<&Val>, raw_patch: &Val) -> PatchResult {
    let empty = Val::empty_obj();
    let current = existing.filter(|v| !v.nullish()).unwrap_or(&empty);
    let patch = validate_global_preferences(raw_patch);
    let mut merged = spread2(Some(current), Some(&patch));

    deep_merge(&mut merged, current, &patch, "activityFilters");

    if truthy(patch.get("promptAutocomplete")) && truthy(current.get("promptAutocomplete")) {
        let (c, p) = (current.get("promptAutocomplete"), patch.get("promptAutocomplete"));
        let mut next = Vec::new();
        spread(&mut next, c);
        spread(&mut next, p);
        let (c_ai, p_ai) = (c.and_then(|c| c.get("ai")), p.and_then(|p| p.get("ai")));
        let ai = if truthy(p_ai) || truthy(c_ai) {
            let or_empty = |v: Option<&Val>| v.filter(|v| !v.nullish()).cloned();
            spread2(or_empty(c_ai).as_ref(), or_empty(p_ai).as_ref())
        } else {
            Val::Undef
        };
        obj_set(&mut next, "ai", ai);
        merged.set("promptAutocomplete", Val::Obj(next));
    }

    PatchResult { preferences: merged, patch }
}
