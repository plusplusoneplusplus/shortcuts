/** The AI and the number of loops that a request for a Ralph session names. */
import { RALPH_DEFAULT_MAX_ITERATIONS, readRepoPreferences } from '../preferences-handler';
import { AiSelectionParseError, parseAiSelection, type AiSelection } from '../tasks/ai-selection';
import type { ChatProvider, ReasoningEffort } from '../tasks/task-types';

type RalphEffortTier = 'very-low' | 'low' | 'medium' | 'high';

interface RalphAiSelection {
    provider: ChatProvider | undefined;
    model: string | undefined;
    reasoningEffort: ReasoningEffort | undefined;
    effortTier: RalphEffortTier | undefined;
    autoProviderRouting: boolean | undefined;
}

type RalphAiSelectionParseResult =
    | { value: RalphAiSelection }
    | { error: string };

const VALID_RALPH_EFFORT_TIERS: ReadonlySet<string> = new Set(['very-low', 'low', 'medium', 'high']);

export function parseRalphAiSelection(body: unknown): RalphAiSelectionParseResult {
    const request = isRecord(body) ? body : {};
    const config = isRecord(request.config) ? request.config : {};
    let selection: AiSelection;
    try {
        selection = parseAiSelection({
            provider: request.provider,
            config: {
                model: typeof config.model === 'string' ? config.model : undefined,
                reasoningEffort: config.reasoningEffort ?? request.reasoningEffort,
            },
        });
    } catch (error) {
        if (error instanceof AiSelectionParseError) return { error: error.message };
        throw error;
    }

    const rawEffortTier = config.effortTier ?? request.effortTier;
    const effortTier = rawEffortTier === undefined
        ? undefined
        : typeof rawEffortTier === 'string' && VALID_RALPH_EFFORT_TIERS.has(rawEffortTier)
            ? rawEffortTier as RalphEffortTier
            : undefined;
    if (rawEffortTier !== undefined && !effortTier) {
        return { error: `Invalid effortTier: '${String(rawEffortTier)}'. Valid effortTier values: ${[...VALID_RALPH_EFFORT_TIERS].join(', ')}` };
    }

    return {
        value: {
            ...selection,
            effortTier,
            autoProviderRouting: request.autoProviderRouting === undefined
                ? undefined : request.autoProviderRouting === true,
        },
    };
}

export function resolveRalphAdditionalIterations(
    explicit: number | undefined,
    dataDir: string | undefined,
    workspaceId: string | undefined,
): number {
    if (explicit !== undefined) {
        return explicit;
    }
    if (!dataDir || !workspaceId) {
        return RALPH_DEFAULT_MAX_ITERATIONS;
    }

    let prefMax: number | undefined;
    try {
        prefMax = readRepoPreferences(dataDir, workspaceId).maxRalphIterations;
    } catch {
        // Preferences are optional.
    }
    return prefMax ?? RALPH_DEFAULT_MAX_ITERATIONS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}
