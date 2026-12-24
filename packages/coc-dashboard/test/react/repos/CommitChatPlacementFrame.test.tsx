import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../../../src/react/utils/config', () => ({
    // The frame gates its chat drop target on this flag; keep it on so these
    // dormancy/resize cases run against the same wiring as production.
    isSessionContextAttachmentsEnabled: () => true,
}));

vi.mock('../../../src/react/features/git/commits/CommitChatPanel', () => ({
    CommitChatPanel: (props: any) => (
        <div
            data-testid="commit-chat-panel"
            data-workspace-id={props.workspaceId}
            data-commit-hash={props.commitHash}
            data-commit-message={props.commitMessage ?? ''}
            data-hide-empty-header={props.hideEmptyHeader ? 'true' : 'false'}
        />
    ),
}));

import { CommitChatPlacementFrame } from '../../../src/react/features/git/commits/CommitChatPlacementFrame';
import { LENS_SIZE_STORAGE_KEY, ReviewChatPlacementFrame } from '../../../src/react/features/git/reviewChat/ReviewChatPlacementFrame';

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.removeItem(LENS_SIZE_STORAGE_KEY);
});

afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem(LENS_SIZE_STORAGE_KEY);
});

const KNOWN_RECT: DOMRect = {
    left: 500, top: 200, right: 920, bottom: 600,
    width: 420, height: 400, x: 500, y: 200, toJSON: () => ({}),
};

/**
 * Simulate mouse far away from the lens.
 * The dormant engine uses window-level mousemove with a 24ms throttle,
 * so we advance the clock past the throttle before dispatching.
 */
function simulateMouseFarAway(el: HTMLElement) {
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(KNOWN_RECT);
    vi.advanceTimersByTime(30);
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 50, clientY: 50 }));
}

function simulateMouseOnElement(el: HTMLElement) {
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(KNOWN_RECT);
    vi.advanceTimersByTime(30);
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 600, clientY: 300 }));
}

describe('CommitChatPlacementFrame', () => {
    it('renders a bottom-right lens frame with close and pin actions', () => {
        const onClose = vi.fn();
        const onMinimize = vi.fn();
        const onRestore = vi.fn();
        const onPin = vi.fn();

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                commitMessage="fix: lens"
                presentation="lens"
                onClose={onClose}
                onMinimize={onMinimize}
                onRestore={onRestore}
                onPin={onPin}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        expect(lens.className).toContain('absolute');
        expect(lens.className).toContain('bottom-4');
        expect(lens.className).toContain('right-4');
        expect(screen.getByTestId('commit-chat-lens-resize-grip')).toHaveClass('cursor-nwse-resize');
        expect(screen.getByTestId('commit-chat-lens-header')).toBeTruthy();
        expect(screen.getByTestId('commit-chat-panel').getAttribute('data-hide-empty-header')).toBe('true');

        fireEvent.click(screen.getByTestId('commit-chat-minimize-btn'));
        fireEvent.click(screen.getByTestId('commit-chat-pin-btn'));
        fireEvent.click(screen.getByTestId('commit-chat-frame-close-btn'));

        expect(onMinimize).toHaveBeenCalledOnce();
        expect(onRestore).not.toHaveBeenCalled();
        expect(onPin).toHaveBeenCalledOnce();
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('renders a compact restorable pill when the lens is minimized', () => {
        const onRestore = vi.fn();

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
                isMinimized
                onRestore={onRestore}
            />,
        );

        expect(screen.getByTestId('commit-chat-lens-minimized')).toHaveTextContent('Commit Chat');
        expect(screen.getByTestId('commit-chat-lens-minimized')).toHaveTextContent('abc123d');
        const hiddenBody = screen.getByTestId('commit-chat-lens-hidden-body');
        expect(hiddenBody).toHaveClass('hidden');
        expect(hiddenBody.getAttribute('inert')).toBeNull();
        expect(hiddenBody.style.userSelect).toBe('');
        expect(screen.getByTestId('commit-chat-panel')).toBeTruthy();

        fireEvent.click(screen.getByTestId('commit-chat-restore-btn'));

        expect(onRestore).toHaveBeenCalledOnce();
    });

    it('renders a side-panel frame with an unpin action', () => {
        const onUnpin = vi.fn();

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="side-panel"
                onClose={() => {}}
                onUnpin={onUnpin}
            />,
        );

        expect(screen.getByTestId('commit-chat-side-panel')).toBeTruthy();
        expect(screen.getByTestId('commit-chat-side-panel-header')).toBeTruthy();
        expect(screen.queryByTestId('commit-chat-lens-resize-grip')).toBeNull();
        expect(screen.queryByTestId('commit-chat-pin-btn')).toBeNull();

        fireEvent.click(screen.getByTestId('commit-chat-unpin-btn'));

        expect(onUnpin).toHaveBeenCalledOnce();
    });

    it('sets the data-focused attribute on the lens', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        expect(lens.getAttribute('data-focused')).toBe('true');
    });

    it('does not set the data-focused attribute on side-panel presentation', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="side-panel"
                onClose={() => {}}
            />,
        );

        const panel = screen.getByTestId('commit-chat-side-panel');
        expect(panel.getAttribute('data-focused')).toBeNull();
        expect(panel.getAttribute('inert')).toBeNull();
        expect(screen.getByTestId('commit-chat-panel').parentElement?.parentElement?.getAttribute('inert')).toBeNull();
    });

    it('transitions to ghost dormant state after mouse moves away and delay elapses', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        const card = screen.getByTestId('commit-chat-lens-card');

        expect(lens.getAttribute('data-focused')).toBe('true');
        expect(card.style.opacity).toBe('1');

        act(() => { simulateMouseFarAway(card); });
        act(() => { vi.advanceTimersByTime(700); });

        expect(lens.getAttribute('data-focused')).toBe('false');
        expect(card.style.opacity).toBe('0.18');
        expect(card.style.pointerEvents).toBe('none');
        expect(card.getAttribute('inert')).toBeNull();
        expect(card.getAttribute('aria-hidden')).toBeNull();
        expect(card.style.userSelect).toBe('');
    });

    it('cancels dormant transition when mouse moves back before delay', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        const card = screen.getByTestId('commit-chat-lens-card');

        act(() => { simulateMouseFarAway(card); });
        act(() => { vi.advanceTimersByTime(300); });

        act(() => { simulateMouseOnElement(card); });
        act(() => { vi.advanceTimersByTime(500); });

        expect(lens.getAttribute('data-focused')).toBe('true');
    });

    it('stays focused when no mousemove event has been fired', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');

        act(() => { vi.advanceTimersByTime(2000); });

        expect(lens.getAttribute('data-focused')).toBe('true');
    });

    it('restores persisted lens size from localStorage on mount', () => {
        localStorage.setItem(LENS_SIZE_STORAGE_KEY, JSON.stringify({ width: 500, height: 450 }));

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        expect(lens.style.width).toBe('500px');
        expect(lens.style.height).toBe('450px');
    });

    it('persists lens size to localStorage after resize completes', () => {
        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const grip = screen.getByTestId('commit-chat-lens-resize-grip');
        const card = screen.getByTestId('commit-chat-lens-card');

        vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
            left: 500, top: 200, right: 920, bottom: 600,
            width: 420, height: 400, x: 500, y: 200, toJSON: () => ({}),
        });

        fireEvent.mouseDown(grip, { clientX: 500, clientY: 200 });
        fireEvent(window, new MouseEvent('mousemove', { clientX: 450, clientY: 150 }));
        fireEvent(window, new MouseEvent('mouseup'));

        const stored = JSON.parse(localStorage.getItem(LENS_SIZE_STORAGE_KEY)!);
        expect(stored.width).toBeGreaterThanOrEqual(320);
        expect(stored.height).toBeGreaterThanOrEqual(320);
    });

    it('ignores malformed localStorage data gracefully', () => {
        localStorage.setItem(LENS_SIZE_STORAGE_KEY, 'not-json');

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        expect(lens.style.width).not.toMatch(/^\d+px$/);
    });

    it('clamps persisted size to valid range', () => {
        localStorage.setItem(LENS_SIZE_STORAGE_KEY, JSON.stringify({ width: 100, height: 50 }));

        render(
            <CommitChatPlacementFrame
                workspaceId="ws1"
                commitHash="abc123def456"
                presentation="lens"
                onClose={() => {}}
            />,
        );

        const lens = screen.getByTestId('commit-chat-lens');
        expect(lens.style.width).toBe('320px');
        expect(lens.style.height).toBe('320px');
    });

    describe('composer autofocus on hover', () => {
        function renderLensWithInput() {
            return render(
                <ReviewChatPlacementFrame
                    title="Notes Chat"
                    presentation="lens"
                    onClose={() => {}}
                    testIdPrefix="note-chat"
                >
                    <textarea data-testid="note-composer" />
                </ReviewChatPlacementFrame>,
            );
        }

        it('does not steal focus from the composer on initial mount', () => {
            renderLensWithInput();

            expect(document.activeElement).not.toBe(screen.getByTestId('note-composer'));
        });

        it('focuses the composer input when hovering the faded card brings the lens back', () => {
            renderLensWithInput();

            const lens = screen.getByTestId('note-chat-lens');
            const card = screen.getByTestId('note-chat-lens-card');

            // Fade the lens by moving the cursor away.
            act(() => { simulateMouseFarAway(card); });
            act(() => { vi.advanceTimersByTime(700); });
            expect(lens.getAttribute('data-focused')).toBe('false');
            expect(document.activeElement).not.toBe(screen.getByTestId('note-composer'));

            // Hover the faded card: the lens comes back and the composer takes focus.
            act(() => { simulateMouseOnElement(card); });

            expect(lens.getAttribute('data-focused')).toBe('true');
            expect(document.activeElement).toBe(screen.getByTestId('note-composer'));
        });

        it('skips disabled composer inputs when coming back', () => {
            render(
                <ReviewChatPlacementFrame
                    title="Notes Chat"
                    presentation="lens"
                    onClose={() => {}}
                    testIdPrefix="note-chat"
                >
                    <textarea data-testid="note-composer" disabled />
                </ReviewChatPlacementFrame>,
            );

            const card = screen.getByTestId('note-chat-lens-card');
            act(() => { simulateMouseFarAway(card); });
            act(() => { vi.advanceTimersByTime(700); });

            act(() => { simulateMouseOnElement(card); });

            expect(document.activeElement).not.toBe(screen.getByTestId('note-composer'));
        });
    });
});
