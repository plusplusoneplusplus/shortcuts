/**
 * What coc's `server/agent-providers` decides about the AI providers, run
 * natively (`rust/core/src/provider_rules.rs`): when a low quota pauses the
 * queue, when a chat that hit a usage limit or was cut off by a restart
 * continues, and which model settings are valid. The caller keeps the timers,
 * wakeups, stores and provider calls. Times are Unix milliseconds.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const EXPORTS = [
    'providerQuotaPause', 'usageRetryChange', 'usageRetryPlan', 'restartResumeRecent', 'restartResumePlan', 'restartResumeChange',
    'checkAgentProvider', 'providerModelSettingsJson', 'updateProviderModelSettingsJson', 'cleanModelEffortsJson',
    'checkEffortTiersJson', 'checkEffortTiersOffered', 'modelQueryError', 'modelQueryTimeout',
] as const;

/** The exact addon slice this capability requires. */
export type NativeProviderRulesAddon = Pick<typeof Bindings, typeof EXPORTS[number]>;

let cached: NativeProviderRulesAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeProviderRules(): NativeProviderRulesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeProviderRulesAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the provider rules capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `NaN` (an unreadable date) as no time. */
const time = (ms: number | undefined): number | undefined => ms !== undefined && Number.isFinite(ms) ? ms : undefined;

export type TightestProviderQuota = Bindings.TightestProviderQuota;
export type ProviderQuotaPauseRule = Bindings.ProviderQuotaPauseRule;

/**
 * What the quota rule does to the queue now. `pausedByQuota` is undefined when
 * the queue runs, else whether this rule paused it; someone else's pause is
 * never touched.
 */
export function providerQuotaPause(quota: TightestProviderQuota | undefined, rule: ProviderQuotaPauseRule, pausedByQuota: boolean | undefined, now: number): Bindings.ProviderQuotaPauseChange {
    return loadNativeProviderRules().providerQuotaPause(quota && { ...quota, resetsAt: time(quota.resetsAt) }, rule, pausedByQuota, now);
}

/**
 * What a chat that changed (to any status but `failed`) does to its pending
 * usage-limit retry: `cancel` the plan and its wakeup, or `clear` a plan whose
 * wakeup already fired.
 */
export function usageRetryChange(status: string, firesAt: number, now: number): 'none' | 'cancel' | 'clear' {
    return loadNativeProviderRules().usageRetryChange(status, time(firesAt), now);
}

export type UsageRetryPlan = Bindings.UsageRetryPlan;

/**
 * When a chat that hit its usage limit continues. Undefined when the
 * provider's quota must be asked first: call again with `quota`, holding the
 * reset it names if any.
 */
export function usageRetryPlan(input: { previousAttempt?: number; errorReset?: number; quota?: { resetsAt?: number }; now: number; random: number }): UsageRetryPlan | undefined {
    const { previousAttempt, errorReset, quota, now, random } = input;
    return loadNativeProviderRules().usageRetryPlan(previousAttempt, errorReset, quota !== undefined, quota?.resetsAt, now, random) ?? undefined;
}

/** Whether a chat was active recently enough to resume after a restart, by the latest of the times it names. */
export function restartResumeRecent(times: readonly number[], now: number): boolean {
    return loadNativeProviderRules().restartResumeRecent([...times], now);
}

export type EarlierRestartResume = Bindings.EarlierRestartResume;

/** Whether to resume a chat, and as which attempt. */
export function restartResumePlan(earlier?: EarlierRestartResume): Bindings.RestartResumePlan {
    return loadNativeProviderRules().restartResumePlan(earlier);
}

/**
 * What a chat that changed does to its resume plan: `cancel` it and its
 * wakeup, `clear` a plan whose wakeup fired, or `markFired`.
 */
export function restartResumeChange(status: string, plan: { fired?: boolean; firesAt: string }, now: number): 'none' | 'cancel' | 'clear' | 'markFired' {
    return loadNativeProviderRules().restartResumeChange(status, Boolean(plan.fired), time(Date.parse(plan.firesAt)), now);
}

/** Throws for a name that is no provider's. */
export function checkAgentProvider(provider: string): void {
    loadNativeProviderRules().checkAgentProvider(provider);
}

/** One saved effort tier. */
export interface EffortTierEntry {
    model: string;
    reasoningEffort?: string | null;
}

export type EffortTiersMap = Partial<Record<'very-low' | 'low' | 'medium' | 'high', EffortTierEntry>>;

export interface SavedProviderModels {
    enabled: string[];
    reasoningEfforts: Record<string, string>;
    effortTiers: EffortTiersMap;
}

/** A provider's settings from the config file's `models`. Copilot falls back to the older settings beside `providers`. */
export function providerModelSettings(models: unknown, provider: string): SavedProviderModels {
    return JSON.parse(loadNativeProviderRules().providerModelSettingsJson(JSON.stringify(models ?? {}), provider)) as SavedProviderModels;
}

/** The config file's `models` with `update` applied to a provider's settings. */
export function updateProviderModelSettings<T>(models: T, provider: string, update: Partial<SavedProviderModels>): NonNullable<T> {
    return JSON.parse(loadNativeProviderRules().updateProviderModelSettingsJson(JSON.stringify(models ?? {}), provider, JSON.stringify(update))) as NonNullable<T>;
}

/** The default efforts to save (model id to effort): those that name both. */
export function cleanModelEfforts(efforts: Record<string, string>): Record<string, string> {
    return JSON.parse(loadNativeProviderRules().cleanModelEffortsJson(JSON.stringify(efforts))) as Record<string, string>;
}

/** The effort tiers to save; throws why they can't be. */
export function checkEffortTiers(tiers: EffortTiersMap): EffortTiersMap {
    return JSON.parse(loadNativeProviderRules().checkEffortTiersJson(JSON.stringify(tiers))) as EffortTiersMap;
}

/** Throws when a checked tier names a model or effort the provider doesn't offer. An empty catalog could not be read and refuses nothing. */
export function checkEffortTiersOffered(provider: string, tiers: EffortTiersMap, catalog: Array<{ id: string }>): void {
    loadNativeProviderRules().checkEffortTiersOffered(provider, JSON.stringify(tiers), catalog);
}

/** The text to show for a provider's failed answer: the message inside a JSON error, else the error as it is. */
export function modelQueryError(error: string | undefined): string {
    return loadNativeProviderRules().modelQueryError(error);
}

/** How long a one-off model query may take, in milliseconds. */
export function modelQueryTimeout(requested: number | undefined): number {
    return loadNativeProviderRules().modelQueryTimeout(requested);
}
