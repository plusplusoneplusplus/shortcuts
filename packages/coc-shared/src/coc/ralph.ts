/**
 * Ralph task context shared by the coc server and the dashboard: the
 * orchestration context on Ralph tasks and its reader, and the grilling
 * submission the new-chat composer sends. Browser-safe; the server owns
 * admission.
 */
import type { RalphHumanInput } from './contracts/workspaces';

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

/** Ralph-mode orchestration context (mirrored verbatim into AIProcess.metadata.ralph). */
export interface RalphContext {
    /** Confirmed goal spec (plain text or structured Markdown). */
    originalGoal: string;
    /** Maximum iterations before the loop stops (default: 10). */
    maxIterations?: number;
    /** 1-based iteration counter, incremented on each re-enqueue. */
    currentIteration?: number;
    /** Links the grill-me task and all iteration tasks in the UI. */
    sessionId?: string;
    /** 1-based loop index for multi-loop Ralph sessions. */
    loopIndex?: number;
    /** Current stage of the Ralph session. */
    phase?: 'grilling' | 'executing' | 'complete';
    /**
     * Iteration tasks only: the user's answers to the previous
     * RALPH_NEEDS_INPUT batch, rendered as a "Human answers" prompt block.
     */
    humanInput?: RalphHumanInput;
    /**
     * Present on final-check tasks only (AC-01/02). Identifies this as a
     * read-only goal-gap checker task. When set, `enqueueRalphNextIteration`
     * routes to the final-check orchestration path instead of the normal
     * iteration continuation path.
     */
    finalCheck?: {
        kind: 'goal-gap-check';
        /** 1-based index of this check within the session. */
        checkIndex: number;
        /** Last iteration number of the loop that triggered this check. */
        sourceIteration: number;
        /** The loop index that triggered this check. */
        loopIndex: number;
    };
    /**
     * Present on PR-submit tasks only (ralph-submit-pr AC-02). Identifies this
     * as a submit job attached to the session. When set,
     * `enqueueRalphNextIteration` routes to the submit completion path instead
     * of the normal iteration continuation path.
     */
    submit?: {
        kind: 'submit-pr';
        /** 1-based index of this submit within the session. */
        submitIndex: number;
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
