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

vi.mock('../../src/diff/markdown-renderer', () => ({
    renderMarkdownToHtml: (s: string) => `<p>${s}</p>`,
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

describe('ConversationTurnBubble redesign — no avatar tiles', () => {
    it.each(['user', 'assistant'] as const)('renders no avatar for %s turns', role => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role })} />);
        expect(container.querySelector('.turn-avatar')).toBeNull();
    });

    it('renders no avatar for run-script turns', () => {
        const { container } = render(
            <ConversationTurnBubble turn={makeTurn({ role: 'assistant', content: 'out' })} processType="run-script" />,
        );
        expect(container.querySelector('.turn-avatar')).toBeNull();
    });
});

describe('ConversationTurnBubble redesign — user bubble surface', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('user inner bubble has the soft-gray turn-bubble background by default', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        const bubble = container.querySelector('.turn-bubble');
        expect(bubble).toBeTruthy();
        expect(bubble!.className).toContain('bg-[#f3f4f6]');
        expect(bubble!.className).toContain('rounded-2xl');
    });

    it('user inner bubble has no border by default (only a soft background)', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        const bubble = container.querySelector('.turn-bubble') as HTMLElement;
        // The default user bubble must not advertise a border utility class.
        expect(bubble.className).not.toMatch(/\bborder\b/);
    });

    it('user inner bubble is capped to ~78% of the conversation column on desktop', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        const bubble = container.querySelector('.turn-bubble') as HTMLElement;
        expect(bubble.className).toContain('max-w-[85%]');
        expect(bubble.className).toContain('sm:max-w-[78%]');
    });

    it('user plain-text content carries a light foreground in dark mode for readability on the dark bubble', () => {
        const { getByTestId } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user', content: 'Hello world' })} />);
        const text = getByTestId('user-plain-text');
        // Dark bubble background is dark:bg-[#2a2a2c]; the text needs a light dark-mode color
        // so it does not inherit a near-black default and vanish against the surface.
        expect(text.className).toContain('text-[#1e1e1e]');
        expect(text.className).toContain('dark:text-[#cccccc]');
    });

    it('pinned user bubble switches to the amber palette and gains a border', () => {
        const { container } = render(
            <ConversationTurnBubble turn={makeTurn({ role: 'user', pinnedAt: '2026-01-15T10:31:00Z' })} />
        );
        const bubble = container.querySelector('.turn-bubble') as HTMLElement;
        expect(bubble.className).toContain('bg-[#fff8c5]');
        expect(bubble.className).toContain('border');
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

    it('assistant turn does not render a turn-bubble surface (the body is borderless)', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant' })} />);
        expect(container.querySelector('.turn-bubble')).toBeNull();
        expect(container.querySelector('.turn-body')).toBeTruthy();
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

describe('ConversationTurnBubble redesign — role-label is screen-reader-only', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('user role label keeps text "You" but is visually hidden via sr-only', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        const label = container.querySelector('.role-label') as HTMLElement;
        expect(label).toBeTruthy();
        expect(label.textContent).toBe('You');
        expect(label.className).toContain('sr-only');
    });

    it('assistant role label keeps text "Assistant" but is visually hidden via sr-only', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant' })} />);
        const label = container.querySelector('.role-label') as HTMLElement;
        expect(label).toBeTruthy();
        expect(label.textContent).toBe('Assistant');
        expect(label.className).toContain('sr-only');
    });
});

describe('ConversationTurnBubble redesign — outer wrapper layout', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        ['assistant', 'turn-body'],
        ['user', 'turn-bubble'],
    ] as const)('outer wrapper for a %s turn holds only the message body', (role, bodyClass) => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role })} />);
        const wrapper = container.querySelector('.chat-message') as HTMLElement;
        const children = Array.from(wrapper.children);
        expect(children.length).toBe(1);
        expect(children[0].classList.contains(bodyClass)).toBe(true);
    });
});
