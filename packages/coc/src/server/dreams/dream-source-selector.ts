import type {
    AIProcess,
    ConversationTurn,
    ProcessIndexEntry,
    ProcessStore,
} from '@plusplusoneplusplus/forge';
import {
    buildDreamConversation,
    planDreamSelection,
    screenDreamEntry,
    type DreamConversationSelection,
    type DreamEligibleConversation,
    type DreamSourceRange,
} from '@plusplusoneplusplus/coc-native';

/**
 * Loads a workspace's recent completed conversations for a dream run. Which
 * entries and turns are eligible is decided in coc-native (`dreams`); this
 * reads the process store.
 */

export interface SelectEligibleDreamConversationsOptions {
    store: ProcessStore;
    workspaceId: string;
    coveredRanges?: readonly DreamSourceRange[];
    since?: Date;
    until?: Date;
    limit?: number;
    offset?: number;
}

interface LoadedProcessEntry {
    entry: ProcessIndexEntry;
    process?: AIProcess;
}

function isoFromDate(value: Date | undefined): string | undefined {
    return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
}

function entryFromProcess(process: AIProcess, fallbackWorkspaceId: string): ProcessIndexEntry {
    const startTime = process.startTime.toISOString();
    const endTime = isoFromDate(process.endTime);
    const lastEventAt = isoFromDate(process.lastEventAt);
    return {
        id: process.id,
        workspaceId: process.metadata?.workspaceId ?? fallbackWorkspaceId,
        status: process.status,
        type: process.type,
        startTime,
        ...(endTime ? { endTime } : {}),
        promptPreview: process.promptPreview ?? '',
        ...(process.error ? { error: process.error } : {}),
        ...(process.parentProcessId ? { parentProcessId: process.parentProcessId } : {}),
        ...(process.title ? { title: process.title } : {}),
        ...(process.customTitle ? { customTitle: process.customTitle } : {}),
        ...(process.lastMessagePreview ? { lastMessagePreview: process.lastMessagePreview } : {}),
        ...(lastEventAt ? { lastEventAt } : {}),
        activityAt: lastEventAt ?? endTime ?? startTime,
        ...(process.pinnedAt ? { pinnedAt: process.pinnedAt } : {}),
        ...(process.archived ? { archived: true } : {}),
    };
}

async function loadRecentCompletedProcesses(
    store: ProcessStore,
    workspaceId: string,
    options: Pick<SelectEligibleDreamConversationsOptions, 'since' | 'until' | 'offset'>,
    fetchLimit: number,
): Promise<LoadedProcessEntry[]> {
    if (store.getProcessSummaries) {
        const { entries } = await store.getProcessSummaries({
            workspaceId,
            status: 'completed',
            since: options.since,
            until: options.until,
            limit: fetchLimit,
            offset: options.offset,
        });
        return entries.map(entry => ({ entry }));
    }

    if (store.listRecentProcesses) {
        const entries = await store.listRecentProcesses({
            workspaceId,
            since: options.since,
            until: options.until,
            limit: fetchLimit,
            offset: options.offset,
        });
        return entries.map(entry => ({ entry }));
    }

    const processes = await store.getAllProcesses({
        workspaceId,
        status: 'completed',
        since: options.since,
        until: options.until,
        limit: fetchLimit,
        offset: options.offset,
    });
    return processes.map(process => ({
        entry: entryFromProcess(process, workspaceId),
        process,
    }));
}

async function loadTurns(
    store: ProcessStore,
    workspaceId: string,
    loaded: LoadedProcessEntry,
): Promise<ConversationTurn[] | undefined> {
    if (loaded.process?.conversationTurns) {
        return loaded.process.conversationTurns;
    }
    if (store.getConversationTurns) {
        return store.getConversationTurns(loaded.entry.id);
    }
    const process = await store.getProcess(loaded.entry.id, workspaceId);
    return process?.conversationTurns;
}

export async function selectEligibleDreamConversations(
    options: SelectEligibleDreamConversationsOptions,
): Promise<DreamConversationSelection> {
    const plan = planDreamSelection({
        workspaceId: options.workspaceId,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.coveredRanges ? { coveredRanges: options.coveredRanges } : {}),
    });
    const { workspaceId } = plan;
    const loadedEntries = await loadRecentCompletedProcesses(options.store, workspaceId, options, plan.fetchLimit);
    const conversations: DreamEligibleConversation[] = [];
    const skipped = {
        wrongWorkspace: 0,
        nonCompleted: 0,
        archived: 0,
        missingProcess: 0,
        noVisibleTurns: 0,
        fullyCovered: 0,
    };

    for (const loaded of loadedEntries) {
        const { entry } = loaded;
        const screened = screenDreamEntry(workspaceId, entry);
        if (screened) {
            skipped[screened] += 1;
            continue;
        }

        const turns = await loadTurns(options.store, workspaceId, loaded);
        if (!turns) {
            skipped.missingProcess += 1;
            continue;
        }

        const outcome = buildDreamConversation(workspaceId, entry, turns, plan.coveredRanges.get(entry.id) ?? []);
        if ('skip' in outcome) {
            skipped[outcome.skip] += 1;
            continue;
        }
        conversations.push(outcome.conversation);

        if (conversations.length >= plan.limit) {
            break;
        }
    }

    return {
        workspaceId,
        conversations,
        scannedProcessCount: loadedEntries.length,
        skipped,
    };
}
