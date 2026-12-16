/**
 * Tests for ConversationTurnBubble turnSource badge — verifies cron/wakeup badges
 * appear correctly on conversation turns.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />,
}));

function makeTurn(overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return {
        role: 'user',
        content: 'Hello',
        timestamp: '2026-01-15T10:00:00Z',
        streaming: false,
        timeline: [],
        ...overrides,
    };
}

describe('ConversationTurnBubble turnSource badge', () => {
    it('renders cron badge when turnSource.source is cron', () => {
        const { container } = render(
            <ConversationTurnBubble
                turn={makeTurn({
                    turnSource: { source: 'cron', cronId: 'cron-123' },
                })}
            />,
        );
        const badge = container.querySelector('[data-testid="turn-source-badge"]');
        expect(badge).toBeTruthy();
        expect(badge?.textContent).toContain('cron');
        expect(badge?.querySelector('[data-testid="cron-icon"]')).toBeTruthy();
        expect(badge?.getAttribute('title')).toContain('Cron tick');
        expect(badge?.getAttribute('title')).toContain('cron-123');
    });

    it('renders wakeup badge when turnSource.source is wakeup', () => {
        const { container } = render(
            <ConversationTurnBubble
                turn={makeTurn({
                    turnSource: { source: 'wakeup', wakeupId: 'wake-456' },
                })}
            />,
        );
        const badge = container.querySelector('[data-testid="turn-source-badge"]');
        expect(badge).toBeTruthy();
        expect(badge?.textContent).toContain('wakeup');
        expect(badge?.textContent).toContain('⏰');
        expect(badge?.getAttribute('title')).toContain('Scheduled wakeup');
        expect(badge?.getAttribute('title')).toContain('wake-456');
    });

    it('does not render turnSource badge when turnSource is absent', () => {
        const { container } = render(
            <ConversationTurnBubble turn={makeTurn()} />,
        );
        expect(container.querySelector('[data-testid="turn-source-badge"]')).toBeNull();
    });

    it('renders a trigger badge rather than a wakeup badge for CI deliveries', () => {
        const { container } = render(
            <ConversationTurnBubble turn={makeTurn({
                turnSource: { source: 'trigger', triggerId: 'ci-monitor', deliveryId: 'ci-delivery' },
            })} />,
        );
        const badge = container.querySelector('[data-testid="turn-source-badge"]');
        expect(badge?.textContent).toContain('trigger');
        expect(badge?.textContent).not.toContain('wakeup');
        expect(badge?.getAttribute('title')).toBe('Trigger (ci-monitor)');
    });

    it('does not render turnSource badge on assistant turns', () => {
        const { container } = render(
            <ConversationTurnBubble
                turn={makeTurn({
                    role: 'assistant',
                    turnSource: { source: 'cron', cronId: 'cron-1' },
                })}
            />,
        );
        // The badge is only rendered for user turns (isUser check)
        expect(container.querySelector('[data-testid="turn-source-badge"]')).toBeNull();
    });
});

describe('ConversationTurnBubble steered label', () => {
    it('labels a user turn that was steered into the running turn', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ steered: true })} />);
        const label = container.querySelector('[data-testid="steered-label"]');
        expect(label?.textContent).toBe('Follow-up sent during reply');
        expect(label?.closest('.turn-bubble')).toBeTruthy();
        expect(label?.getAttribute('role')).toBeNull();
        expect(label?.getAttribute('tabindex')).toBeNull();
        expect(container.querySelector('[data-testid="user-plain-text"]')?.textContent).toBe('Hello');
    });

    it('shows no label on a normal user turn', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn()} />);
        expect(container.querySelector('[data-testid="steered-label"]')).toBeNull();
    });

    it('shows no label on an assistant turn even if steered is set', () => {
        const { container } = render(<ConversationTurnBubble turn={makeTurn({ role: 'assistant', steered: true })} />);
        expect(container.querySelector('[data-testid="steered-label"]')).toBeNull();
    });
});
