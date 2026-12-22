/**
 * Ralph `max-iterations` action (AutomationService.RunAutomation ralph action; was POST .../ralph-sessions/:sessionId/max-iterations)
 *
 * Sets a live Ralph session's total iteration cap to an absolute value.
 *
 * Unlike `/continue` this:
 *   - takes an absolute total, not a delta;
 *   - works while an iteration is queued or running (that is the point);
 *   - enqueues nothing and leaves `phase` / `completedAt` / `terminalReason`
 *     alone.
 *
 * Terminal sessions (`phase === 'complete'`) are rejected with 409 — they keep
 * the existing `/continue` semantics.
 */

import { RalphOpError } from '../ralph/ralph-op-error';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import type { RalphSessionRecord } from '../ralph/types';
import { RALPH_RESUME_HARD_CAP } from './ralph-route-utils';

export interface RalphMaxIterationsRouteContext {
    /** Repo-scoped data root (`~/.coc` or override). */
    dataDir: string;
}

export type ParseMaxIterationsResult = { value: number } | { error: string };

/**
 * Validate the `maxIterations` body field: an integer in [1, hard cap].
 */
export function parseMaxIterations(body: unknown, hardCap: number): ParseMaxIterationsResult {
    const raw = (body && typeof body === 'object')
        ? (body as Record<string, unknown>).maxIterations
        : undefined;
    if (typeof raw !== 'number'
        || !Number.isFinite(raw)
        || !Number.isInteger(raw)
        || raw < 1
        || raw > hardCap) {
        return { error: `maxIterations must be an integer between 1 and ${hardCap}` };
    }
    return { value: raw };
}

export function createRalphMaxIterationsOps(ctx: RalphMaxIterationsRouteContext) {
    const { dataDir } = ctx;

    const setMaxIterations = async (workspaceId: string, sessionId: string, body: any = {}): Promise<any> => {


            const parsed = parseMaxIterations(body, RALPH_RESUME_HARD_CAP);
            if ('error' in parsed) {
                throw new RalphOpError(400, parsed.error);
            }
            const maxIterations = parsed.value;

            const journal = new RalphSessionStore({ dataDir });
            const record = await journal.readSessionRecord(workspaceId, sessionId);
            if (!record) {
                throw new RalphOpError(404, 'Ralph session not found');
            }

            if (record.phase === 'complete') {
                throw new RalphOpError(409,
                    'Session is already complete; use the continue action to add iterations',
                );
            }

            const previousMax = record.maxIterations;
            const nowIso = new Date().toISOString();
            let updated: RalphSessionRecord;
            try {
                updated = await journal.setMaxIterations(workspaceId, sessionId, maxIterations, nowIso);
            } catch (err) {
                getLogger().warn(
                    LogCategory.AI,
                    `[Ralph] setMaxIterations failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                throw new RalphOpError(500, 'Failed to update Ralph session iteration cap');
            }

            try {
                await journal.appendMaxIterationsMarker(
                    workspaceId,
                    sessionId,
                    previousMax,
                    maxIterations,
                    nowIso,
                );
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[Ralph] appendMaxIterationsMarker failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }

            return ({
                updated: true,
                sessionId,
                workspaceId,
                previousMaxIterations: previousMax,
                maxIterations: updated.maxIterations,
                currentIteration: updated.currentIteration,
                phase: updated.phase,
            });
    };
    return { setMaxIterations };
}
