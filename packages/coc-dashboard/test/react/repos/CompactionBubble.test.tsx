/**
 * Tests for the synthetic in-progress `/compact` bubble (AC-02).
 *
 * The bubble is a PURE client render shown while compaction runs — it is never
 * persisted as a conversation turn and never enters model history. It must read
 * as a recognizable user `/compact` action and show a live "Compacting context…"
 * status, surfacing any custom instructions the user typed.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { CompactionBubble, CompactionErrorNote } from '../../../src/react/features/chat/CompactionBubble';

afterEach(() => cleanup());

describe('CompactionBubble', () => {
    it('shows queued state and cancels only the requested operation', () => {
        const cancel = vi.fn();
        const { rerender } = render(<CompactionBubble queued onCancel={cancel} instructions="keep decisions" />);
        expect(screen.getByRole('status').textContent).toContain('Compaction queued');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(cancel).toHaveBeenCalledTimes(1);
        rerender(<CompactionBubble onCancel={cancel} />);
        expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    });

    it('renders the in-progress "Compacting context…" status', () => {
        render(<CompactionBubble />);
        expect(screen.getByTestId('compaction-bubble')).toBeTruthy();
        expect(screen.getByTestId('compaction-bubble-status').textContent).toMatch(/Compacting context/);
    });

    it('represents the action as a recognizable /compact command', () => {
        render(<CompactionBubble />);
        // No custom instructions → bare command, no trailing space.
        expect(screen.getByTestId('compaction-bubble-command').textContent).toBe('/compact');
    });

    it('surfaces custom instructions after the /compact token', () => {
        render(<CompactionBubble instructions="focus on the auth refactor" />);
        expect(screen.getByTestId('compaction-bubble-command').textContent).toBe('/compact focus on the auth refactor');
    });

    it('trims whitespace-only instructions back to the bare command', () => {
        render(<CompactionBubble instructions="   " />);
        expect(screen.getByTestId('compaction-bubble-command').textContent).toBe('/compact');
    });

    it('is styled as a user-message-style bubble (right-aligned)', () => {
        render(<CompactionBubble />);
        const bubble = screen.getByTestId('compaction-bubble');
        expect(bubble.className).toContain('justify-end');
        expect(bubble.className).toContain('chat-message');
    });
});

describe('CompactionErrorNote', () => {
    it('shows a failed compaction as a quiet status, not an alert, and dismisses it', () => {
        const dismiss = vi.fn();
        render(<CompactionErrorNote error="thread busy" onDismiss={dismiss} />);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.getByTestId('compaction-error').textContent).toContain("Compaction didn't run: thread busy");
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(dismiss).toHaveBeenCalledTimes(1);
    });
});
