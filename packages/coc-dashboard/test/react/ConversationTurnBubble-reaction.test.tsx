/**
 * AI emoji reactions (`react` tool): read from the reply's tool calls and
 * shown under the user's message bubble.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import { getUserTurnReaction, isReactToolName } from '../../src/react/features/chat/conversation/reactions';
import type { ClientConversationTurn, ClientToolCall } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));
vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />,
}));
vi.mock('../../src/react/diff/markdown-renderer', () => ({
    renderMarkdownToHtml: (s: string) => `<p>${s}</p>`,
}));

const user = (content: string): ClientConversationTurn => ({ role: 'user', content, timeline: [] });
const call = (emoji: unknown, overrides: Partial<ClientToolCall> = {}): ClientToolCall => ({
    id: `c-${String(emoji)}`, toolName: 'react', args: { emoji }, status: 'completed', ...overrides,
});
const reply = (calls: ClientToolCall[], viaTimeline = true): ClientConversationTurn => ({
    role: 'assistant', content: 'Nice work.',
    timeline: viaTimeline ? calls.map(toolCall => ({ type: 'tool-complete' as const, timestamp: '', toolCall })) : [],
    ...(viaTimeline ? {} : { toolCalls: calls }),
});

describe('isReactToolName', () => {
    it('matches the bare and MCP-bridged names only', () => {
        expect(isReactToolName('react')).toBe(true);
        expect(isReactToolName('mcp__coc_llm_tools__react')).toBe(true);
        expect(isReactToolName('coc_llm_tools-react')).toBe(true);
        expect(isReactToolName('reaction')).toBe(false);
        expect(isReactToolName(undefined)).toBe(false);
    });
});

describe('getUserTurnReaction', () => {
    it('reads a completed react call from the reply timeline', () => {
        expect(getUserTurnReaction([user('done all'), reply([call('🎉')])], 0)).toBe('🎉');
    });

    it('falls back to toolCalls and parses string args', () => {
        const turns = [user('hi'), reply([call('x', { args: '{"emoji":"👍"}', toolName: 'coc_llm_tools-react' })], false)];
        expect(getUserTurnReaction(turns, 0)).toBe('👍');
    });

    it('uses the last reaction and ignores failed or running calls', () => {
        const turns = [user('hi'), reply([call('👍'), call('🎉'), call('❌', { status: 'failed' }), call('⏳', { status: 'running' })])];
        expect(getUserTurnReaction(turns, 0)).toBe('🎉');
    });

    it('only looks at replies before the next user message', () => {
        const turns = [user('a'), reply([]), user('b'), reply([call('🎉')])];
        expect(getUserTurnReaction(turns, 0)).toBeUndefined();
        expect(getUserTurnReaction(turns, 2)).toBe('🎉');
        expect(getUserTurnReaction(turns, 3)).toBeUndefined();
    });
});

describe('ConversationTurnBubble reaction pill', () => {
    it('shows the reaction under a user bubble', () => {
        const { getByTestId } = render(<ConversationTurnBubble turn={user('done all')} reaction="🎉" />);
        expect(getByTestId('turn-reaction').textContent).toBe('🎉1');
        expect(getByTestId('turn-reaction').getAttribute('aria-label')).toBe('AI reacted with 🎉');
    });

    it('shows nothing without a reaction', () => {
        const { queryByTestId } = render(<ConversationTurnBubble turn={user('done all')} />);
        expect(queryByTestId('turn-reaction')).toBeNull();
    });

    it('hides the react tool call in the reply', () => {
        const { container } = render(<ConversationTurnBubble turn={reply([call('🎉')])} />);
        expect(container.textContent).not.toContain('react');
        expect(container.textContent).toContain('Nice work.');
    });
});
