/**
 * Server-wide usage aggregates ServerService serves: token usage per day and
 * model across every persisted chat, and turn performance (TTFT / TPS) from
 * the turn-performance store.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    aggregateTokenUsageStats,
    aggregateTurnPerformance,
    isTurnPerformanceGroupBy,
    TURN_PERFORMANCE_GROUP_BY_VALUES,
    type TokenUsageStatsResponse,
    type TurnPerformanceGroupBy,
    type TurnPerformanceStatsResponse,
} from '@plusplusoneplusplus/coc-native';
import type { TurnPerformanceStore } from '@plusplusoneplusplus/coc-native';

export interface TurnPerformanceQuery {
    days?: number;
    groupBy?: string[];
    firstTurnOnly?: boolean;
    processId?: string;
}

export interface StatsOps {
    tokenUsage(query?: { days?: number; timeZone?: string }): Promise<TokenUsageStatsResponse>;
    /** Throws {@link InvalidGroupByError} for an unknown groupBy dimension. */
    turnPerformance(query?: TurnPerformanceQuery): TurnPerformanceStatsResponse;
}

export class InvalidGroupByError extends Error {}

/**
 * @param getTurnPerformanceStore - Late-bound accessor for the turn-performance
 *   metric store; when absent or returning undefined, turn performance is an
 *   empty aggregate instead of an error.
 */
export function createStatsOps(
    store: Pick<ProcessStore, 'getAllProcesses' | 'getDatabase'>,
    getTurnPerformanceStore?: () => TurnPerformanceStore | undefined,
): StatsOps {
    return {
        async tokenUsage(query = {}) {
            const days = query.days !== undefined && Number.isSafeInteger(query.days) && query.days > 0 ? query.days : undefined;
            const timeZone = query.timeZone && query.timeZone.length <= 64 ? query.timeZone : undefined;
            const processes = await store.getAllProcesses({ exclude: ['conversation'] });
            const turns = await store.getDatabase().getTokenUsageTurns(processes.map(process => process.id));
            const turnsByProcess = new Map<string, typeof turns>();
            for (const turn of turns) {
                const processTurns = turnsByProcess.get(turn.processId) ?? [];
                processTurns.push(turn);
                turnsByProcess.set(turn.processId, processTurns);
            }
            return aggregateTokenUsageStats(processes.map(process => ({
                ...process,
                usageTurns: turnsByProcess.get(process.id),
            })), {
                ...(days !== undefined ? { days } : {}),
                ...(timeZone ? { timeZone } : {}),
            });
        },

        turnPerformance(query = {}) {
            const days = query.days !== undefined && Number.isSafeInteger(query.days) && query.days > 0 ? query.days : undefined;
            const raw = (query.groupBy ?? []).flatMap(v => v.split(',')).map(v => v.trim()).filter(v => v.length > 0);
            const invalid = raw.find(v => !isTurnPerformanceGroupBy(v));
            if (invalid !== undefined) {
                throw new InvalidGroupByError(`Invalid groupBy "${invalid}". Valid dimensions: ${TURN_PERFORMANCE_GROUP_BY_VALUES.join(', ')}`);
            }
            const groupBy = Array.from(new Set(raw)) as TurnPerformanceGroupBy[];
            const processId = query.processId || undefined;
            const tpStore = getTurnPerformanceStore?.();
            const events = tpStore ? tpStore.queryEvents({ days, processId, firstTurnOnly: query.firstTurnOnly === true }) : [];
            return aggregateTurnPerformance(events, {
                ...(groupBy.length > 0 ? { groupBy } : {}),
                ...(days !== undefined ? { days } : {}),
            });
        },
    };
}
