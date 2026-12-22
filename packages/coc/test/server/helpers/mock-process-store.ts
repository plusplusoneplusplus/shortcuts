/**
 * Shared mock factory for ProcessStore with in-memory backing maps.
 *
 * Consolidates the duplicated createMockStore() from:
 *   - test/server/queue-executor-bridge.test.ts
 *   - test/server/executor-session-tracking.test.ts
 */

import { vi } from 'vitest';
import { HistoryAwareProcessMap } from '../../helpers/history-aware-process-map';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { createTestDatabase } from '../../helpers/test-database';
import type { ProcessStore, AIProcess, WorkspaceInfo, ConversationTurn, TimelineItem, ProcessIndexEntry } from '@plusplusoneplusplus/forge';

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

/** Extended mock store with observable backing data for test assertions */
export interface MockProcessStore extends ProcessStore {
    /** Backing map — inspect directly for assertions */
    processes: Map<string, AIProcess>;
    /** Accumulated output chunks per process ID */
    outputs: Map<string, string[]>;
    /** Completion events per process ID */
    completions: Map<string, { status: string; duration: string }>;
    archiveProcess(id: string): void;
    unarchiveProcess(id: string): void;
    pinProcess(id: string, pinnedAt: string): void;
    unpinProcess(id: string): void;
    setPinOrder(workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>): string[];
    archiveProcesses(ids: string[]): void;
    unarchiveProcesses(ids: string[]): void;
    getPinnedProcesses(workspaceId: string): ProcessIndexEntry[];
}

export interface MockProcessStoreOptions {
    initialProcesses?: AIProcess[];
    initialWorkspaces?: WorkspaceInfo[];
}

function matchesWorkspace(process: AIProcess, workspaceId: string | undefined): boolean {
    return !workspaceId || process.metadata?.workspaceId === workspaceId;
}

// ---------------------------------------------------------------------------
// Factory Functions
// ---------------------------------------------------------------------------

/**
 * Every method is a vi.fn() with a working in-memory implementation.
 *
 * Identical behavior to the inline createMockStore() in
 * queue-executor-bridge.test.ts and executor-session-tracking.test.ts.
 */
export function createMockProcessStore(options?: MockProcessStoreOptions): MockProcessStore {
    const processes = new HistoryAwareProcessMap();
    const outputs = new Map<string, string[]>();
    const completions = new Map<string, { status: string; duration: string }>();
    let db: NativeDatabase | undefined;

    const workspaces = new Map<string, WorkspaceInfo>();

    if (options?.initialProcesses) {
        for (const proc of options.initialProcesses) {
            processes.set(proc.id, { ...proc });
        }
    }

    if (options?.initialWorkspaces) {
        for (const ws of options.initialWorkspaces) {
            workspaces.set(ws.id, { ...ws });
        }
    }

    return {
        processes,
        outputs,
        completions,
        // Created on first use: server subsystems (queue, crons, bindings) keep
        // their tables in the process store's database.
        getDatabase: vi.fn(() => (db ??= createTestDatabase())),
        addProcess: vi.fn(async (process: AIProcess) => {
            processes.set(process.id, { ...process });
        }),
        updateProcess: vi.fn(async (id: string, updates: Partial<AIProcess>) => {
            const existing = processes.get(id);
            if (existing) {
                processes.set(id, { ...existing, ...updates });
            }
        }),
        getProcess: vi.fn(async (id: string) => processes.get(id)),
        getProcessHistory: vi.fn(async (id, workspaceId, options) => processes.getProcessHistory(id, workspaceId, options)),
        getAllProcesses: vi.fn(async (filter?: { workspaceId?: string; parentProcessId?: string; status?: string | string[]; exclude?: string[] }) => {
            let result = Array.from(processes.values());
            if (filter?.workspaceId) {
                result = result.filter(p => matchesWorkspace(p, filter.workspaceId));
            }
            if (filter?.parentProcessId) {
                result = result.filter(p => p.parentProcessId === filter.parentProcessId);
            }
            if (filter?.status) {
                const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
                result = result.filter(p => statuses.includes(p.status));
            }
            return result;
        }),
        removeProcess: vi.fn(async (id: string) => { processes.delete(id); }),
        clearProcesses: vi.fn(async () => {
            const count = processes.size;
            processes.clear();
            return count;
        }),
        getWorkspaces: vi.fn(async () => Array.from(workspaces.values())),
        registerWorkspace: vi.fn(async (ws: WorkspaceInfo) => { workspaces.set(ws.id, { ...ws }); }),
        removeWorkspace: vi.fn(async (id: string) => workspaces.delete(id)),
        updateWorkspace: vi.fn(async (id: string, updates: Partial<WorkspaceInfo>) => {
            const existing = workspaces.get(id);
            if (existing) workspaces.set(id, { ...existing, ...updates });
            return undefined;
        }),
        clearAllWorkspaces: vi.fn(async () => 0),
        getStorageStats: vi.fn(async () => ({
            totalProcesses: processes.size,
            totalWorkspaces: 0,
            storageSize: 0,
        })),
        onProcessOutput: vi.fn((_id: string, _callback: any) => () => {}),
        emitProcessOutput: vi.fn((id: string, content: string) => {
            const existing = outputs.get(id) || [];
            existing.push(content);
            outputs.set(id, existing);
        }),
        emitProcessComplete: vi.fn((id: string, status: string, duration: string) => {
            completions.set(id, { status, duration });
        }),
        emitProcessEvent: vi.fn((_id: string, _event: any) => {}),
        appendConversationTurn: vi.fn(async (processId: string, makeTurn: (turnIndex: number) => ConversationTurn, options?: any) => {
            const existing = processes.get(processId);
            if (!existing) return undefined;
            let turns = existing.conversationTurns ?? [];
            if (options?.filterStreaming) {
                turns = turns.filter((t: ConversationTurn) => !(t.role === 'assistant' && t.streaming));
            }
            const turnIndex = turns.length;
            const turn = makeTurn(turnIndex);
            const allTurns = [...turns, turn];
            const extraUpdates = typeof options?.additionalUpdates === 'function'
                ? options.additionalUpdates(existing)
                : (options?.additionalUpdates ?? {});
            processes.set(processId, { ...existing, ...extraUpdates, conversationTurns: allTurns }, options?.filterStreaming);
            return { turn, allTurns };
        }),
        removePendingMessage: vi.fn(async (processId: string, messageId: string) => {
            const current = processes.get(processId);
            if (!current) return undefined;
            const pendingMessages = (current.pendingMessages ?? []).filter(message => message.id !== messageId);
            processes.set(processId, { ...current, pendingMessages });
            return pendingMessages;
        }),
        appendPendingMessage: vi.fn(async (processId: string, message: any) => {
            const existing = processes.get(processId);
            if (!existing) return undefined;
            const pendingMessages = [...(existing.pendingMessages ?? []), message];
            processes.set(processId, { ...existing, pendingMessages });
            return pendingMessages;
        }),
        upsertStreamingTurn: vi.fn(async (processId: string, content: string, streaming: boolean, timeline?: TimelineItem[]) => {
            const existing = processes.get(processId);
            if (!existing) return;
            const turns = existing.conversationTurns ?? [];
            let streamingIdx = -1;
            for (let i = turns.length - 1; i >= 0; i--) {
                if (turns[i].role === 'assistant' && turns[i].streaming) { streamingIdx = i; break; }
            }
            let updatedTurns: ConversationTurn[];
            if (streamingIdx !== -1) {
                updatedTurns = turns.map((turn: ConversationTurn, i: number) =>
                    i === streamingIdx
                        ? { ...turn, content, streaming: streaming || undefined, ...(timeline ? { timeline } : {}) }
                        : turn
                );
            } else {
                updatedTurns = [...turns, {
                    role: 'assistant' as const, content, timestamp: new Date(),
                    turnIndex: turns.length, streaming: streaming || undefined, timeline: timeline ?? [],
                }];
            }
            processes.set(processId, { ...existing, conversationTurns: updatedTurns });
        }),
        updateTurnContent: vi.fn(async (processId: string, turnIndex: number, content: string) => {
            const existing = processes.get(processId);
            if (!existing) return;
            const turns = existing.conversationTurns ?? [];
            if (!turns.some((turn: ConversationTurn) => turn.turnIndex === turnIndex)) return;
            const updatedTurns = turns.map((turn: ConversationTurn) => turn.turnIndex === turnIndex ? { ...turn, content } : turn);
            processes.set(processId, { ...existing, conversationTurns: updatedTurns }, false, true);
        }),
        updateTurnSdkEventId: vi.fn(async (processId: string, turnIndex: number, sdkEventId: string) => {
            const existing = processes.get(processId);
            if (!existing) return;
            const turns = existing.conversationTurns ?? [];
            if (turnIndex < 0 || turnIndex >= turns.length) return;
            if (turns[turnIndex].role !== 'user') return;
            const updatedTurns = turns.map((turn: ConversationTurn, i: number) => i === turnIndex ? { ...turn, sdkEventId } : turn);
            processes.set(processId, { ...existing, conversationTurns: updatedTurns });
        }),
        updateTurnRepoGroupContext: vi.fn(async (processId: string, turnIndex: number, repoGroupContext: string) => {
            const existing = processes.get(processId);
            if (!existing) return;
            const turns = existing.conversationTurns ?? [];
            if (turnIndex < 0 || turnIndex >= turns.length) return;
            if (turns[turnIndex].role !== 'user') return;
            const updatedTurns = turns.map((turn: ConversationTurn, i: number) => i === turnIndex ? { ...turn, repoGroupContext } : turn);
            processes.set(processId, { ...existing, conversationTurns: updatedTurns });
        }),
        updateTurnChatModeContext: vi.fn(async (processId: string, turnIndex: number, chatModeContext: string) => {
            const existing = processes.get(processId);
            if (!existing) return;
            const turns = existing.conversationTurns ?? [];
            if (turnIndex < 0 || turnIndex >= turns.length) return;
            if (turns[turnIndex].role !== 'user') return;
            const updatedTurns = turns.map((turn: ConversationTurn, i: number) => i === turnIndex ? { ...turn, chatModeContext } : turn);
            processes.set(processId, { ...existing, conversationTurns: updatedTurns });
        }),
        truncateConversationTurns: vi.fn(async (processId: string, fromTurnIndex: number) => {
            const existing = processes.get(processId);
            if (!existing) return undefined;
            const turns = existing.conversationTurns ?? [];
            const removed = turns.filter((t: ConversationTurn) => t.turnIndex >= fromTurnIndex);
            const allTurns = turns.filter((t: ConversationTurn) => t.turnIndex < fromTurnIndex);
            processes.set(processId, { ...existing, conversationTurns: allTurns });
            return { removed, allTurns };
        }),
        getProcessCount: vi.fn(async (filter?: { workspaceId?: string; status?: string | string[] }) => {
            let result = Array.from(processes.values());
            if (filter?.workspaceId) {
                result = result.filter(p => p.metadata?.workspaceId === filter.workspaceId);
            }
            if (filter?.status) {
                const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
                result = result.filter(p => statuses.includes(p.status));
            }
            return result.length;
        }),
        getProcessSummaries: vi.fn(async (filter?: { workspaceId?: string; status?: string | string[]; limit?: number; offset?: number }) => {
            let result = Array.from(processes.values());
            if (filter?.workspaceId) {
                result = result.filter(p => matchesWorkspace(p, filter.workspaceId));
            }
            if (filter?.status) {
                const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
                result = result.filter(p => statuses.includes(p.status));
            }
            const total = result.length;
            if (filter?.limit !== undefined) {
                const offset = filter?.offset ?? 0;
                result = result.slice(offset, offset + filter.limit);
            }
            return {
                entries: result.map(p => ({
                    id: p.id,
                    workspaceId: p.metadata?.workspaceId ?? '',
                    status: p.status,
                    type: p.type || 'clarification',
                    startTime: p.startTime instanceof Date ? p.startTime.toISOString() : String(p.startTime),
                    endTime: p.endTime instanceof Date ? p.endTime.toISOString() : p.endTime ? String(p.endTime) : undefined,
                    promptPreview: p.promptPreview,
                    error: p.error,
                    parentProcessId: p.parentProcessId,
                    title: p.title,
                    duration: p.endTime && p.startTime
                        ? new Date(p.endTime).getTime() - new Date(p.startTime).getTime()
                        : undefined,
                    // Like the real store: the latest non-empty reply, and metadata.liveStatus.text.
                    lastReplyPreview: [...(p.conversationTurns ?? [])].reverse().find(t => t.role === 'assistant' && t.content?.trim())?.content,
                    liveStatus: (p.metadata as { liveStatus?: { text?: string } } | undefined)?.liveStatus?.text,
                })),
                total,
            };
        }),
        getProcessIds: vi.fn(async () => Array.from(processes.keys())),
        archiveProcess: vi.fn((id: string) => {
            const existing = processes.get(id);
            if (existing) {
                processes.set(id, { ...existing, archived: true });
            }
        }),
        unarchiveProcess: vi.fn((id: string) => {
            const existing = processes.get(id);
            if (existing) {
                processes.set(id, { ...existing, archived: false });
            }
        }),
        pinProcess: vi.fn((id: string, pinnedAt: string) => {
            const existing = processes.get(id);
            if (existing) {
                processes.set(id, { ...existing, pinnedAt });
            }
        }),
        setPinOrder: vi.fn((workspaceId: string, entries: Array<{ id: string; pinnedAt: string }>) => {
            const updated: string[] = [];
            for (const { id, pinnedAt } of entries) {
                const existing = processes.get(id);
                if (existing?.pinnedAt && existing.metadata?.workspaceId === workspaceId) {
                    processes.set(id, { ...existing, pinnedAt });
                    updated.push(id);
                }
            }
            return updated;
        }),
        unpinProcess: vi.fn((id: string) => {
            const existing = processes.get(id);
            if (existing) {
                const { pinnedAt: _pinnedAt, ...rest } = existing;
                processes.set(id, rest);
            }
        }),
        archiveProcesses: vi.fn((ids: string[]) => {
            for (const id of ids) {
                const existing = processes.get(id);
                if (existing) {
                    processes.set(id, { ...existing, archived: true });
                }
            }
        }),
        unarchiveProcesses: vi.fn((ids: string[]) => {
            for (const id of ids) {
                const existing = processes.get(id);
                if (existing) {
                    processes.set(id, { ...existing, archived: false });
                }
            }
        }),
        getPinnedProcesses: vi.fn((_workspaceId: string) => []),
    } as MockProcessStore;
}

/**
 * Creates a minimal valid AIProcess with sensible defaults.
 * All fields can be overridden.
 */
export function createProcessFixture(overrides?: Partial<AIProcess>): AIProcess {
    return {
        id: overrides?.id ?? 'proc-test',
        type: overrides?.type ?? 'clarification',
        promptPreview: overrides?.promptPreview ?? 'test',
        fullPrompt: overrides?.fullPrompt ?? 'test prompt',
        status: overrides?.status ?? 'completed',
        startTime: overrides?.startTime ?? new Date(),
        ...overrides,
    };
}

/**
 * Convenience for creating a completed process with an SDK session and optional
 * conversation turns. Used heavily in follow-up and session-tracking tests.
 */
export function createCompletedProcessWithSession(
    id: string,
    sessionId: string,
    turns?: ConversationTurn[],
): AIProcess {
    return createProcessFixture({
        id,
        status: 'completed',
        sdkSessionId: sessionId,
        conversationTurns: turns ?? [
            { role: 'user', content: 'initial', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'reply', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ],
    });
}
