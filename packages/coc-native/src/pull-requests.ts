import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type PrIdentity = Bindings.PrIdentity;
export type DetectedPullRequest = Bindings.DetectedPullRequest;
export type ToolCallLike = Bindings.ToolCallLike;
export type PullRequestDetectionOptions = Bindings.PullRequestDetectionOptions;
export type PullRequestSortable = Bindings.PullRequestSortable;

export interface ToolCallBearingTurn<T extends ToolCallLike = ToolCallLike> {
    timeline?: ReadonlyArray<{ toolCall?: T }>;
    toolCalls?: ReadonlyArray<T>;
}

const FUNCTIONS = [
    'parsePullRequestUrl', 'detectPullRequestsInToolGroup',
    'syntheticRemoteUrlForDetectedPr', 'collectToolCallMergePlan',
    'comparePullRequestsByCreatedDesc', 'sortPullRequestsByCreatedDesc',
] as const;
export type NativePullRequestsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

export function loadNativePullRequests(): NativePullRequestsAddon {
    const addon = loadNativeAddon();
    const candidate = addon as NativePullRequestsAddon | null;
    if (candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function')) return candidate;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export PR detection.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativePullRequestsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    const candidate = loadNativeAddon() as NativePullRequestsAddon | null;
    if (candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function')) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing PR detection capability' };
}

export function parsePullRequestUrl(input: string): PrIdentity | null {
    return loadNativePullRequests().parsePullRequestUrl(input);
}

export function detectPullRequestsInToolGroup(
    toolCalls: ToolCallLike[], options: PullRequestDetectionOptions = {},
): DetectedPullRequest[] {
    return loadNativePullRequests().detectPullRequestsInToolGroup(
        JSON.stringify(toolCalls.map(toolCallFacts)), options,
    );
}

export function syntheticRemoteUrlForDetectedPr(pr: DetectedPullRequest): string | null {
    return loadNativePullRequests().syntheticRemoteUrlForDetectedPr(pr);
}

function sortFacts(pr: PullRequestSortable): Bindings.PullRequestSortFacts {
    const raw = pr.createdAt;
    return {
        createdAtMs: raw ? raw instanceof Date ? raw.getTime() : Date.parse(String(raw)) : Number.NaN,
        number: pr.number ?? Number(pr.id),
    };
}

export function comparePullRequestsByCreatedDesc(a: PullRequestSortable, b: PullRequestSortable): number {
    return loadNativePullRequests().comparePullRequestsByCreatedDesc(sortFacts(a), sortFacts(b));
}

export function sortPullRequestsByCreatedDesc<T extends PullRequestSortable>(prs: readonly T[]): T[] {
    return loadNativePullRequests().sortPullRequestsByCreatedDesc(prs.map(sortFacts)).map(index => prs[index]);
}

/** Tagged transport preserves own undefined fields, which JSON alone would drop. */
function wireValue(value: unknown, depth = 0): unknown {
    if (value === undefined) return { kind: 'undefined' };
    if (typeof value === 'number' && !Number.isFinite(value)) return { kind: 'value', value: Boolean(value) };
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return { kind: 'value', value };
    }
    if (typeof value !== 'object') return { kind: 'value', value: Boolean(value) };
    // Detection inspects envelopes only through depth six. Bound unrelated graphs,
    // including cycles, without failing because of fields the detector never reads.
    if (depth > 8) return { kind: 'object', entries: [] };
    if (Array.isArray(value)) return { kind: 'array', items: value.map(item => wireValue(item, depth + 1)) };
    return { kind: 'object', entries: Object.entries(value).map(([key, item]) => [key, wireValue(item, depth + 1)]) };
}

function toolCallFacts(record: ToolCallLike | undefined) {
    return record && {
        id: record.id, name: record.name, toolName: record.toolName,
        args: wireValue(record.args), result: wireValue(record.result), status: record.status,
    };
}

export function collectToolCallsFromTurns<T extends ToolCallLike>(
    turns: readonly ToolCallBearingTurn<T>[] | undefined,
): T[] {
    const addon = loadNativePullRequests();
    const grouped = (turns ?? []).map(turn => [
        ...(turn.timeline ?? []).map(item => item.toolCall),
        ...(turn.toolCalls ?? []),
    ]);
    const originals = grouped.flat();
    const facts = grouped.map(records => records.map(toolCallFacts));
    return addon.collectToolCallMergePlan(JSON.stringify(facts)).map(plan => {
        if (plan.sources.length === 1) return originals[plan.sources[0]]!;
        return Object.assign({}, ...plan.sources.map(index => originals[index]), {
            name: originals[plan.name]?.name,
            toolName: originals[plan.toolName]?.toolName,
            args: originals[plan.args]?.args,
            result: originals[plan.result]?.result,
            status: originals[plan.status]?.status,
        });
    });
}
