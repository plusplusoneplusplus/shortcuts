import type { RalphContext } from './generated-reference-types';
export type { RalphContext } from './generated-reference-types';

/**
 * Ralph task context shared by the coc server and the dashboard: the
 * orchestration context on Ralph tasks and its reader, and the grilling
 * submission the new-chat composer sends. Browser-safe; the server owns
 * admission.
 */

/** Browser-safe fresh-composer contract. The owning server validates admission. */
export function buildRalphGrillingSubmission(input: {
    prompt: string;
    sessionId: string;
    skills?: string[];
}) {
    return {
        mode: 'ask' as const,
        prompt: input.prompt + '\n\nWhen you\'ve finished grilling me and have a clear understanding of the goal, write the final goal specification to a `.goal.md` file (e.g. `feature-name.goal.md`).',
        context: {
            skills: [...new Set([...(input.skills ?? []), 'grill-me'])],
            ralph: {
                phase: 'grilling' as const,
                sessionId: input.sessionId,
            },
        },
    };
}


// ============================================================================
// Ralph Context Accessors (single source of truth)
// ============================================================================

/**
 * Resolves Ralph orchestration context from any task-or-process shape, or null.
 *
 * Precedence:
 *   1. `payload.context.ralph` (authoritative for live queue tasks)
 *   2. `metadata.ralph`        (denormalized projection on AIProcess history)
 *   3. `null`
 *
 * `payload.mode === 'ralph'` is intentionally NOT consulted — it is a routing
 * flag, not a context source.
 */
export function getRalphContext(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): RalphContext | null {
    if (!source) return null;
    const payload = source.payload as { context?: { ralph?: unknown } } | undefined;
    const fromPayload = payload?.context?.ralph;
    if (fromPayload && typeof fromPayload === 'object') {
        return fromPayload as RalphContext;
    }
    const metadata = source.metadata as { ralph?: unknown } | undefined;
    const fromMetadata = metadata?.ralph;
    if (fromMetadata && typeof fromMetadata === 'object') {
        return fromMetadata as RalphContext;
    }
    return null;
}

/** True iff the source carries any Ralph orchestration context (any phase). */
export function isRalphTask(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): boolean {
    return getRalphContext(source) !== null;
}
