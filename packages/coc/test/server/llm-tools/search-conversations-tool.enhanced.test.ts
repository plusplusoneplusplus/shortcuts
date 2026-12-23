/**
 * Tests for the summarization path, recent-browse mode,
 * and fallback behavior.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    createSearchConversationsTool,
    type Summarizer,
} from '../../../src/server/llm-tools/search-conversations-tool';
import type {
    ProcessStore,
    ConversationSearchResult,
    ConversationTurn,
    ProcessIndexEntry,
    AIProcess,
} from '@plusplusoneplusplus/forge';

const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'search_conversations',
    arguments: {},
};

function makeTurn(role: 'user' | 'assistant', content: string, turnIndex: number): ConversationTurn {
    return {
        role,
        content,
        timestamp: new Date(),
        turnIndex,
        timeline: [],
    };
}

function makeSearchResult(overrides?: Partial<ConversationSearchResult>): ConversationSearchResult {
    return {
        processId: 'proc-1',
        turnIndex: 0,
        role: 'assistant',
        snippet: 'We decided to use <mark>SQLite</mark> for storage',
        rank: -5.0,
        processTitle: 'Database discussion',
        promptPreview: 'What database should we use?',
        processStatus: 'completed',
        processType: 'chat',
        workspaceId: 'ws-1',
        startTime: '2025-01-15T10:00:00Z',
        ...overrides,
    };
}

function makeProcessEntry(overrides?: Partial<ProcessIndexEntry>): ProcessIndexEntry {
    return {
        id: 'proc-1',
        workspaceId: 'ws-1',
        status: 'completed',
        type: 'chat',
        startTime: '2025-01-15T10:00:00Z',
        promptPreview: 'What database should we use?',
        title: 'Database discussion',
        ...overrides,
    };
}

function makeMockStore(opts?: {
    searchResults?: { results: ConversationSearchResult[]; total: number };
    turns?: ConversationTurn[];
    recentProcesses?: ProcessIndexEntry[];
    processSummaries?: { entries: ProcessIndexEntry[]; total: number };
    process?: AIProcess;
}): ProcessStore {
    const store: Partial<ProcessStore> = {};
    if (opts?.searchResults !== undefined) {
        store.searchConversations = vi.fn().mockResolvedValue(opts.searchResults);
    }
    if (opts?.turns !== undefined) {
        store.getConversationTurns = vi.fn().mockResolvedValue(opts.turns);
    }
    if (opts?.recentProcesses !== undefined) {
        store.listRecentProcesses = vi.fn().mockResolvedValue(opts.recentProcesses);
    }
    if (opts?.processSummaries !== undefined) {
        store.getProcessSummaries = vi.fn().mockResolvedValue(opts.processSummaries);
    }
    if (opts?.process !== undefined) {
        store.getProcess = vi.fn().mockResolvedValue(opts.process);
    }
    return store as ProcessStore;
}

// ============================================================================
// Recent-browse mode
// ============================================================================

describe('recent-browse mode', () => {
    it('returns recent processes when query is empty', async () => {
        const entries = [
            makeProcessEntry({ id: 'proc-1' }),
            makeProcessEntry({ id: 'proc-2', title: 'Another session' }),
        ];
        const store = makeMockStore({ recentProcesses: entries });
        const { tool } = createSearchConversationsTool(store);

        const result = await tool.handler({}, invocationStub);

        expect(result.mode).toBe('recent');
        expect(result.results).toHaveLength(2);
        expect(result.count).toBe(2);
        expect(result.total).toBe(2);
        expect(result.hasMore).toBe(false);
        expect(result.message).toContain('2');
    });

    it('passes workspace filter only in recent mode', async () => {
        const store = makeMockStore({ recentProcesses: [] });
        const { tool } = createSearchConversationsTool(store);

        await tool.handler({ workspaceId: 'ws-abc123' }, invocationStub);

        expect(store.listRecentProcesses).toHaveBeenCalledWith(expect.objectContaining({
            workspaceId: 'ws-abc123',
            since: undefined,
            until: undefined,
        }));
    });

    it('passes bounded since and until with pagination in recent mode', async () => {
        const store = makeMockStore({
            recentProcesses: [makeProcessEntry({ id: 'p1' }), makeProcessEntry({ id: 'p2' })],
            processSummaries: { entries: [makeProcessEntry()], total: 75 },
        });
        const { tool } = createSearchConversationsTool(store);

        const result = await tool.handler({
            workspaceId: 'ws-abc123',
            since: '2026-04-29T00:00:00.000-07:00',
            until: '2026-04-30T00:00:00.000-07:00',
            limit: 50,
            offset: 50,
        }, invocationStub);

        expect(store.listRecentProcesses).toHaveBeenCalledWith(expect.objectContaining({
            workspaceId: 'ws-abc123',
            since: new Date('2026-04-29T00:00:00.000-07:00'),
            until: new Date('2026-04-30T00:00:00.000-07:00'),
            limit: 51,
            offset: 50,
        }));
        expect(result.count).toBe(2);
        expect(result.total).toBe(75);
        expect(result.hasMore).toBe(true);
    });

    it('excludes current process from recent results', async () => {
        const entries = [
            makeProcessEntry({ id: 'current-proc' }),
            makeProcessEntry({ id: 'other-proc' }),
        ];
        const store = makeMockStore({ recentProcesses: entries });
        const { tool } = createSearchConversationsTool({
            store,
            currentProcessId: 'current-proc',
        });

        await tool.handler({}, invocationStub);

        expect(store.listRecentProcesses).toHaveBeenCalledWith(
            expect.objectContaining({
                excludeProcessId: 'current-proc',
            }),
        );
    });

    it('falls back to getProcessSummaries when listRecentProcesses is not available', async () => {
        const entries = [makeProcessEntry({ id: 'proc-1' }), makeProcessEntry({ id: 'proc-2' })];
        const store = makeMockStore({
            processSummaries: { entries, total: 2 },
        });
        const { tool } = createSearchConversationsTool(store);

        const result = await tool.handler({}, invocationStub);

        expect(result.mode).toBe('recent');
        expect(result.results).toHaveLength(2);
    });
});

// ============================================================================
// Summarization mode
// ============================================================================

describe('summarization mode', () => {
    const turns = [
        makeTurn('user', 'Should we use SQLite?', 0),
        makeTurn('assistant', 'Yes, SQLite is a great choice for local storage.', 1),
    ];

    it('calls summarizer for each unique session', async () => {
        const mockSummarizer: Summarizer = vi.fn().mockResolvedValue('Summary of SQLite discussion');

        const store = makeMockStore({
            searchResults: {
                results: [makeSearchResult({ processId: 'proc-1' })],
                total: 1,
            },
            turns,
        });

        const { tool } = createSearchConversationsTool({
            store,
            summarizer: mockSummarizer,
        });

        const result = await tool.handler({ query: 'SQLite', summarize: true }, invocationStub);

        expect(result.mode).toBe('summarized');
        expect(result.results).toHaveLength(1);
        expect(result.results[0].summary).toBe('Summary of SQLite discussion');
        expect(mockSummarizer).toHaveBeenCalledOnce();
    });

    it('falls back to raw preview when summarizer throws', async () => {
        const failingSummarizer: Summarizer = vi.fn().mockRejectedValue(new Error('AI unavailable'));

        const store = makeMockStore({
            searchResults: {
                results: [makeSearchResult()],
                total: 1,
            },
            turns,
        });

        const { tool } = createSearchConversationsTool({
            store,
            summarizer: failingSummarizer,
        });

        const result = await tool.handler({ query: 'SQLite', summarize: true }, invocationStub);

        expect(result.results).toHaveLength(1);
        // Should contain raw preview, not throw
        expect(result.results[0].summary).toBeDefined();
        expect(result.results[0].summary.length).toBeGreaterThan(0);
    });

    it('uses getProcess fallback when getConversationTurns is not available', async () => {
        const mockSummarizer: Summarizer = vi.fn().mockResolvedValue('Summary via getProcess');

        const store = makeMockStore({
            searchResults: {
                results: [makeSearchResult()],
                total: 1,
            },
            process: {
                id: 'proc-1',
                conversationTurns: turns,
            } as AIProcess,
        });

        const { tool } = createSearchConversationsTool({
            store,
            summarizer: mockSummarizer,
        });

        const result = await tool.handler({ query: 'SQLite', summarize: true }, invocationStub);

        expect(result.results[0].summary).toBe('Summary via getProcess');
        expect(store.getProcess).toHaveBeenCalledWith('proc-1');
    });
});

// ============================================================================
// Current session exclusion
// ============================================================================

describe('current session exclusion', () => {
    it('excludes current process from search results', async () => {
        const store = makeMockStore({
            searchResults: {
                results: [
                    makeSearchResult({ processId: 'current-proc' }),
                    makeSearchResult({ processId: 'other-proc', processTitle: 'Other' }),
                ],
                total: 2,
            },
        });

        const { tool } = createSearchConversationsTool({
            store,
            currentProcessId: 'current-proc',
        });

        const result = await tool.handler({ query: 'test' }, invocationStub);

        expect(result.results).toHaveLength(1);
        expect(result.results[0].processId).toBe('other-proc');
    });
});
