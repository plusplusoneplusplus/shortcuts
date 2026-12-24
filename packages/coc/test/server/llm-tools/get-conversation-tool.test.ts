/**
 * Unit tests for createGetConversationTool:
 * paging, prose-only mode, and the process store fallback.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    createGetConversationTool,
} from '../../../src/server/llm-tools/get-conversation-tool';
import type { ProcessStore, ConversationTurn, ToolCall, AIProcess } from '@plusplusoneplusplus/forge';

// Minimal invocation stub for handler calls
const invocationStub = {
    sessionId: 'session-1',
    toolCallId: 'call-1',
    toolName: 'get_conversation',
    arguments: {},
};

// ============================================================================
// Test fixtures
// ============================================================================

function makeToolCall(overrides?: Partial<ToolCall>): ToolCall {
    return {
        id: 'tc-' + Math.random().toString(36).slice(2),
        name: 'Read',
        status: 'completed',
        startTime: new Date('2026-04-25T10:00:00Z'),
        args: { file_path: '/tmp/foo.ts' },
        result: 'short result',
        ...overrides,
    };
}

function makeTurn(overrides?: Partial<ConversationTurn>): ConversationTurn {
    return {
        role: 'user',
        content: 'hello',
        timestamp: new Date('2026-04-25T10:00:00Z'),
        turnIndex: 0,
        timeline: [],
        ...overrides,
    };
}

function makeStore(opts?: {
    turns?: ConversationTurn[];
    process?: Partial<AIProcess>;
    omitGetTurns?: boolean;
}): ProcessStore {
    const store: Partial<ProcessStore> = {};
    if (!opts?.omitGetTurns) {
        store.getConversationTurns = vi.fn().mockResolvedValue(opts?.turns ?? []);
    }
    store.getProcess = vi.fn().mockResolvedValue(
        opts?.process
            ? {
                  id: 'proc-1',
                  type: 'chat',
                  promptPreview: 'preview',
                  fullPrompt: 'preview',
                  status: 'completed',
                  startTime: new Date('2026-04-25T10:00:00Z'),
                  title: 'Test session',
                  conversationTurns: opts?.turns ?? [],
                  ...opts.process,
              }
            : undefined,
    );
    return store as ProcessStore;
}

// ============================================================================
// Tool shape
// ============================================================================

describe('createGetConversationTool', () => {
    it('falls back to process.conversationTurns when getConversationTurns is absent', async () => {
        const turns = [makeTurn({ turnIndex: 0, content: 'fallback hello' })];
        const store = makeStore({
            turns,
            process: { conversationTurns: turns },
            omitGetTurns: true,
        });
        const { tool } = createGetConversationTool({ store });

        const result = await tool.handler({ processId: 'proc-1' }, invocationStub);

        expect(result.totalTurns).toBe(1);
        expect(result.transcript).toContain('fallback hello');
    });

    it('returns process metadata (title, status, startTime)', async () => {
        const store = makeStore({
            turns: [makeTurn({ content: 'hi' })],
            process: { title: 'My Title', status: 'completed' },
        });
        const { tool } = createGetConversationTool({ store });

        const result = await tool.handler({ processId: 'proc-1' }, invocationStub);

        expect(result.title).toBe('My Title');
        expect(result.status).toBe('completed');
        expect(result.startTime).toBe('2026-04-25T10:00:00.000Z');
    });
});

// ============================================================================
// Tool handler — paging and includeToolCalls
// ============================================================================

describe('createGetConversationTool — paging', () => {
    it('honors fromTurn/toTurn window', async () => {
        const turns: ConversationTurn[] = [];
        for (let i = 0; i < 10; i++) {
            turns.push(makeTurn({ turnIndex: i, content: `turn-${i}` }));
        }
        const store = makeStore({ turns });
        const { tool } = createGetConversationTool({ store });

        const result = await tool.handler(
            { processId: 'proc-1', fromTurn: 3, toTurn: 5 },
            invocationStub,
        );

        expect(result.totalTurns).toBe(10);
        expect(result.returnedTurns).toBe(3);
        expect(result.transcript).toContain('turn-3');
        expect(result.transcript).toContain('turn-4');
        expect(result.transcript).toContain('turn-5');
        expect(result.transcript).not.toContain('turn-6');
        expect(result.truncated).toBe(true); // window != full
    });

    it('omits tool calls when includeToolCalls=false', async () => {
        const turns: ConversationTurn[] = [
            makeTurn({
                role: 'assistant',
                content: 'thinking',
                turnIndex: 0,
                toolCalls: [makeToolCall({ name: 'Edit', args: { file_path: '/x.ts' } })],
            }),
        ];
        const store = makeStore({ turns });
        const { tool } = createGetConversationTool({ store });

        const result = await tool.handler(
            { processId: 'proc-1', includeToolCalls: false },
            invocationStub,
        );

        expect(result.transcript).toContain('thinking');
        expect(result.transcript).not.toContain('Edit(');
        expect(result.transcript).not.toContain('tool_calls:');
    });
});
