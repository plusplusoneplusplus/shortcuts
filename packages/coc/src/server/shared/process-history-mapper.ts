/**
 * Maps AIProcess records from the process store into the HistorySummary shape
 * consumed by the SPA dashboard's history views.
 *
 * NOTE: chatMeta enrichment was removed — the activity tab now uses
 * GET /api/workspaces/:id/history instead.
 */

import type { AIProcess, QueuedTask } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { chatDisplayTitle } from '@plusplusoneplusplus/coc-native';

interface DreamProcessLinks {
    analyzerProcessId?: string;
    criticProcessId?: string;
}

function readDreamMetadata(proc: AIProcess): Record<string, unknown> | undefined {
    return proc.metadata?.dream && typeof proc.metadata.dream === 'object' && !Array.isArray(proc.metadata.dream)
        ? proc.metadata.dream as Record<string, unknown>
        : undefined;
}

function parseDreamProcessLinks(proc: AIProcess): DreamProcessLinks {
    const dream = readDreamMetadata(proc);
    const links: DreamProcessLinks = {};
    if (typeof dream?.analyzerProcessId === 'string') {
        links.analyzerProcessId = dream.analyzerProcessId;
    }
    if (typeof dream?.criticProcessId === 'string') {
        links.criticProcessId = dream.criticProcessId;
    }

    if (typeof proc.result !== 'string' || proc.result.trim().length === 0) {
        return links;
    }

    try {
        const parsed = JSON.parse(proc.result) as unknown;
        const processes = parsed && typeof parsed === 'object'
            ? (parsed as Record<string, unknown>).processes
            : undefined;
        if (processes && typeof processes === 'object' && !Array.isArray(processes)) {
            const record = processes as Record<string, unknown>;
            if (!links.analyzerProcessId && typeof record.analyzerProcessId === 'string') {
                links.analyzerProcessId = record.analyzerProcessId;
            }
            if (!links.criticProcessId && typeof record.criticProcessId === 'string') {
                links.criticProcessId = record.criticProcessId;
            }
        }
    } catch {
        return links;
    }
    return links;
}

function buildDreamPayload(proc: AIProcess): Record<string, unknown> | undefined {
    const dream = readDreamMetadata(proc);
    if (!dream) return undefined;
    const processLinks = parseDreamProcessLinks(proc);
    return {
        kind: 'dream-run',
        trigger: dream.trigger,
        provider: proc.metadata?.provider,
        model: proc.metadata?.model,
        reasoningEffort: proc.metadata?.reasoningEffort,
        timeoutMs: dream.timeoutMs,
        ...(processLinks.analyzerProcessId || processLinks.criticProcessId
            ? { processes: processLinks }
            : {}),
    };
}




/**
 * Reconstruct a minimal QueuedTask from a stored AIProcess so it can be
 * re-enqueued for follow-up messages after a server restart.
 */
export function processToQueuedTask(proc: AIProcess): Partial<QueuedTask> {
    const dream = readDreamMetadata(proc);
    const dreamPayload = buildDreamPayload(proc);
    return {
        id: isQueueProcessId(proc.id) ? toTaskId(proc.id) : proc.id,
        type: proc.type === 'clarification' ? 'chat' : proc.type,
        status: 'queued' as any,
        payload: {
            kind: proc.type === 'dream-run' ? 'dream-run' : undefined,
            prompt: proc.fullPrompt,
            processId: proc.id,
            workingDirectory: proc.workingDirectory,
            workspaceId: proc.metadata?.workspaceId,
            mode: proc.metadata?.mode,
            provider: proc.metadata?.provider,
            ...(dreamPayload
                ? {
                    trigger: dreamPayload.trigger,
                    model: dreamPayload.model,
                    reasoningEffort: dreamPayload.reasoningEffort,
                    timeoutMs: dreamPayload.timeoutMs,
                    ...(dreamPayload.processes ? { processes: dreamPayload.processes } : {}),
                }
                : {}),
        } as any,
        displayName: chatDisplayTitle(proc) || proc.id,
        processId: proc.id,
        repoId: proc.metadata?.workspaceId,
        createdAt: Date.now(),
        provider: proc.metadata?.provider,
        model: proc.metadata?.model,
        reasoningEffort: proc.metadata?.reasoningEffort,
        timeoutMs: dream
            ? dream.timeoutMs as number | undefined
            : undefined,
        config: dream
            ? {
                model: proc.metadata?.model as string | undefined,
                reasoningEffort: proc.metadata?.reasoningEffort as string | undefined,
                timeoutMs: dream.timeoutMs as number | undefined,
            } as any
            : undefined,
        customTitle: proc.customTitle,
        lastMessagePreview: proc.lastMessagePreview,
        title: proc.title,
    } as any;
}
