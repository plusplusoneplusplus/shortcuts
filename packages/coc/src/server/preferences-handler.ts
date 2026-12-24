/**
 * Preferences for coc: the native store (`@plusplusoneplusplus/coc-native`,
 * `rust/core/src/preferences/`) bound to coc's LLM tool registry, plus the
 * pieces that stay here because they belong to coc:
 * - the tool policy (removed, non-gateable and default-gated tool names, the
 *   notes-root limit) that validation filters with;
 * - `onRepoPreferencesChanged` listeners, fired after every repo write;
 * - the effective disabled / approval tool lists, which use registry defaults;
 * - live sync/work-item side effects (`preferences/live-effects.ts`).
 */

import {
    applyRepoPreferencesPatch as nativeApplyRepoPreferencesPatch,
    readRepoPreferences as nativeReadRepoPreferences,
    resolveDefaultModel as nativeResolveDefaultModel,
    updateRepoPreferences as nativeUpdateRepoPreferences,
    validatePerRepoPreferences as nativeValidatePerRepoPreferences,
    writeRepoPreferences as nativeWriteRepoPreferences,
    type DefaultModelMode,
    type PerRepoPreferences,
    type PreferencesPatchResult,
    type PreferencesToolPolicy,
} from '@plusplusoneplusplus/coc-native';
import {
    DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS,
    getEffectiveDefaultDisabledTools,
    getRemovedLlmToolNames,
    NON_GATEABLE_LLM_TOOLS,
} from './llm-tools/llm-tool-registry';
import { MAX_ADDITIONAL_NOTES_ROOTS } from '@plusplusoneplusplus/coc-native';

export {
    applyGlobalPreferencesPatch,
    AUTO_PULL_MAX_INTERVAL_MINUTES,
    normalizeGlobalPreferencesForRead,
    PREFERENCES_FILE_NAME,
    RALPH_DEFAULT_MAX_ITERATIONS,
    RALPH_MAX_ITERATIONS_LIMIT,
    readGlobalPreferences,
    readPreferences,
    updatePreferences,
    validateGlobalPreferences,
    writePreferences,
} from '@plusplusoneplusplus/coc-native';
export type {
    DefaultModelMode,
    DefaultModelsByMode,
    GlobalPreferences,
    LastModelsByMode,
    LastSkillsByMode,
    PerRepoPreferences,
    PreferencesFile,
    PreferencesPatchResult,
    ScriptTemplateEntry,
    SkillMode,
    SkillTemplateEntry,
} from '@plusplusoneplusplus/coc-native';
export * from './preferences/live-effects';

/** backward-compat alias */
export type UserPreferences = PerRepoPreferences;

/** The registry lists per-repo validation filters with. */
const TOOL_POLICY: PreferencesToolPolicy = {
    removedLlmTools: getRemovedLlmToolNames(),
    nonGateableLlmTools: NON_GATEABLE_LLM_TOOLS,
    defaultApprovalRequiredLlmTools: DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS,
    maxAdditionalNotesRoots: MAX_ADDITIONAL_NOTES_ROOTS,
};

export interface RepoPreferencesChangedEvent {
    workspaceId: string;
    preferences: PerRepoPreferences;
}

const repoPreferenceListeners = new Set<(event: RepoPreferencesChangedEvent) => void>();

export function onRepoPreferencesChanged(listener: (event: RepoPreferencesChangedEvent) => void): () => void {
    repoPreferenceListeners.add(listener);
    return () => {
        repoPreferenceListeners.delete(listener);
    };
}

/** Tell the listeners about preferences `coc-server` saved. */
export function notifyRepoPreferencesChanged(dataDir: string, workspaceId: string): void {
    emitRepoPreferencesChanged({ workspaceId, preferences: readRepoPreferences(dataDir, workspaceId) });
}

function emitRepoPreferencesChanged(event: RepoPreferencesChangedEvent): void {
    for (const listener of repoPreferenceListeners) {
        try { listener(event); } catch { /* preference listeners are non-fatal */ }
    }
}

/** Validate and sanitize per-repo preferences. Unknown keys are silently dropped. */
export function validatePerRepoPreferences(raw: unknown): PerRepoPreferences {
    return nativeValidatePerRepoPreferences(raw, TOOL_POLICY);
}

/** backward-compat alias for validatePerRepoPreferences */
export function validatePreferences(raw: unknown): PerRepoPreferences {
    return validatePerRepoPreferences(raw);
}

/** Merge a raw PATCH into stored per-repo preferences (see coc-native). */
export function applyRepoPreferencesPatch(
    existing: PerRepoPreferences | undefined,
    rawPatch: unknown,
): PreferencesPatchResult<PerRepoPreferences> {
    return nativeApplyRepoPreferencesPatch(existing, rawPatch, TOOL_POLICY);
}

/** A repo's preferences; `{}` when the file is missing or invalid. */
export function readRepoPreferences(dataDir: string, workspaceId: string): PerRepoPreferences {
    return nativeReadRepoPreferences(dataDir, workspaceId, TOOL_POLICY);
}

/**
 * Change per-repo preferences: `change` gets the current ones and may run
 * again when another write got in first (see coc-native). Resolves with what
 * was written, after notifying `onRepoPreferencesChanged` listeners.
 */
export async function updateRepoPreferences(
    dataDir: string,
    workspaceId: string,
    change: (current: PerRepoPreferences) => PerRepoPreferences,
): Promise<PerRepoPreferences> {
    const preferences = await nativeUpdateRepoPreferences(dataDir, workspaceId, change, TOOL_POLICY);
    emitRepoPreferencesChanged({ workspaceId, preferences });
    return preferences;
}

/**
 * Validate and write per-repo preferences (atomic write-then-rename; creates
 * the directory), then notify `onRepoPreferencesChanged` listeners. Server code
 * changes them with {@link updateRepoPreferences}, which works for either owner.
 */
export function writeRepoPreferences(dataDir: string, workspaceId: string, data: PerRepoPreferences): void {
    const preferences = nativeWriteRepoPreferences(dataDir, workspaceId, data, TOOL_POLICY);
    emitRepoPreferencesChanged({ workspaceId, preferences });
}

/**
 * Resolve the per-repo default model for a given mode: `defaultModels[mode]`,
 * then `defaultModel`, then `undefined` (the caller's own default applies).
 * Callers should check `task.config.model` (explicit model) before calling this.
 */
export function resolveDefaultModel(
    dataDir: string,
    workspaceId: string,
    mode?: DefaultModelMode,
): string | undefined {
    return nativeResolveDefaultModel(dataDir, workspaceId, mode, TOOL_POLICY);
}

/**
 * Explicit per-repo preferences win; otherwise the registry defaults apply.
 */
export function readEffectiveDisabledLlmTools(dataDir: string, workspaceId: string): string[] {
    const repoPrefs = readRepoPreferences(dataDir, workspaceId);
    if (repoPrefs.disabledLlmTools !== undefined) {
        return repoPrefs.disabledLlmTools;
    }

    return getEffectiveDefaultDisabledTools();
}

/**
 * Tools that require approval for this repo: the ones the user marked, plus
 * the default-gated tools the repo has not opted out of.
 */
export function readApprovalRequiredLlmTools(dataDir: string, workspaceId: string): string[] {
    const prefs = readRepoPreferences(dataDir, workspaceId);
    const optOuts = prefs.approvalOptOutLlmTools ?? [];
    const defaults = DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS.filter(name => !optOuts.includes(name));
    return Array.from(new Set([...(prefs.approvalRequiredLlmTools ?? []), ...defaults]));
}

/**
 * Split a requested effective approval list into stored fields: default-gated
 * tools missing from it become opt-outs, and are not stored as explicit marks.
 */
export function toApprovalPreferences(requested: readonly string[]): Pick<PerRepoPreferences, 'approvalRequiredLlmTools' | 'approvalOptOutLlmTools'> {
    return {
        approvalRequiredLlmTools: requested.filter(name => !DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS.includes(name)),
        approvalOptOutLlmTools: DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS.filter(name => !requested.includes(name)),
    };
}
