/**
 * Unit tests for the createSearchConversationsTool factory.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    createSearchConversationsTool,
} from '../../../src/server/llm-tools/search-conversations-tool';
import type { ProcessStore, ConversationSearchResult } from '@plusplusoneplusplus/forge';

// Minimal invocation stub for handler calls
const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'search_conversations',
    arguments: {},
};

function makeMockStore(searchResults?: { results: ConversationSearchResult[]; total: number }): ProcessStore {
    const store: Partial<ProcessStore> = {};
    if (searchResults !== undefined) {
        store.searchConversations = vi.fn().mockResolvedValue(searchResults);
    }
    return store as ProcessStore;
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

describe('createSearchConversationsTool', () => {
    it('returns search results with <mark> tags stripped', async () => {
        const searchResult = makeSearchResult();
        const store = makeMockStore({ results: [searchResult], total: 1 });
        const { tool } = createSearchConversationsTool(store);

        const result = await tool.handler({ query: 'SQLite' }, invocationStub);

        expect(result.results).toHaveLength(1);
        expect(result.results[0].snippet).toBe('We decided to use SQLite for storage');
        expect(result.results[0].snippet).not.toContain('<mark>');
        expect(result.total).toBe(1);
        expect(result.query).toBe('SQLite');
    });

    it('overrides default workspaceId when provided in args', async () => {
        const store = makeMockStore({ results: [], total: 0 });
        const { tool } = createSearchConversationsTool(store, 'default-ws');

        await tool.handler({ query: 'test', workspaceId: 'override-ws' }, invocationStub);

        expect(store.searchConversations).toHaveBeenCalledWith('test', {
            workspaceId: 'override-ws',
            since: undefined,
            until: undefined,
            limit: 10,
            offset: 0,
        });
    });

    it('passes since, until, and offset to keyword search', async () => {
        const store = makeMockStore({ results: [], total: 0 });
        const { tool } = createSearchConversationsTool(store);

        await tool.handler({
            query: 'test',
            since: '2026-04-29T00:00:00.000-07:00',
            until: '2026-04-30T00:00:00.000-07:00',
            offset: 50,
        }, invocationStub);

        expect(store.searchConversations).toHaveBeenCalledWith('test', {
            workspaceId: undefined,
            since: new Date('2026-04-29T00:00:00.000-07:00'),
            until: new Date('2026-04-30T00:00:00.000-07:00'),
            limit: 10,
            offset: 50,
        });
    });
});
