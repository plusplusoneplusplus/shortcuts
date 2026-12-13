/**
 * A thread's result delivered back to its parent chat renders as one quiet
 * line, not a raw-JSON user bubble.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { SENTINEL_JOB_REVIEW_PREFIX } from '@plusplusoneplusplus/coc-client';
import { parseDelegatedResult } from '../../src/react/features/chat/conversation/DelegatedResultTurn';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';

afterEach(cleanup);

const review = (json: string) => `Rules for the reviewer.\n\n${SENTINEL_JOB_REVIEW_PREFIX}\n${json}`;

describe('parseDelegatedResult', () => {
    it('reads the thread title from the result JSON', () => {
        expect(parseDelegatedResult(review('{"title":"Fix Safari export","status":"completed"}'))).toEqual({ title: 'Fix Safari export' });
    });

    it('still recognises a result whose JSON does not parse', () => {
        expect(parseDelegatedResult(review('{not json'))).toEqual({ title: null });
    });

    it('ignores ordinary messages', () => {
        expect(parseDelegatedResult('Can you start a new thread?')).toBeNull();
        expect(parseDelegatedResult(undefined)).toBeNull();
    });
});

describe('ConversationTurnBubble with a delegated result', () => {
    it('shows one line naming the thread, with the raw text behind View', () => {
        const content = review('{"title":"Fix Safari export"}');
        render(<ConversationTurnBubble turn={{ role: 'user', content, timeline: [] } as any} />);
        const row = screen.getByTestId('delegated-result-turn');
        expect(row.textContent).toContain('Result from Fix Safari export');
        expect(screen.getByTestId('delegated-result-raw').textContent).toBe(content);
        expect(document.querySelector('.turn-bubble')).toBeNull();
    });

    it('leaves assistant turns alone', () => {
        render(<ConversationTurnBubble turn={{ role: 'assistant', content: review('{}'), timeline: [] } as any} />);
        expect(screen.queryByTestId('delegated-result-turn')).toBeNull();
    });
});
