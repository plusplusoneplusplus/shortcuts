import {
    applyDreamCriticResponse,
    buildDreamAnalysisPrompt,
    buildDreamCriticPrompt,
    normalizeDreamAnalysisCandidates,
    type DreamAnalysisPolicy,
    type DreamAnalysisRejection,
    type DreamCard,
    type DreamConversationSelection,
    type DreamRelatedRecord,
    type DreamSourceRange,
    type DreamValidatedCandidate,
} from '@plusplusoneplusplus/coc-native';
import type { ChatProvider, ReasoningEffort } from '../tasks/task-types';
import type { DreamInternalProcessPurpose, DreamInternalStepRunner } from './dream-internal-process';

/**
 * The dream analysis run: the analyzer step, then the critic step over the
 * candidates that pass the deterministic prefilter. The prompts, the parsing
 * of both answers and the prefilter run in coc-native (`dreams`); this keeps
 * the AI steps.
 */

export const DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS = 3_600_000;

/**
 * Resolves the system prompt for a dream internal step from the bundled `dream`
 * skill (`## Section: analyzer` / `## Section: critic`). The analyzer and critic
 * system prompts are no longer inline TypeScript constants — the skill file is
 * the single source of truth, resolved server-side and used verbatim.
 */
export type DreamSystemPromptResolver = (section: DreamInternalProcessPurpose) => string;

export interface DreamAnalyzerOptions extends DreamAnalysisPolicy {
    runInternalStep: DreamInternalStepRunner;
    resolveSystemPrompt: DreamSystemPromptResolver;
    workspaceId: string;
    runId?: string;
    parentProcessId?: string;
    selection: DreamConversationSelection;
    existingCards?: readonly DreamCard[];
    relatedRecords?: readonly DreamRelatedRecord[];
    provider?: ChatProvider;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    timeoutMs?: number;
    signal?: AbortSignal;
    onInternalProcessStarted?: (purpose: DreamInternalProcessPurpose, processId: string) => void;
}

export interface DreamAnalysisResult {
    analyzerProcessId?: string;
    criticProcessId?: string;
    candidates: DreamValidatedCandidate[];
    rejected: DreamAnalysisRejection[];
    rawCandidateCount: number;
    deterministicCandidateCount: number;
    sourceRanges: DreamSourceRange[];
}

function flattenSelectionSourceRanges(selection: DreamConversationSelection): DreamSourceRange[] {
    return selection.conversations.flatMap(conversation => conversation.sourceRanges);
}

export async function analyzeDreamConversations(options: DreamAnalyzerOptions): Promise<DreamAnalysisResult> {
    const workspaceId = options.workspaceId.trim();
    if (!workspaceId) {
        throw new Error('workspaceId is required');
    }
    if (options.selection.workspaceId !== workspaceId) {
        throw new Error(`Dream selection workspace '${options.selection.workspaceId}' does not match '${workspaceId}'`);
    }

    const sourceRanges = flattenSelectionSourceRanges(options.selection);
    if (options.selection.conversations.length === 0 || sourceRanges.length === 0) {
        return {
            candidates: [],
            rejected: [],
            rawCandidateCount: 0,
            deterministicCandidateCount: 0,
            sourceRanges,
        };
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS;
    const policy: DreamAnalysisPolicy = {
        confidenceThreshold: options.confidenceThreshold,
        maxCandidates: options.maxCandidates,
    };
    const analysisPrompt = buildDreamAnalysisPrompt({
        workspaceId,
        runId: options.runId,
        selection: options.selection,
        policy,
    });
    const analysisStep = await options.runInternalStep({
        purpose: 'analyzer',
        workspaceId,
        runId: options.runId ?? 'dream-run',
        prompt: analysisPrompt,
        systemPrompt: options.resolveSystemPrompt('analyzer'),
        timeoutMs,
        ...(options.parentProcessId ? { parentProcessId: options.parentProcessId } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onProcessStarted: processId => options.onInternalProcessStarted?.('analyzer', processId),
    });
    const analysisResponse = analysisStep.response;
    const analyzerProcessId = analysisStep.processId;
    options.onInternalProcessStarted?.('analyzer', analyzerProcessId);
    const normalized = normalizeDreamAnalysisCandidates(analysisResponse, {
        workspaceId,
        ...(options.runId ? { runId: options.runId } : {}),
        allowedSourceRanges: sourceRanges,
        confidenceThreshold: options.confidenceThreshold,
        maxCandidates: options.maxCandidates,
    });

    if (normalized.candidates.length === 0) {
        return {
            analyzerProcessId,
            candidates: [],
            rejected: normalized.rejected,
            rawCandidateCount: normalized.rawCandidateCount,
            deterministicCandidateCount: 0,
            sourceRanges,
        };
    }

    const criticPrompt = buildDreamCriticPrompt({
        candidates: normalized.candidates,
        existingCards: options.existingCards,
        relatedRecords: options.relatedRecords,
    });
    const criticStep = await options.runInternalStep({
        purpose: 'critic',
        workspaceId,
        runId: options.runId ?? 'dream-run',
        analyzerProcessId,
        prompt: criticPrompt,
        systemPrompt: options.resolveSystemPrompt('critic'),
        timeoutMs,
        ...(options.parentProcessId ? { parentProcessId: options.parentProcessId } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onProcessStarted: processId => options.onInternalProcessStarted?.('critic', processId),
    });
    options.onInternalProcessStarted?.('critic', criticStep.processId);
    const critic = applyDreamCriticResponse(normalized.candidates, criticStep.response);

    return {
        analyzerProcessId,
        criticProcessId: criticStep.processId,
        candidates: critic.accepted,
        rejected: [...normalized.rejected, ...critic.rejected],
        rawCandidateCount: normalized.rawCandidateCount,
        deterministicCandidateCount: normalized.candidates.length,
        sourceRanges,
    };
}
