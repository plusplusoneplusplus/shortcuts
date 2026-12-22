/**
 * Tests for ConversationTurnBubble — visual redesign:
 * - User turns render as a right-aligned soft-gray bubble with a trailing "Y" avatar.
 * - Assistant / script turns show an avatar tile to the left of a borderless body.
 * - Role label is screen-reader-only (visual identity comes from layout + avatar).
 * - User-turn meta row floats above the bubble on hover.
 * - Pinned user turns get an amber bubble background plus a leading pin icon.
 * - Error assistant turns get a red avatar.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => (
        <div data-testid="markdown-view" className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
    ),
}));

function makeTurn(overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return {
        role: 'user',
        content: 'Hello world',
        timestamp: '2026-01-15T10:30:00Z',
        streaming: false,
        timeline: [],
        ...overrides,
    };
}

describe('ConversationTurnBubble redesign — user bubble surface', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('pinned user bubble renders a leading 📌 marker outside the bubble surface', () => {
        const { container } = render(
            <ConversationTurnBubble turn={makeTurn({ role: 'user', pinnedAt: '2026-01-15T10:31:00Z' })} />
        );
        const bubble = container.querySelector('.turn-bubble') as HTMLElement;
        const pin = bubble.querySelector('span[title="Pinned"]') as HTMLElement;
        expect(pin).toBeTruthy();
        expect(pin.textContent).toBe('📌');
    });
});

describe('ConversationTurnBubble redesign — meta row hover behavior', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('user meta row is absolutely positioned and hidden until hover', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        const bubble = container.querySelector('.turn-bubble') as HTMLElement;
        const headerRow = bubble.querySelector('.flex.items-center') as HTMLElement;
        expect(headerRow).toBeTruthy();
        expect(headerRow.className).toContain('absolute');
        expect(headerRow.className).toContain('opacity-0');
        expect(headerRow.className).toContain('group-hover:opacity-100');
    });

    it('assistant action bar floats over the reply and is hidden until hover', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant' })} />);
        const body = container.querySelector('.turn-body') as HTMLElement;
        const bar = body.querySelector('[data-testid="turn-action-bar"]') as HTMLElement;
        expect(bar.className).toContain('absolute');
        expect(bar.className).toContain('opacity-0');
        expect(bar.className).toContain('group-hover:opacity-100');
    });

    it('assistant action bar sits on its own row under the reply, so it never covers a tool-calls bar', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant' })} />);
        const body = container.querySelector('.turn-body') as HTMLElement;
        const bar = body.querySelector('[data-testid="turn-action-bar"]') as HTMLElement;
        expect(body.className).toContain('pb-6');
        expect(bar.className).toContain('bottom-0');
        expect(bar.className).not.toContain('-top-4');
        expect((body.querySelector('[data-testid="turn-more-menu"]') as HTMLElement).className).toContain('left-0');
    });
});
