/**
 * Ralph task context and grill setup shared by the coc server and the
 * dashboard: the orchestration context on Ralph tasks and its reader, grill
 * depths, agent roles and roster, per-agent model selection, and the grilling
 * submission the new-chat composer sends. Browser-safe; the server owns
 * planning and admission.
 */
import type { ReasoningEffort } from './contracts/common';
import type { RalphHumanInput } from './contracts/workspaces';

export const RALPH_GRILL_DEPTHS = ['light', 'standard', 'deep'] as const;
export type RalphGrillDepth = typeof RALPH_GRILL_DEPTHS[number];

export const RALPH_GRILL_AGENT_ROLES = [
    'product',
    'ux',
    'architecture-system',
    'interaction',
    'failure-edge-cases',
    'quality-test',
    'deduplication',
    'provenance',
] as const;
export type RalphGrillAgentRole = typeof RALPH_GRILL_AGENT_ROLES[number];

export type RalphGrillAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export const RALPH_GRILL_EFFORT_TIERS = ['very-low', 'low', 'medium', 'high'] as const;
export type RalphGrillEffortTier = typeof RALPH_GRILL_EFFORT_TIERS[number];

export interface RalphGrillAgentDefinition {
    role: RalphGrillAgentRole;
    label: string;
    focus: string;
}

export interface RalphGrillAgentModelSelection {
    role: RalphGrillAgentRole;
    provider?: RalphGrillAgentProvider;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    effortTier?: RalphGrillEffortTier;
}

export interface RalphGrillSetup {
    enabled?: boolean;
    depth?: RalphGrillDepth;
    agents?: RalphGrillAgentModelSelection[];
}

export interface ResolvedRalphGrillAgent extends RalphGrillAgentDefinition {
    provider?: RalphGrillAgentProvider;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    effortTier?: RalphGrillEffortTier;
    provenanceLabel: string;
}

export interface ResolvedRalphGrillSetup {
    enabled: boolean;
    depth: RalphGrillDepth;
    agents: ResolvedRalphGrillAgent[];
}

const DEFAULT_DEPTH: RalphGrillDepth = 'standard';

export const RALPH_GRILL_AGENT_DEFINITIONS: Record<RalphGrillAgentRole, RalphGrillAgentDefinition> = {
    product: {
        role: 'product',
        label: 'Product Agent',
        focus: 'feature intent, outcome, user value, and acceptance criteria completeness',
    },
    ux: {
        role: 'ux',
        label: 'UX Agent',
        focus: 'visual design, grouped interaction, user effort, and answer ergonomics',
    },
    'architecture-system': {
        role: 'architecture-system',
        label: 'Architecture/System Agent',
        focus: 'system integration, data boundaries, feature flags, and multi-repo constraints',
    },
    interaction: {
        role: 'interaction',
        label: 'Interaction Agent',
        focus: 'single consolidated answer flow, follow-up behavior, and skip/defer handling',
    },
    'failure-edge-cases': {
        role: 'failure-edge-cases',
        label: 'Failure/Edge Cases Agent',
        focus: 'timeouts, failed agents, empty outputs, duplicate-only outputs, and reduced coverage warnings',
    },
    'quality-test': {
        role: 'quality-test',
        label: 'Quality/Test Agent',
        focus: 'Definition of Done fidelity, test coverage, validation commands, and regression risk',
    },
    deduplication: {
        role: 'deduplication',
        label: 'Deduplication Agent',
        focus: 'semantic duplicate merging and conflict-to-decision-question conversion',
    },
    provenance: {
        role: 'provenance',
        label: 'Provenance Agent',
        focus: 'role plus provider/model visibility on questions and coverage summaries',
    },
};

const DEPTH_AGENT_ROLES: Record<RalphGrillDepth, readonly RalphGrillAgentRole[]> = {
    light: ['product', 'ux', 'architecture-system'],
    standard: ['product', 'ux', 'architecture-system', 'interaction', 'failure-edge-cases', 'quality-test'],
    deep: [
        'product',
        'ux',
        'architecture-system',
        'interaction',
        'failure-edge-cases',
        'quality-test',
        'deduplication',
        'provenance',
    ],
};

export function normalizeRalphGrillDepth(depth: unknown): RalphGrillDepth {
    return typeof depth === 'string' && (RALPH_GRILL_DEPTHS as readonly string[]).includes(depth)
        ? depth as RalphGrillDepth
        : DEFAULT_DEPTH;
}

export function getRalphGrillAgentDefinitions(depth: unknown): RalphGrillAgentDefinition[] {
    const normalizedDepth = normalizeRalphGrillDepth(depth);
    return DEPTH_AGENT_ROLES[normalizedDepth].map(role => RALPH_GRILL_AGENT_DEFINITIONS[role]);
}

export function getRalphGrillAgentDefinition(role: RalphGrillAgentRole): RalphGrillAgentDefinition {
    return RALPH_GRILL_AGENT_DEFINITIONS[role];
}

/** Browser-safe fresh-composer contract. The owning server validates admission. */
export function buildRalphGrillingSubmission(input: {
    prompt: string;
    sessionId: string;
    skills?: string[];
    grill?: RalphGrillSetup;
}) {
    return {
        mode: 'ask' as const,
        prompt: input.prompt + '\n\nWhen you\'ve finished grilling me and have a clear understanding of the goal, write the final goal specification to a `.goal.md` file (e.g. `feature-name.goal.md`).',
        context: {
            skills: [...new Set([...(input.skills ?? []), 'grill-me'])],
            ralph: {
                phase: 'grilling' as const,
                sessionId: input.sessionId,
                ...(input.grill ? { grill: input.grill } : {}),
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
    /** Optional multi-agent grilling setup. Honored only when the server feature flag is enabled. */
    grill?: RalphGrillSetup;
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
