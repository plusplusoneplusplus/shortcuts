import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';
import type {
    BrowserCommand, BrowserAnnotationComment, AutoProviderResolutionResult, ResolveAutoProviderOptions,
    ProviderQuotaType, ProviderQuotaResult, AgentProvidersQuotaResponse, UsageLimitRetryState,
    RepoEvent, RepoEventTrigger, RepoEventFilter,
    CiFixCheck, CiFixOtherChecks,
} from './generated-helper-types';
import type { ConcreteAgentProvider, ResolvedCLIConfig } from './generated-config-types';
export type {
    BrowserCommand, BrowserControlElement, BrowserControlFrame, BrowserControlTab, BrowserCommandResult,
    BrowserCommandRequest, BrowserNavigationPrompt, BrowserTakeoverState, BrowserAnnotationPayloadSelection,
    BrowserAnnotationComment, AutoProviderAvailability, AutoProviderAvailabilityMap, AutoProviderQuotaCheck,
    AutoProviderRuleDecision, AutoProviderFallbackDecision, AutoProviderResolutionResult, ResolveAutoProviderOptions,
    ProviderQuotaType, ProviderQuotaResult, AgentProvidersQuotaResponse, UsageLimitRetryState,
    RepoEvent, RepoEventTrigger, RepoEventFilter,
    CiFixCheck, CiFixOtherChecks,
} from './generated-helper-types';
export {
    BROWSER_ACTIONS, BROWSER_TOOL_DESCRIPTION, BROWSER_SCHEMA_CHAR_BUDGET, BROWSER_TOOL_PARAMETERS,
    USAGE_LIMIT_RETRY_WAKEUP_PREFIX, USAGE_LIMIT_RETRY_METADATA_KEY,
    SCRUB_MIN_INTERVAL_MS, SCRUB_DEFAULT_CRON, SCRUB_CRON_PRESETS,
    REPO_EVENT_ACTIONS, REPO_EVENT_FILTER_FIELDS, REPO_EVENT_FILTER_OPS, MAX_REPO_EVENT_TRIGGERS, MAX_REPO_EVENT_FILTERS,
} from './generated-helper-types';

type HelperAddon = Pick<typeof Bindings, 'sharedHelper' | 'sharedHelperData'>;
function isHelperAddon(addon: unknown): addon is HelperAddon {
    const value = addon as Partial<HelperAddon> | null;
    return !!value && typeof value.sharedHelper === 'function' && typeof value.sharedHelperData === 'function';
}
export function loadNativeSharedHelpers(): HelperAddon {
    const addon = loadNativeAddon();
    if (isHelperAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export shared config/browser/provider helpers.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}
export function nativeSharedHelpersStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isHelperAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing shared helpers capability' };
}
function encode(value: unknown, marker: string): unknown {
    const tag = (kind: string, value: unknown) => ({ [marker]: { kind, value } });
    if (value === undefined) return tag('undefined', null);
    if (typeof value === 'number' && !Number.isFinite(value)) return tag('number', String(value));
    if (typeof value === 'function' || typeof value === 'symbol') return tag('unsupported', typeof value);
    if (typeof value === 'string' && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) {
        return tag('utf16', Array.from({ length: value.length }, (_, index) => value.charCodeAt(index)));
    }
    if (Array.isArray(value)) return value.map(value => encode(value, marker));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key,value]) => [key,encode(value,marker)]));
    return value;
}
function decode(value: unknown, marker: string): unknown {
    if (!value || typeof value !== 'object') return value;
    const tag = (value as Record<string, { kind: string; value: unknown }>)[marker];
    if (tag?.kind === 'undefined') return undefined;
    if (tag?.kind === 'number') return Number(tag.value);
    if (tag?.kind === 'utf16') return fromUnits(tag.value as number[]);
    if (Array.isArray(value)) return value.map(value => decode(value,marker));
    return Object.fromEntries(Object.entries(value).map(([key,value]) => [key,decode(value,marker)]));
}
export function sharedHelperCall<T>(operation: string, args: readonly unknown[]): T {
    const keys = new Set<string>();
    const ancestors = new Set<object>();
    const collect = (value: unknown): void => {
        if (!value || typeof value !== 'object') return;
        if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
        ancestors.add(value);
        for (const [key,child] of Object.entries(value)) { keys.add(key); collect(child); }
        ancestors.delete(value);
    };
    collect(args);
    let marker = '\0coc-wire';
    while (keys.has(marker)) marker += '_';
    return decode(JSON.parse(loadNativeSharedHelpers().sharedHelper(operation, JSON.stringify({ marker, args: encode(args,marker) }))),marker) as T;
}
function fromUnits(units: readonly number[]): string {
    let result = '';
    for (let index = 0; index < units.length; index += 8192) result += String.fromCharCode(...units.slice(index, index+8192));
    return result;
}
export function assertBrowserCommand(raw: unknown): asserts raw is BrowserCommand {
    const keys = raw && typeof raw === 'object' ? Object.keys(raw) : [];
    const error = sharedHelperCall<string | null>('browserValidate', [raw, keys]);
    if (error) throw new TypeError(error);
}
export function parseBrowserCommand(raw: unknown): BrowserCommand { assertBrowserCommand(raw); return raw; }
export function browserApprovalSite(url: string): string | null { return sharedHelperCall('browserApprovalSite', [url]); }
export function validateBrowserApprovalUrl(value: unknown): { site: string; error?: never } | { site?: never; error: string } {
    return sharedHelperCall('validateBrowserApprovalUrl', [value]);
}
export function serializeBrowserAnnotations(comments: readonly BrowserAnnotationComment[]): string {
    return fromUnits(sharedHelperCall<number[]>('serializeBrowserAnnotations', [comments]));
}
export function isImageDataUrl(value: string): boolean { return sharedHelperCall('isImageDataUrl', [value]); }
export function isDisplayImageDataUrl(value: string): boolean { return sharedHelperCall('isDisplayImageDataUrl', [value]); }
export function isUnsupportedWorkspacePreviewFile(path: string): boolean { return sharedHelperCall('isUnsupportedWorkspacePreviewFile', [path]); }
export function resolveAutoAgentProvider(routing: ResolvedCLIConfig['agentProviderRouting']['auto'], options: ResolveAutoProviderOptions): AutoProviderResolutionResult {
    return sharedHelperCall('resolveAutoAgentProvider', [routing, options]);
}
export function resolveDefaultAgentProvider(config: Pick<ResolvedCLIConfig, 'defaultProvider' | 'features' | 'agentProviderRouting'>, options: ResolveAutoProviderOptions): AutoProviderResolutionResult {
    return sharedHelperCall('resolveDefaultAgentProvider', [config, options]);
}
export function isConcreteAgentProvider(value: unknown): value is ConcreteAgentProvider { return sharedHelperCall('isConcreteAgentProvider', [value]); }
export function getQuotaPercent(value: number | undefined): number { return sharedHelperCall('quotaPercent', [value]); }
export function getQuotaUsedPercent(value: number | undefined): number { return sharedHelperCall('quotaUsedPercent', [value]); }
export function getFiniteQuotaTypes(types: readonly ProviderQuotaType[] | undefined): ProviderQuotaType[] {
    return sharedHelperCall<number[]>('quotaIndexes', [types, false]).map(index => types![index]);
}
export function getUnlimitedQuotaTypes(types: readonly ProviderQuotaType[] | undefined): ProviderQuotaType[] {
    return sharedHelperCall<number[]>('quotaIndexes', [types, true]).map(index => types![index]);
}
export function getTightestFiniteQuotaType(types: readonly ProviderQuotaType[] | undefined): ProviderQuotaType | null {
    const index = sharedHelperCall<number | null>('tightestQuotaIndex', [types]);
    return index === null ? null : types![index];
}
export interface MostConstrainedQuota {
    provider: ProviderQuotaResult; quotaType: ProviderQuotaType; remainingPercent: number; usedPercent: number;
}
export function getMostConstrainedProviderQuota(data: AgentProvidersQuotaResponse | null | undefined, enabled?: readonly ConcreteAgentProvider[]): MostConstrainedQuota | null {
    const result = sharedHelperCall<{ provider: number; pool: number; remainingPercent: number; usedPercent: number } | null>('mostConstrainedQuota', [data, enabled]);
    if (!result) return null;
    const provider = data!.providers[result.provider];
    return { provider, quotaType: provider.quotaTypes[result.pool], remainingPercent: result.remainingPercent, usedPercent: result.usedPercent };
}
export function readUsageLimitRetryState(metadata: Record<string, unknown> | null | undefined): UsageLimitRetryState | undefined {
    const state = metadata?.usageLimitRetry;
    return sharedHelperCall<boolean>('usageRetryValid', [state]) ? state as UsageLimitRetryState : undefined;
}
export function usageLimitWaitAt(status: string | undefined, retry: { firesAt?: unknown; resetsAt?: unknown } | null | undefined): string | undefined {
    return sharedHelperCall<boolean>('usageWaitValid', [status, retry, typeof retry?.firesAt === 'string' && Number.isFinite(Date.parse(retry.firesAt))]) ? retry!.firesAt as string : undefined;
}
export function isUsageLimitError(error: string | null | undefined): boolean { return sharedHelperCall('isUsageLimitError', [error]); }
export function parseUsageLimitResetAt(error: string | null | undefined, now = Date.now()): number | undefined {
    const result = sharedHelperCall<{ iso?: string; local?: string; at?: number } | null>('usageResetAt', [error, now]);
    if (!result) return undefined;
    for (const candidate of [result.iso, result.local]) {
        if (candidate) {
            const parsed = Date.parse(candidate);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return result.at ?? undefined;
}
export function getExhaustedQuotaResetAt(provider: ProviderQuotaResult | undefined, now = Date.now()): number | undefined {
    const pools = provider?.quotaTypes.map(pool => ({ ...pool, parsedResetAt: pool.resetDate ? Date.parse(pool.resetDate) : NaN }));
    return sharedHelperCall<number | null>('exhaustedQuotaResetAt', [pools, now]) ?? undefined;
}
export function dateTimeCandidates(localTime: string, timeZone: string): string[] { return sharedHelperCall('dateTimeCandidates', [localTime, timeZone]); }
export function triggerLocalTime(firesAt: string, timeZone: string): string { return sharedHelperCall('triggerLocalTime', [Date.parse(firesAt), timeZone]); }
export function validateScrubCron(cron: string, now = new Date()): string | undefined {
    return sharedHelperCall<string | null>('validateScrubCron', [cron, now.getTime(), Intl.DateTimeFormat().resolvedOptions().timeZone]) ?? undefined;
}
export function slugifyName(name: string): string { return sharedHelperCall('slugifyName', [name]); }
export function parseRepoEventTriggers(raw: unknown): { ok: true; value: RepoEventTrigger[] } | { ok: false; error: string } {
    return sharedHelperCall('parseRepoEventTriggers', [raw]);
}
export function matchesRepoEventFilter(event: RepoEvent, filter: RepoEventFilter): boolean { return sharedHelperCall('matchesRepoEventFilter', [event, filter]); }
export function matchesRepoEventTrigger(trigger: RepoEventTrigger, event: RepoEvent): boolean { return sharedHelperCall('matchesRepoEventTrigger', [trigger, event]); }
export function describeRepoEventTrigger(trigger: RepoEventTrigger): string { return fromUnits(sharedHelperCall<number[]>('describeRepoEventTrigger', [trigger])); }
export function repoEventItemKey(event: Pick<RepoEvent, 'event' | 'repo' | 'number'>): string | undefined {
    const result = sharedHelperCall<number[] | null>('repoEventItemKey', [event]);
    return result === null ? undefined : fromUnits(result);
}
export function summarizeRepoEvent(event: RepoEvent): string { return fromUnits(sharedHelperCall<number[]>('summarizeRepoEvent', [event])); }
function textLines(operation: string, args: readonly unknown[]): string[] {
    return sharedHelperCall<number[][]>(operation, args).map(fromUnits);
}
export function buildPushThenStopRules(): string[] { return textLines('buildPushThenStopRules', []); }
export function buildBranchDeliveryContract(branch?: string): string[] { return textLines('buildBranchDeliveryContract', [branch]); }
export function buildFailureScopeRules(): string[] { return textLines('buildFailureScopeRules', []); }
export function buildLogExcerptBlock(excerpt?: string): string[] { return textLines('buildLogExcerptBlock', [excerpt]); }
export function buildCiFixPrompt(prNumber: string | number, checks: readonly CiFixCheck[], branch?: string, logExcerpt?: string, others: CiFixOtherChecks = {}): string {
    return fromUnits(sharedHelperCall<number[]>('buildCiFixPrompt', [String(prNumber), checks, branch, logExcerpt, others]));
}
export function buildConflictRepairPrompt(args: { prNumber: string | number; prKey: string; headRef: string; headSha: string; baseRef?: string; baseSha: string }): string {
    return fromUnits(sharedHelperCall<number[]>('buildConflictRepairPrompt', [{ ...args, prNumber: String(args.prNumber) }]));
}
