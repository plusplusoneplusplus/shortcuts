/**
 * Forge's pure AI helpers, run natively (`rust/core/src/forge_ai/`): turn
 * performance aggregation (TTFT / TPS distributions per group) for the admin
 * stats view, and where a steered message sits in the reply it interrupted.
 * Was forge `ai/turn-performance-stats`, `ai/turn-performance-types` and
 * `ai/steering-cuts`.
 *
 * This file keeps forge's names and shapes: the group key as a record in
 * request order, `null` for missing values, `days` and `generatedAt`, and
 * steering cuts as the caller's own items (or `{ ...item, content }` copies
 * where a content item is split).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeForgeAiAddon {
    aggregateTurnPerformance: typeof Bindings.aggregateTurnPerformance;
    turnPerformanceGroupByValues: typeof Bindings.turnPerformanceGroupByValues;
    planSteeringCuts: typeof Bindings.planSteeringCuts;
}

function isForgeAiAddon(addon: unknown): addon is NativeForgeAiAddon {
    const candidate = addon as Partial<NativeForgeAiAddon> | null;
    return typeof candidate?.aggregateTurnPerformance === 'function'
        && typeof candidate.turnPerformanceGroupByValues === 'function'
        && typeof candidate.planSteeringCuts === 'function';
}

let cached: NativeForgeAiAddon | undefined;

/** Required forge AI capability; a missing or stale addon is a hard error. */
export function loadNativeForgeAi(): NativeForgeAiAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isForgeAiAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the forge AI capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ============================================================================
// Turn performance
// ============================================================================

/** Terminal status of the turn an event describes. */
export type TurnPerformanceStatus = 'completed' | 'errored' | 'cancelled';

/**
 * A raw per-turn performance metric event: one row of the `turn_performance`
 * table. Timestamps are ISO 8601 UTC strings; missing data is `null`, never 0.
 */
export interface TurnPerformanceEvent {
    /** Idempotency key: `${processId}:${turnIndex}`. */
    id: string;
    processId: string;
    /** 0-based assistant turn index within the process; 0 = new session. */
    turnIndex: number;
    workspaceId: string | null;
    provider: string | null;
    model: string | null;
    effortTier: string | null;
    /** `ask` | `autopilot`. */
    mode: string | null;
    /** Process kind: `chat` | `ralph` | `workflow` | `subagent` | `cron` | ... */
    kind: string | null;
    enqueuedAt: string | null;
    startedAt: string;
    /** null when the turn produced no output. */
    firstOutputAt: string | null;
    endedAt: string;
    /** firstOutputAt - startedAt; null when no output. */
    ttftMs: number | null;
    /** startedAt - enqueuedAt; null when enqueuedAt is unknown. */
    queueWaitMs: number | null;
    /** endedAt - firstOutputAt; null when no output. */
    generationMs: number | null;
    /** endedAt - startedAt. */
    wallMs: number;
    inputTokens: number | null;
    /** null when the provider reported no token usage. */
    outputTokens: number | null;
    totalTokens: number | null;
    /** outputTokens / (generationMs / 1000); null when unknown or generationMs <= 0. */
    tpsGeneration: number | null;
    /** outputTokens / (wallMs / 1000); null when unknown or wallMs <= 0. */
    tpsWall: number | null;
    status: TurnPerformanceStatus;
}

/** The group-by dimensions, in API order (`turnPerformanceGroupByValues()` natively). */
export const TURN_PERFORMANCE_GROUP_BY_VALUES = ['provider', 'model', 'workspace', 'kind', 'turnIndex', 'day'] as const;

export type TurnPerformanceGroupBy = (typeof TURN_PERFORMANCE_GROUP_BY_VALUES)[number];

export function isTurnPerformanceGroupBy(value: string): value is TurnPerformanceGroupBy {
    return (TURN_PERFORMANCE_GROUP_BY_VALUES as readonly string[]).includes(value);
}

/** Distribution stats over one metric; all values null when `n` is 0. */
export interface TurnPerformanceDistribution {
    p50: number | null;
    p90: number | null;
    p99: number | null;
    mean: number | null;
    min: number | null;
    max: number | null;
    /** Events that contributed a value. */
    n: number;
}

export interface TurnPerformanceGroup {
    /** Composite group key, one entry per requested dimension. */
    key: Record<string, string | number>;
    /** Completed events in the group (including ones missing TTFT or tokens). */
    turnCount: number;
    ttftMs: TurnPerformanceDistribution;
    tpsGeneration: TurnPerformanceDistribution;
    tpsWall: TurnPerformanceDistribution;
    /** Sum of known output tokens. */
    outputTokens: number;
}

export interface TurnPerformanceStatsResponse {
    groups: TurnPerformanceGroup[];
    groupBy: TurnPerformanceGroupBy[];
    /** Day window echoed from the query; null when unbounded. */
    days: number | null;
    /** Completed events aggregated across all groups. */
    totalEvents: number;
    excludedEvents: {
        /** Errored/cancelled events, excluded from all groups. */
        nonCompleted: number;
        /** Completed events with no first output (TTFT unknown). */
        noFirstToken: number;
        /** Completed events with no reported token usage. */
        noTokenUsage: number;
    };
    generatedAt: string;
}

export interface AggregateTurnPerformanceOptions {
    /** Dimensions forming the composite group key. Defaults to `['provider']`. */
    groupBy?: TurnPerformanceGroupBy[];
    /** Day window echoed back (filtering happens store-side). */
    days?: number;
}

const orNull = (value: number | undefined): number | null => value ?? null;

function distribution(d: Bindings.TurnPerformanceDistributionOutput): TurnPerformanceDistribution {
    return { p50: orNull(d.p50), p90: orNull(d.p90), p99: orNull(d.p99), mean: orNull(d.mean), min: orNull(d.min), max: orNull(d.max), n: d.n };
}

/**
 * Groups completed events by `options.groupBy` and computes TTFT / TPS
 * distributions (nearest-rank p50/p90/p99, mean to 3 decimals, min, max) per
 * group, groups sorted by key. Errored and cancelled events are left out and
 * every exclusion is counted. Throws for an unknown dimension.
 */
export function aggregateTurnPerformance(
    events: TurnPerformanceEvent[],
    options?: AggregateTurnPerformanceOptions,
): TurnPerformanceStatsResponse {
    const input: Bindings.TurnPerformanceEventInput[] = events.map(event => ({
        turnIndex: event.turnIndex,
        workspaceId: event.workspaceId ?? undefined,
        provider: event.provider ?? undefined,
        model: event.model ?? undefined,
        kind: event.kind ?? undefined,
        startedAt: event.startedAt,
        ttftMs: event.ttftMs ?? undefined,
        outputTokens: event.outputTokens ?? undefined,
        tpsGeneration: event.tpsGeneration ?? undefined,
        tpsWall: event.tpsWall ?? undefined,
        status: event.status,
    }));
    const stats = loadNativeForgeAi().aggregateTurnPerformance(input, options?.groupBy ?? []);
    return {
        groups: stats.groups.map(group => {
            const key: Record<string, string | number> = {};
            for (const entry of group.key) key[entry.dimension] = entry.text ?? (entry.number as number);
            return {
                key,
                turnCount: group.turnCount,
                ttftMs: distribution(group.ttftMs),
                tpsGeneration: distribution(group.tpsGeneration),
                tpsWall: distribution(group.tpsWall),
                outputTokens: group.outputTokens,
            };
        }),
        groupBy: stats.groupBy as TurnPerformanceGroupBy[],
        days: options?.days ?? null,
        totalEvents: stats.totalEvents,
        excludedEvents: { nonCompleted: stats.nonCompleted, noFirstToken: stats.noFirstToken, noTokenUsage: stats.noTokenUsage },
        generatedAt: new Date().toISOString(),
    };
}

// ============================================================================
// Steering cuts
// ============================================================================

/** The slice of a timeline item steering cuts read. */
export interface SteeringCutItem {
    type: string;
    content?: string;
}

/**
 * `timeline` with each mid-text steering marker moved to the end of the text
 * it interrupted (the next non-content item, the next paragraph break outside
 * a code fence, or the end), splitting a content item at that break. Content
 * and events keep their order; nothing is dropped. The server's ChatService
 * projection uses it; the dashboard keeps its own copy
 * (`features/chat/conversation/steeringCuts.ts`).
 */
export function deferSteeringCuts<T extends SteeringCutItem>(timeline: readonly T[]): T[] {
    if (!timeline.some(item => item.type === 'steering')) return [...timeline];
    const plan = loadNativeForgeAi().planSteeringCuts(timeline.map(item => (
        item.type === 'steering' ? { kind: 'steering' }
            : item.type === 'content' ? { kind: 'content', content: item.content ?? '' }
                : { kind: 'other' }
    )));
    return plan.map(step => {
        const item = timeline[step.index];
        if (step.start === undefined) return item;
        return { ...item, content: (item.content ?? '').slice(step.start, step.end) };
    });
}
