import { describe, it, expect, vi, beforeEach } from 'vitest';
import { READ_ONLY_SYSTEM_MESSAGE } from '../../src/agents';
import { executorPromptConstants } from '@plusplusoneplusplus/coc-native';

const mockCreateSuggestFollowUpsTool = vi.fn(() => ({ name: 'suggest_follow_ups' }));
vi.mock('../../src/server/llm-tools/suggest-follow-ups-tool', () => ({
    createSuggestFollowUpsTool: () => mockCreateSuggestFollowUpsTool(),
}));

import {
    buildFollowUpSuggestionsAddon,
    buildSearchConversationsAddon,
} from '../../src/server/executors/prompt-builder';

// ============================================================================
// READ_ONLY_SYSTEM_MESSAGE content contract
// ============================================================================

// The constant rides the user turn (the native chat-mode directive), and its
// content contract is still load-bearing.
describe('READ_ONLY_SYSTEM_MESSAGE', () => {
    it('does not permit arbitrary file writes', async () => {
        // The message must restrict general writes; only the plan file, the
        // attached note file, and .goal.md specs are allowed exceptions. This
        // test is a regression guard against widening the message to allow
        // broad writes.
        const realMsg = READ_ONLY_SYSTEM_MESSAGE;
        expect(realMsg).toContain('read-only');
        // Must not grant blanket write access
        expect(realMsg).not.toMatch(/you may (create|write|modify) any file/i);
    });

    it('is the read-only section the native chat-mode directive sends', () => {
        // The directive text runs natively with its own copy of the rules.
        expect(executorPromptConstants().READ_ONLY_SYSTEM_MESSAGE).toBe(READ_ONLY_SYSTEM_MESSAGE);
    });
});

// ============================================================================
// buildFollowUpSuggestionsAddon
// ============================================================================

describe('buildFollowUpSuggestionsAddon', () => {
    beforeEach(() => {
        mockCreateSuggestFollowUpsTool.mockReset();
        mockCreateSuggestFollowUpsTool.mockReturnValue({ name: 'suggest_follow_ups' });
    });

    it('returns empty tools and suffix when disabled', () => {
        const result = buildFollowUpSuggestionsAddon(false, 3);
        expect(result.tools).toEqual([]);
        expect(result.suffix).toBe('');
    });

    it('wires the tool but emits no suffix when enabled (guidance lives in the tool description)', () => {
        const result = buildFollowUpSuggestionsAddon(true, 3);
        expect(result.tools).toHaveLength(1);
        expect(result.suffix).toBe('');
    });
});

// ============================================================================
// buildSearchConversationsAddon
// ============================================================================

describe('buildSearchConversationsAddon', () => {
    it('returns empty tools and suffix when store does not support searchConversations', () => {
        const store = {} as any; // no searchConversations method
        const result = buildSearchConversationsAddon(store);
        expect(result.tools).toEqual([]);
        expect(result.suffix).toBe('');
    });

    it('returns search_conversations and get_conversation tools when store supports searchConversations', () => {
        const store = { searchConversations: vi.fn() } as any;
        const result = buildSearchConversationsAddon(store, 'ws-1');
        expect(result.tools).toHaveLength(2);
        const names = result.tools.map(t => t.name).sort();
        expect(names).toEqual(['get_conversation', 'search_conversations']);
        // The tools are wired (asserted above); their prompt suffix was
        // intentionally trimmed, so no guidance text is appended.
    });

    it('does not emit a suffix (conversation-history guidance trimmed)', () => {
        const store = { searchConversations: vi.fn() } as any;
        const result = buildSearchConversationsAddon(store);
        expect(result.suffix).toBe('');
    });
});
