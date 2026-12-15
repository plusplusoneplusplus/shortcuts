/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createPortal } from 'react-dom';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
    SplitWorkspacePanel,
    splitWorkspaceWidthStorageKey,
    splitWorkspaceDividerStorageKey,
    splitWorkspaceChatCollapsedStorageKey,
    splitWorkspaceGitCollapsedStorageKey,
} from '../../../src/react/features/repo-detail/SplitWorkspacePanel';
import { splitWorkspaceMobilePaneStorageKey } from '../../../src/react/features/repo-detail/mobileWorkspacePane';
import { splitWorkspaceLeftCollapsedStorageKey } from '../../../src/react/features/repo-detail/WorkspaceLeftCollapse';
import { DOCK_MIN_CHAT_WIDTH, DOCK_MIN_WIDTH, RESIZE_HANDLE_TOTAL } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { readWorkspaceLeftWidth } from '../../../src/react/features/repo-detail/WorkspaceLeftWidth';
import { panelFraction } from '../../helpers/panelSize';

function setInnerWidth(px: number) {
    Object.defineProperty(window, 'innerWidth', { value: px, writable: true, configurable: true });
}

// Toggle the responsive fallback per test without a real matchMedia.
let mockIsMobile = false;
vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({
        isMobile: mockIsMobile,
        isTablet: false,
        isDesktop: !mockIsMobile,
        breakpoint: mockIsMobile ? 'mobile' : 'desktop',
    }),
}));

function renderPanel(workspaceId = 'ws1') {
    return render(
        <SplitWorkspacePanel
            workspaceId={workspaceId}
            chatList={<div data-testid="chat-content">chat</div>}
            gitList={<div data-testid="git-content">git</div>}
            detail={<div data-testid="detail-content">detail</div>}
        />,
    );
}

describe('SplitWorkspacePanel', () => {
    let originalWidth: number;

    beforeEach(() => {
        originalWidth = window.innerWidth;
        localStorage.clear();
        mockIsMobile = false;
        setInnerWidth(1280);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        setInnerWidth(originalWidth);
    });

    it('renders all three slots and both dividers on desktop (AC-03)', () => {
        renderPanel();
        // Each slot's content is present exactly once.
        expect(screen.getByTestId('chat-content')).toHaveTextContent('chat');
        expect(screen.getByTestId('git-content')).toHaveTextContent('git');
        expect(screen.getByTestId('detail-content')).toHaveTextContent('detail');
        // Both the chat/git divider and the left-width divider are present.
        expect(screen.getByTestId('split-workspace-divider')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-width-divider')).toBeTruthy();
    });

    it('gives chats the full left column when the Git list is null', () => {
        render(
            <SplitWorkspacePanel
                workspaceId="ws-no-git"
                chatList={<div data-testid="chat-content">chat</div>}
                gitList={null}
                detail={<div data-testid="detail-content">detail</div>}
            />,
        );
        expect(screen.queryByTestId('split-workspace-git')).toBeNull();
        expect(screen.queryByTestId('split-workspace-divider')).toBeNull();
        expect(screen.getByTestId('split-workspace-chat').className).toContain('flex-1');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('');
        expect(screen.getByTestId('split-workspace-width-divider')).toBeTruthy();
        expect(screen.getByTestId('detail-content')).toBeTruthy();
    });

    it('exposes visible accessible resize handles for both split lines', () => {
        renderPanel();
        const divider = screen.getByTestId('split-workspace-divider');
        const widthDivider = screen.getByTestId('split-workspace-width-divider');

        expect(divider.getAttribute('role')).toBe('separator');
        expect(divider.getAttribute('aria-orientation')).toBe('horizontal');
        expect(divider.getAttribute('aria-valuemin')).toBe('120');
        expect(divider.getAttribute('aria-valuemax')).toBe('1200');
        expect(divider.getAttribute('aria-valuenow')).toBe('320');
        expect(divider.className).toContain('h-2');

        expect(widthDivider.getAttribute('role')).toBe('separator');
        expect(widthDivider.getAttribute('aria-orientation')).toBe('vertical');
        expect(widthDivider.getAttribute('aria-valuemin')).toBe('240');
        expect(widthDivider.getAttribute('aria-valuemax')).toBe(
            String(1280 - DOCK_MIN_CHAT_WIDTH - DOCK_MIN_WIDTH - RESIZE_HANDLE_TOTAL),
        );
        expect(widthDivider.getAttribute('aria-valuenow')).toBe('360');
        expect(widthDivider.className).toContain('w-2');
    });

    it('has exactly one shared detail region (AC-04)', () => {
        renderPanel();
        expect(screen.getAllByTestId('split-workspace-detail')).toHaveLength(1);
    });

    it('starts the chat half and left column at their initial sizes', () => {
        renderPanel();
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('320px');
        expect(screen.getByTestId('split-workspace-left').style.width).toBe('360px');
    });

    it('dragging the chat/git divider rebalances the two halves (AC-03)', () => {
        renderPanel();
        const divider = screen.getByTestId('split-workspace-divider');
        // Drag down 100px (clientY 300 -> 400) grows the top (chat) half.
        act(() => {
            fireEvent.mouseDown(divider, { clientY: 300 });
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mousemove', { clientY: 400 }));
        });
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('420px');
    });

    it('dragging the width divider resizes the left column (AC-03)', () => {
        renderPanel();
        const divider = screen.getByTestId('split-workspace-width-divider');
        // Drag right 100px (clientX 360 -> 460) widens the left column.
        act(() => {
            fireEvent.mouseDown(divider, { clientX: 360 });
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mousemove', { clientX: 460 }));
        });
        expect(screen.getByTestId('split-workspace-left').style.width).toBe('460px');
    });

    it('persists divider ratio and left width per-workspace on drag end (AC-06)', () => {
        renderPanel('ws-alpha');

        // Resize the divider, then release.
        act(() => {
            fireEvent.mouseDown(screen.getByTestId('split-workspace-divider'), { clientY: 300 });
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mousemove', { clientY: 420 }));
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mouseup'));
        });

        // Resize the width, then release.
        act(() => {
            fireEvent.mouseDown(screen.getByTestId('split-workspace-width-divider'), { clientX: 360 });
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 }));
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mouseup'));
        });

        // Persisted under workspace-scoped keys — not global ones.
        expect(localStorage.getItem(splitWorkspaceDividerStorageKey('ws-alpha'))).toBe(panelFraction(440, window.innerHeight));
        expect(localStorage.getItem(splitWorkspaceWidthStorageKey('ws-alpha'))).toBe(panelFraction(500, window.innerWidth));
        // Keys are workspace-scoped: a different workspace has nothing stored.
        expect(localStorage.getItem(splitWorkspaceDividerStorageKey('ws-beta'))).toBeNull();
        expect(localStorage.getItem(splitWorkspaceWidthStorageKey('ws-beta'))).toBeNull();
    });

    it('restores persisted sizes on a fresh mount (AC-06 round-trip)', () => {
        localStorage.setItem(splitWorkspaceDividerStorageKey('ws-gamma'), '500');
        localStorage.setItem(splitWorkspaceWidthStorageKey('ws-gamma'), '480');
        renderPanel('ws-gamma');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('500px');
        expect(screen.getByTestId('split-workspace-left').style.width).toBe('480px');
    });

    it('clamps the left width to the viewport budget and restores persistence when widened', () => {
        // Stored as a share of the window: 45%.
        localStorage.setItem(splitWorkspaceWidthStorageKey('ws-budget'), '0.45');
        setInnerWidth(1000);
        renderPanel('ws-budget');

        const expectedNarrowWidth = Math.min(450, 1000 - DOCK_MIN_CHAT_WIDTH - DOCK_MIN_WIDTH - RESIZE_HANDLE_TOTAL);
        expect(screen.getByTestId('split-workspace-left').style.width).toBe(`${expectedNarrowWidth}px`);
        expect(localStorage.getItem(splitWorkspaceWidthStorageKey('ws-budget'))).toBe('0.45');

        act(() => {
            setInnerWidth(1400);
            window.dispatchEvent(new Event('resize'));
            vi.advanceTimersByTime(150);
        });

        // 45% of the wider window, still within the left column's max.
        expect(screen.getByTestId('split-workspace-left').style.width).toBe('630px');
        expect(localStorage.getItem(splitWorkspaceWidthStorageKey('ws-budget'))).toBe('0.45');
    });

    it('migrates a legacy px left width to a share of the window', () => {
        localStorage.setItem(splitWorkspaceWidthStorageKey('ws-legacy'), '480');
        setInnerWidth(1600);
        renderPanel('ws-legacy');
        expect(screen.getByTestId('split-workspace-left').style.width).toBe('480px');
        expect(localStorage.getItem(splitWorkspaceWidthStorageKey('ws-legacy'))).toBe('0.3');
    });

    it('leaves the requested middle-pane budget at 1000px with default widths', () => {
        setInnerWidth(1000);
        renderPanel('ws-invariant');

        const leftWidth = Number.parseInt(screen.getByTestId('split-workspace-left').style.width, 10);
        expect(leftWidth + DOCK_MIN_WIDTH + RESIZE_HANDLE_TOTAL).toBeLessThanOrEqual(
            1000 - DOCK_MIN_CHAT_WIDTH,
        );
    });

    it('clears its live workspace width on unmount', () => {
        localStorage.setItem(splitWorkspaceWidthStorageKey('ws-unmount'), '500');
        const { unmount } = renderPanel('ws-unmount');
        localStorage.setItem(splitWorkspaceWidthStorageKey('ws-unmount'), '470');

        expect(readWorkspaceLeftWidth('ws-unmount')).toBe(500);
        unmount();
        expect(readWorkspaceLeftWidth('ws-unmount')).toBe(470);
    });

    it('does not persist any selection/scroll state (AC-06)', () => {
        renderPanel('ws-delta');
        act(() => {
            fireEvent.mouseDown(screen.getByTestId('split-workspace-divider'), { clientY: 300 });
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mousemove', { clientY: 380 }));
        });
        act(() => {
            document.dispatchEvent(new MouseEvent('mouseup'));
        });
        // Whatever is written for this workspace is a layout key — never any
        // selection or scroll state.
        const allowed = new Set([
            splitWorkspaceDividerStorageKey('ws-delta'),
            splitWorkspaceWidthStorageKey('ws-delta'),
        ]);
        const keys = Object.keys(localStorage).filter((k) => k.includes('ws-delta'));
        expect(keys.length).toBeGreaterThan(0);
        expect(keys.every((k) => allowed.has(k))).toBe(true);
    });

    it('renders no docked footer when no footer prop is provided', () => {
        renderPanel();
        expect(screen.queryByTestId('split-workspace-footer')).toBeNull();
    });

    it('docks a footer at the bottom of the left column when provided', () => {
        render(
            <SplitWorkspacePanel
                workspaceId="ws-footer"
                chatList={<div data-testid="chat-content">chat</div>}
                gitList={<div data-testid="git-content">git</div>}
                detail={<div data-testid="detail-content">detail</div>}
                footer={<div data-testid="my-footer">footer</div>}
            />,
        );
        const footer = screen.getByTestId('split-workspace-footer');
        expect(footer).toBeTruthy();
        // It lives inside the left column (not the shared detail pane), pinned
        // so it never scrolls or grows.
        const leftColumn = screen.getByTestId('split-workspace-left');
        expect(leftColumn.contains(footer)).toBe(true);
        expect(footer.className).toContain('flex-shrink-0');
        expect(screen.getByTestId('my-footer')).toHaveTextContent('footer');
    });

    it('drops both dividers at narrow width', () => {
        mockIsMobile = true;
        renderPanel();
        // All three slots stay mounted (keep-alive)...
        expect(screen.getByTestId('chat-content')).toBeTruthy();
        expect(screen.getByTestId('git-content')).toBeTruthy();
        expect(screen.getByTestId('detail-content')).toBeTruthy();
        // ...but there is nothing to resize on one pane at a time.
        expect(screen.getByTestId('split-workspace-panel').getAttribute('data-narrow')).toBe('true');
        expect(screen.queryByTestId('split-workspace-divider')).toBeNull();
        expect(screen.queryByTestId('split-workspace-width-divider')).toBeNull();
    });
});

describe('SplitWorkspacePanel collapsible sections', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
    });

    it('renders a compact collapsible header for each half, expanded by default', () => {
        renderPanel();
        const chatHeader = screen.getByTestId('split-workspace-chat-header');
        const gitHeader = screen.getByTestId('split-workspace-git-header');
        // Both start expanded.
        expect(chatHeader.getAttribute('aria-expanded')).toBe('true');
        expect(gitHeader.getAttribute('aria-expanded')).toBe('true');
        // Compact: a short fixed-height bar so the header barely costs vertical
        // space (the explicit ask). The height + tinted band live on the row
        // wrapper (the toggle button stretches to fill it).
        expect(chatHeader.parentElement!.className).toContain('h-[22px]');
        expect(gitHeader.parentElement!.className).toContain('h-[22px]');
        // Distinct tinted band so the header is visually identifiable against
        // the white chat/git content below (not left-transparent/white).
        expect(chatHeader.parentElement!.className).toContain('bg-[#e4e9f2]');
        expect(gitHeader.parentElement!.className).toContain('bg-[#e4e9f2]');
        // Bodies are visible (not hidden) while expanded.
        expect(screen.getByTestId('split-workspace-chat-body').classList.contains('hidden')).toBe(false);
        expect(screen.getByTestId('split-workspace-git-body').classList.contains('hidden')).toBe(false);
    });

    it('uses custom section labels when provided', () => {
        render(
            <SplitWorkspacePanel
                workspaceId="ws-labels"
                chatList={<div>chat</div>}
                gitList={<div>git</div>}
                detail={<div>detail</div>}
                chatLabel="Conversations"
                gitLabel="Source Control"
            />,
        );
        expect(screen.getByTestId('split-workspace-chat-header')).toHaveTextContent('Conversations');
        expect(screen.getByTestId('split-workspace-git-header')).toHaveTextContent('Source Control');
    });

    it('collapsing the chat half hides its body, drops the divider, and lets git fill', () => {
        renderPanel();
        act(() => {
            fireEvent.click(screen.getByTestId('split-workspace-chat-header'));
        });
        // Body hidden but still mounted; header still present and marked collapsed.
        expect(screen.getByTestId('split-workspace-chat-body').classList.contains('hidden')).toBe(true);
        expect(screen.getByTestId('split-workspace-chat-header').getAttribute('aria-expanded')).toBe('false');
        // The fixed-height style is dropped so the collapsed half is header-only.
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('');
        // No rebalance divider while a half is collapsed.
        expect(screen.queryByTestId('split-workspace-divider')).toBeNull();
        // Git half grows to fill the freed space.
        expect(screen.getByTestId('split-workspace-git').className).toContain('flex-1');
    });

    it('collapsing the git half hides its body and lets chat fill', () => {
        renderPanel();
        act(() => {
            fireEvent.click(screen.getByTestId('split-workspace-git-header'));
        });
        expect(screen.getByTestId('split-workspace-git-body').classList.contains('hidden')).toBe(true);
        expect(screen.getByTestId('split-workspace-git-header').getAttribute('aria-expanded')).toBe('false');
        // Chat half now fills (no fixed height) and the divider is gone.
        expect(screen.getByTestId('split-workspace-chat').className).toContain('flex-1');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('');
        expect(screen.queryByTestId('split-workspace-divider')).toBeNull();
    });

    it('can collapse both halves at once (headers stay, both bodies hidden)', () => {
        renderPanel();
        act(() => {
            fireEvent.click(screen.getByTestId('split-workspace-chat-header'));
        });
        act(() => {
            fireEvent.click(screen.getByTestId('split-workspace-git-header'));
        });
        expect(screen.getByTestId('split-workspace-chat-body').classList.contains('hidden')).toBe(true);
        expect(screen.getByTestId('split-workspace-git-body').classList.contains('hidden')).toBe(true);
        // Headers remain the click targets to expand again.
        expect(screen.getByTestId('split-workspace-chat-header')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-git-header')).toBeTruthy();
    });

    it('grows a flex spacer only when both halves are collapsed, to keep the footer at the bottom', () => {
        render(
            <SplitWorkspacePanel
                workspaceId="ws-spacer"
                chatList={<div data-testid="chat-content">chat</div>}
                gitList={<div data-testid="git-content">git</div>}
                detail={<div data-testid="detail-content">detail</div>}
                footer={<div data-testid="my-footer">footer</div>}
            />,
        );
        // Both expanded: an open half already fills the column, so no spacer.
        expect(screen.queryByTestId('split-workspace-spacer')).toBeNull();

        // Collapse only chat: git still fills via flex-1 → still no spacer.
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-chat-header')); });
        expect(screen.queryByTestId('split-workspace-spacer')).toBeNull();

        // Collapse git too: now nothing carries flex-1, so the spacer appears
        // to push the docked footer to the bottom-left, and sits above it.
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-git-header')); });
        const spacer = screen.getByTestId('split-workspace-spacer');
        expect(spacer.className).toContain('flex-1');
        const left = screen.getByTestId('split-workspace-left');
        const footer = screen.getByTestId('split-workspace-footer');
        const children = Array.from(left.children);
        expect(children.indexOf(spacer)).toBeLessThan(children.indexOf(footer));

        // Re-expand git: the fill returns, so the spacer is dropped again.
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-git-header')); });
        expect(screen.queryByTestId('split-workspace-spacer')).toBeNull();
    });

    it('toggling a header expands it back and restores the divider and fixed height', () => {
        renderPanel();
        const chatHeader = () => screen.getByTestId('split-workspace-chat-header');
        act(() => { fireEvent.click(chatHeader()); });
        expect(chatHeader().getAttribute('aria-expanded')).toBe('false');
        act(() => { fireEvent.click(chatHeader()); });
        expect(chatHeader().getAttribute('aria-expanded')).toBe('true');
        // Both expanded again → the rebalance divider returns...
        expect(screen.getByTestId('split-workspace-divider')).toBeTruthy();
        // ...and chat regains its persisted fixed height.
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('320px');
    });

    it('persists collapsed state per-workspace on toggle', () => {
        renderPanel('ws-collapse');
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-chat-header')); });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-git-header')); });
        expect(localStorage.getItem(splitWorkspaceChatCollapsedStorageKey('ws-collapse'))).toBe('1');
        expect(localStorage.getItem(splitWorkspaceGitCollapsedStorageKey('ws-collapse'))).toBe('1');
        // Keys are workspace-scoped: another workspace has nothing stored.
        expect(localStorage.getItem(splitWorkspaceChatCollapsedStorageKey('ws-other'))).toBeNull();
    });

    it('does not write a collapsed key until the user toggles', () => {
        renderPanel('ws-clean');
        expect(localStorage.getItem(splitWorkspaceChatCollapsedStorageKey('ws-clean'))).toBeNull();
        expect(localStorage.getItem(splitWorkspaceGitCollapsedStorageKey('ws-clean'))).toBeNull();
    });

    it('re-expanding writes the collapsed flag back to 0', () => {
        renderPanel('ws-roundtrip');
        const chatHeader = () => screen.getByTestId('split-workspace-chat-header');
        act(() => { fireEvent.click(chatHeader()); });
        expect(localStorage.getItem(splitWorkspaceChatCollapsedStorageKey('ws-roundtrip'))).toBe('1');
        act(() => { fireEvent.click(chatHeader()); });
        expect(localStorage.getItem(splitWorkspaceChatCollapsedStorageKey('ws-roundtrip'))).toBe('0');
    });

    it('restores persisted collapsed state on a fresh mount', () => {
        localStorage.setItem(splitWorkspaceChatCollapsedStorageKey('ws-restore'), '1');
        renderPanel('ws-restore');
        expect(screen.getByTestId('split-workspace-chat-header').getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByTestId('split-workspace-chat-body').classList.contains('hidden')).toBe(true);
        // Git was not persisted collapsed → it stays expanded.
        expect(screen.getByTestId('split-workspace-git-header').getAttribute('aria-expanded')).toBe('true');
        // A collapsed chat on load means no rebalance divider.
        expect(screen.queryByTestId('split-workspace-divider')).toBeNull();
    });
});

describe('SplitWorkspacePanel git header extra slot', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
    });

    function renderWithExtra(workspaceId = 'ws-extra') {
        return render(
            <SplitWorkspacePanel
                workspaceId={workspaceId}
                chatList={<div>chat</div>}
                gitList={<div>git</div>}
                detail={<div>detail</div>}
                gitHeaderExtra={<button data-testid="hoisted-toolbar">toolbar</button>}
            />,
        );
    }

    it('renders the extra content inside the git header row', () => {
        renderWithExtra();
        const slot = screen.getByTestId('split-workspace-git-header-extra');
        expect(slot.querySelector('[data-testid="hoisted-toolbar"]')).toBeTruthy();
        // Same 22px header row as the toggle button.
        expect(slot.parentElement).toBe(screen.getByTestId('split-workspace-git-header').parentElement);
    });

    it('does not render an extra slot when the prop is absent, and the toggle spans the row', () => {
        renderPanel();
        expect(screen.queryByTestId('split-workspace-git-header-extra')).toBeNull();
        expect(screen.getByTestId('split-workspace-git-header').className).toContain('w-full');
    });

    it('shrinks the toggle to natural width when extra is present', () => {
        renderWithExtra();
        const toggle = screen.getByTestId('split-workspace-git-header');
        expect(toggle.className).toContain('flex-shrink-0');
        expect(toggle.className).not.toContain('w-full');
    });

    it('clicking the extra content does NOT toggle the git section', () => {
        renderWithExtra();
        act(() => { fireEvent.click(screen.getByTestId('hoisted-toolbar')); });
        expect(screen.getByTestId('split-workspace-git-header').getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByTestId('split-workspace-git-body').classList.contains('hidden')).toBe(false);
    });

    it('keeps the extra content visible while the git section is collapsed', () => {
        renderWithExtra();
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-git-header')); });
        expect(screen.getByTestId('split-workspace-git-body').classList.contains('hidden')).toBe(true);
        expect(screen.getByTestId('hoisted-toolbar')).toBeTruthy();
        // Collapsed git half switches to overflow-visible so dropdowns opened
        // from the hoisted toolbar are not clipped to the 22px header.
        expect(screen.getByTestId('split-workspace-git').className).toContain('overflow-visible');
        expect(screen.getByTestId('split-workspace-git').className).not.toContain('overflow-hidden');
    });

    it('expanded git half keeps overflow containment', () => {
        renderWithExtra();
        expect(screen.getByTestId('split-workspace-git').className).toContain('overflow-hidden');
    });

    it('chat header never renders an extra slot', () => {
        renderWithExtra();
        expect(screen.queryByTestId('split-workspace-chat-header-extra')).toBeNull();
        expect(screen.getByTestId('split-workspace-chat-header').className).toContain('w-full');
    });

    // AC-04: mounting the extra slot on mobile is what makes RepoGitTab's
    // `headerToolbarContainer` non-null, so it hoists ONE compact toolbar
    // instead of rendering the full inline branch/Pull/sync block in the list.
    it('mobile mounts the extra slot as the single git toolbar row (AC-04)', () => {
        mockIsMobile = true;
        renderWithExtra();
        // No 22px desktop section header...
        expect(screen.queryByTestId('split-workspace-git-header')).toBeNull();
        // ...but the hoisted toolbar target IS mounted, once, inside the git pane.
        const extra = screen.getByTestId('split-workspace-git-header-extra');
        expect(screen.getAllByTestId('hoisted-toolbar')).toHaveLength(1);
        expect(screen.getByTestId('split-workspace-git').contains(extra)).toBe(true);
        expect(extra.className).toContain('min-h-[44px]');
    });

    it('keeps the git toolbar mounted while the chat segment is active', () => {
        mockIsMobile = true;
        renderWithExtra();
        fireEvent.click(screen.getByTestId('split-workspace-mobile-pane-chat'));
        expect(screen.getByTestId('split-workspace-git-header-extra')).toBeTruthy();
    });
});

// AC-01/02/03/05 — the mobile Workspace panel shows one pane at a time.
describe('SplitWorkspacePanel mobile pane switcher', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = true;
    });

    const chatPane = () => screen.getByTestId('split-workspace-chat');
    const gitPane = () => screen.getByTestId('split-workspace-git');
    const detailPane = () => screen.getByTestId('split-workspace-detail');
    const isHidden = (el: HTMLElement) => el.className.split(/\s+/).includes('hidden');

    it('renders a Chats | Git segmented control and shows only the chat pane by default (AC-01)', () => {
        renderPanel();
        expect(screen.getByTestId('split-workspace-mobile-switcher')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-mobile-pane-chat')).toHaveTextContent('Chats');
        expect(screen.getByTestId('split-workspace-mobile-pane-git')).toHaveTextContent('Git');
        expect(isHidden(chatPane())).toBe(false);
        expect(isHidden(gitPane())).toBe(true);
        expect(isHidden(detailPane())).toBe(true);
    });

    it('switches panes without unmounting the hidden one (keep-alive, AC-01)', () => {
        renderPanel();
        fireEvent.click(screen.getByTestId('split-workspace-mobile-pane-git'));
        expect(isHidden(gitPane())).toBe(false);
        expect(isHidden(chatPane())).toBe(true);
        // Hidden means display:none, not gone — the chat content is still mounted.
        expect(screen.getByTestId('chat-content')).toBeTruthy();
        expect(screen.getByTestId('git-content')).toBeTruthy();
    });

    it('marks the active segment with aria-selected', () => {
        renderPanel();
        expect(screen.getByTestId('split-workspace-mobile-pane-chat').getAttribute('aria-selected')).toBe('true');
        fireEvent.click(screen.getByTestId('split-workspace-mobile-pane-git'));
        expect(screen.getByTestId('split-workspace-mobile-pane-git').getAttribute('aria-selected')).toBe('true');
        expect(screen.getByTestId('split-workspace-mobile-pane-chat').getAttribute('aria-selected')).toBe('false');
    });

    it('persists the active segment per workspace and restores it (AC-03)', () => {
        const { unmount } = renderPanel('wsA');
        fireEvent.click(screen.getByTestId('split-workspace-mobile-pane-git'));
        expect(localStorage.getItem(splitWorkspaceMobilePaneStorageKey('wsA'))).toBe('git');
        unmount();

        renderPanel('wsA');
        expect(screen.getByTestId('split-workspace-panel').getAttribute('data-mobile-pane')).toBe('git');
    });

    it('keeps each workspace on its own segment (AC-03)', () => {
        localStorage.setItem(splitWorkspaceMobilePaneStorageKey('wsA'), 'git');
        renderPanel('wsB');
        expect(screen.getByTestId('split-workspace-panel').getAttribute('data-mobile-pane')).toBe('chat');
    });

    it('falls back to Chats for an unrecognized stored value (AC-03)', () => {
        localStorage.setItem(splitWorkspaceMobilePaneStorageKey('wsA'), 'not-a-pane');
        renderPanel('wsA');
        expect(screen.getByTestId('split-workspace-panel').getAttribute('data-mobile-pane')).toBe('chat');
        expect(isHidden(chatPane())).toBe(false);
    });

    it('does not write a segment on a plain mount (AC-03)', () => {
        renderPanel('wsA');
        expect(localStorage.getItem(splitWorkspaceMobilePaneStorageKey('wsA'))).toBeNull();
    });

    it('does not itself scroll and gives every pane the flex-1 min-h-0 height chain (AC-05)', () => {
        renderPanel();
        const panel = screen.getByTestId('split-workspace-panel');
        expect(panel.className).toContain('h-full');
        expect(panel.className).not.toContain('overflow-y-auto');
        for (const pane of [chatPane(), gitPane(), detailPane()]) {
            expect(pane.className).toContain('flex-1');
            expect(pane.className).toContain('min-h-0');
        }
    });

    it('is a strict no-op on desktop — no switcher, no back bar', () => {
        mockIsMobile = false;
        renderPanel();
        expect(screen.queryByTestId('split-workspace-mobile-switcher')).toBeNull();
        expect(screen.queryByTestId('split-workspace-mobile-back')).toBeNull();
    });
});

// The App shell's global status dock sizes itself to the left sidebar via this
// CSS variable, so the panel must publish its live left-column width — and clear
// it when the sidebar is gone (mobile / unmount) so the dock can fall back.
describe('SplitWorkspacePanel — publishes left-column width for the global status dock', () => {
    const VAR = '--workspace-left-col-width';
    const readVar = () => document.documentElement.style.getPropertyValue(VAR);

    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
        document.documentElement.style.removeProperty(VAR);
    });

    it('sets the CSS variable to the default left-column width on desktop', () => {
        renderPanel();
        expect(readVar()).toBe('360px');
    });

    it('does not publish a width on the mobile single-column fallback', () => {
        mockIsMobile = true;
        renderPanel();
        expect(readVar()).toBe('');
    });

    it('clears the CSS variable on unmount so the dock falls back', () => {
        const { unmount } = renderPanel();
        expect(readVar()).toBe('360px');
        unmount();
        expect(readVar()).toBe('');
    });
});

describe('SplitWorkspacePanel — proportional chat/git default', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
    });

    afterEach(() => {
        // Restore clientHeight mock if set.
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get: function () { return 0; },
        });
    });

    function mockLeftColHeight(px: number) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get: function () {
                // Only affect the left column; all other elements stay at 0.
                return (this as HTMLElement).dataset['testid'] === 'split-workspace-left'
                    ? px
                    : 0;
            },
        });
    }

    it('sets chat height to ~2/3 of the column height when no persisted value exists', () => {
        mockLeftColHeight(900);
        renderPanel('ws-proportional');
        // Chat = round(900 * 2/3) = 600; git gets ~1/3.
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('600px');
    });

    it('git share is ~1/3 of the column height by default', () => {
        mockLeftColHeight(900);
        renderPanel('ws-git-third');
        const chatHeight = parseInt(
            screen.getByTestId('split-workspace-chat').style.height, 10
        );
        // Chat = 600, column = 900 → git = 300 ≈ 1/3 of 900.
        expect(chatHeight).toBe(600);
    });

    it('clamps the computed default to CHAT_SPLIT_MIN_HEIGHT (120)', () => {
        mockLeftColHeight(90); // 2/3 of 90 = 60, below min of 120.
        renderPanel('ws-clamp-min');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('120px');
    });

    it('clamps the computed default to CHAT_SPLIT_MAX_HEIGHT (1200)', () => {
        mockLeftColHeight(2100); // 2/3 of 2100 = 1400, above max of 1200.
        renderPanel('ws-clamp-max');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('1200px');
    });

    it('falls back to 320px when the column height is zero (jsdom / unlaid-out)', () => {
        // Default clientHeight in jsdom is 0 — no mock needed.
        renderPanel('ws-jsdom-fallback');
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('320px');
    });

    it('honours a previously persisted divider value and never overwrites it', () => {
        localStorage.setItem(splitWorkspaceDividerStorageKey('ws-persisted'), '500');
        mockLeftColHeight(900); // Would compute 600 without the persisted value.
        renderPanel('ws-persisted');
        // Persisted value wins.
        expect(screen.getByTestId('split-workspace-chat').style.height).toBe('500px');
    });

    it('does not write to localStorage when applying the proportional default', async () => {
        mockLeftColHeight(900);
        renderPanel('ws-no-write');
        const key = splitWorkspaceDividerStorageKey('ws-no-write');
        // Allow effects to settle.
        await act(async () => {});
        expect(localStorage.getItem(key)).toBeNull();
    });
});

// Whole-left-column collapse (CHAT + GIT together) → a thin rail with an expand
// button + "+ new chat", hover-to-peek, `«`/`»` chevrons, and per-workspace
// persistence under `split-workspace:<ws>:left-collapsed` (AC-01..AC-05).
describe('SplitWorkspacePanel whole-column collapse', () => {
    const LEFT_VAR = '--workspace-left-col-width';
    const readLeftVar = () => document.documentElement.style.getPropertyValue(LEFT_VAR);

    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
        document.documentElement.style.removeProperty(LEFT_VAR);
    });

    function renderCollapsible(
        workspaceId = 'ws1',
        onNewChat?: () => void,
        counts: { runningCount?: number; queuedCount?: number } = {},
    ) {
        return render(
            <SplitWorkspacePanel
                workspaceId={workspaceId}
                chatList={<div data-testid="chat-content">chat</div>}
                gitList={<div data-testid="git-content">git</div>}
                detail={<div data-testid="detail-content">detail</div>}
                onNewChat={onNewChat}
                {...counts}
            />,
        );
    }

    it('starts expanded: a collapse chevron + width divider, no rail', () => {
        renderCollapsible();
        expect(screen.getByTestId('split-workspace-left-collapse')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-width-divider')).toBeTruthy();
        expect(screen.queryByTestId('split-workspace-left-rail')).toBeNull();
        // The column body is in-flow (not hidden) while expanded.
        expect(screen.getByTestId('split-workspace-left').classList.contains('hidden')).toBe(false);
    });

    it('clicking the « chevron collapses the whole column to a rail', () => {
        renderCollapsible();
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        // Rail appears; the column body stays mounted but hidden (keep-alive).
        expect(screen.getByTestId('split-workspace-left-rail')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-left').classList.contains('hidden')).toBe(true);
        // The width divider + collapse chevron are gone (rail owns expand now).
        expect(screen.queryByTestId('split-workspace-width-divider')).toBeNull();
        expect(screen.queryByTestId('split-workspace-left-collapse')).toBeNull();
        // Chat/git content is still mounted inside the hidden body.
        expect(screen.getByTestId('chat-content')).toBeTruthy();
        expect(screen.getByTestId('git-content')).toBeTruthy();
    });

    it('the rail shows a » expand button and a "+ new chat" button', () => {
        renderCollapsible('ws1', () => {});
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        expect(screen.getByTestId('split-workspace-left-expand')).toHaveTextContent('»');
        expect(screen.getByTestId('split-workspace-left-new-chat')).toBeTruthy();
    });

    it('omits the "+ new chat" rail button when no onNewChat is provided', () => {
        renderCollapsible();
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        expect(screen.queryByTestId('split-workspace-left-new-chat')).toBeNull();
        // The expand affordance is still there.
        expect(screen.getByTestId('split-workspace-left-expand')).toBeTruthy();
    });

    it('shows separate running and queued job controls with accessible counts', () => {
        renderCollapsible('ws-jobs', undefined, { runningCount: 2, queuedCount: 4 });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });

        expect(screen.getByTestId('split-workspace-left-running')).toHaveAttribute('aria-label', '2 running jobs');
        expect(screen.getByTestId('split-workspace-left-queued')).toHaveAttribute('aria-label', '4 queued jobs');
        expect(screen.getByTestId('split-workspace-left-running')).toHaveTextContent('2');
        expect(screen.getByTestId('split-workspace-left-queued')).toHaveTextContent('4');
    });

    it('hides zero-count job controls and uses singular labels', () => {
        renderCollapsible('ws-one-job', undefined, { runningCount: 0, queuedCount: 1 });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });

        expect(screen.queryByTestId('split-workspace-left-running')).toBeNull();
        expect(screen.getByTestId('split-workspace-left-queued')).toHaveAttribute('aria-label', '1 queued job');
    });

    it('caps the visible badge and expands the workspace when a job control is clicked', () => {
        renderCollapsible('ws-many-jobs', undefined, { runningCount: 123 });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });

        const running = screen.getByTestId('split-workspace-left-running');
        expect(running).toHaveTextContent('99+');
        expect(running).toHaveAttribute('aria-label', '123 running jobs');

        act(() => { fireEvent.click(running); });
        expect(screen.queryByTestId('split-workspace-left-rail')).toBeNull();
    });

    it('clicking » expands the column back', () => {
        renderCollapsible();
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-expand')); });
        expect(screen.queryByTestId('split-workspace-left-rail')).toBeNull();
        expect(screen.getByTestId('split-workspace-width-divider')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-left').classList.contains('hidden')).toBe(false);
    });

    it('the rail "+ new chat" button calls onNewChat', () => {
        const onNewChat = vi.fn();
        renderCollapsible('ws1', onNewChat);
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-new-chat')); });
        expect(onNewChat).toHaveBeenCalledTimes(1);
    });

    it('persists collapsed state per-workspace under :left-collapsed', () => {
        renderCollapsible('ws-collapse');
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-collapse'))).toBe('1');
        // Independent per workspace.
        expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-other'))).toBeNull();
        // Re-expanding writes 0 back.
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-expand')); });
        expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-collapse'))).toBe('0');
    });

    it('does not write the :left-collapsed key until the user toggles', () => {
        renderCollapsible('ws-clean');
        expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-clean'))).toBeNull();
    });

    it('restores a persisted collapsed state on a fresh mount', () => {
        localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-restore'), '1');
        renderCollapsible('ws-restore');
        expect(screen.getByTestId('split-workspace-left-rail')).toBeTruthy();
        expect(screen.getByTestId('split-workspace-left').classList.contains('hidden')).toBe(true);
    });

    it('only adds the new :left-collapsed key (no other new localStorage keys)', () => {
        renderCollapsible('ws-keys');
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        const keys = Object.keys(localStorage).filter((k) => k.includes('ws-keys'));
        expect(keys).toEqual([splitWorkspaceLeftCollapsedStorageKey('ws-keys')]);
    });

    it('publishes the rail width to the status-dock CSS var while collapsed', () => {
        renderCollapsible('ws-var');
        // Expanded → the full column width.
        expect(readLeftVar()).toBe('360px');
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-collapse')); });
        // Collapsed → the thin rail width, so the bottom status bar stays flush.
        expect(readLeftVar()).toBe('36px');
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-left-expand')); });
        expect(readLeftVar()).toBe('360px');
    });

    it('the per-section chat/git collapse still works in the expanded column', () => {
        renderCollapsible();
        // The section headers + their toggles are untouched by the whole-column feature.
        act(() => { fireEvent.click(screen.getByTestId('split-workspace-chat-header')); });
        expect(screen.getByTestId('split-workspace-chat-body').classList.contains('hidden')).toBe(true);
        expect(screen.getByTestId('split-workspace-chat-header').getAttribute('aria-expanded')).toBe('false');
    });
});

describe('SplitWorkspacePanel collapsed rail — hover-to-peek', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
        // Fine-pointer device so the peek is enabled (read once at mount).
        (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
            matches: true,
            media: query,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
        });
    });

    it.each(['ws-peek-drag', 'remote:server:ws-peek-drag', 'group-peek-drag'])(
        'keeps %s open across the resize shield and persists only the split on release', workspaceId => {
            vi.useFakeTimers();
            try {
                localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey(workspaceId), '1');
                renderPanel(workspaceId);
                const panel = screen.getByTestId('split-workspace-left');
                vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
                    left: 36, right: 396, top: 0, bottom: 900,
                } as DOMRect);
                fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail'));
                act(() => { vi.advanceTimersByTime(1000); });
                fireEvent.mouseEnter(panel);
                fireEvent.mouseDown(screen.getByTestId('split-workspace-divider'), { clientY: 320 });
                const shield = document.querySelector('[data-resize-overlay]')!;
                expect(shield).toBeTruthy();
                // The browser fires leave when the global resize shield covers
                // the panel. Slow drags must survive the normal close delay.
                fireEvent.mouseLeave(panel, { relatedTarget: shield });
                act(() => { vi.advanceTimersByTime(1000); });
                expect(panel).not.toHaveClass('hidden');
                fireEvent.mouseMove(shield, { clientY: 430 });
                expect(screen.getByTestId('split-workspace-chat')).toHaveStyle({ height: '430px' });
                fireEvent.mouseUp(shield, { clientX: 200, clientY: 430 });
                expect(document.querySelector('[data-resize-overlay]')).toBeNull();
                act(() => { vi.advanceTimersByTime(300); });
                expect(panel).not.toHaveClass('hidden');
                expect(localStorage.getItem(splitWorkspaceDividerStorageKey(workspaceId))).toBe(panelFraction(430, window.innerHeight));
                expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey(workspaceId))).toBe('1');
                expect(localStorage.getItem(splitWorkspaceDividerStorageKey('unrelated'))).toBeNull();
                // Once released, ordinary hover dismissal still works.
                fireEvent.mouseLeave(panel);
                act(() => { vi.advanceTimersByTime(250); });
                expect(panel).toHaveClass('hidden');
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it.each(['chat', 'git'])('retains a %s scrollbar press and leaves pane scrolling uncancelled', pane => {
        vi.useFakeTimers();
        try {
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-scroll'), '1');
            renderPanel('ws-scroll');
            const panel = screen.getByTestId('split-workspace-left');
            vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
                left: 36, right: 396, top: 0, bottom: 900,
            } as DOMRect);
            const body = screen.getByTestId(`split-workspace-${pane}-body`);
            const other = screen.getByTestId(`split-workspace-${pane === 'chat' ? 'git' : 'chat'}-body`);
            fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail'));
            act(() => { vi.advanceTimersByTime(1000); });
            fireEvent.mouseEnter(body);
            const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 80 });
            fireEvent(body, wheel);
            expect(wheel.defaultPrevented).toBe(false);
            const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
            fireEvent(body, press);
            expect(press.defaultPrevented).toBe(false);
            // Native scrollbar drags can leave the panel without moving focus.
            fireEvent.mouseLeave(panel);
            act(() => { vi.advanceTimersByTime(1000); });
            expect(panel).not.toHaveClass('hidden');
            expect(document.querySelector('[data-resize-overlay]')).toBeNull();
            body.scrollTop = 80;
            fireEvent.scroll(body);
            expect(body.scrollTop).toBe(80);
            expect(other.scrollTop).toBe(0);
            fireEvent.mouseUp(document.body);
            act(() => { vi.advanceTimersByTime(249); });
            expect(panel).not.toHaveClass('hidden');
            act(() => { vi.advanceTimersByTime(1); });
            expect(panel).toHaveClass('hidden');
            expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-scroll'))).toBe('1');
            // A native scrollbar can also release over its original panel
            // without a new enter event. Keep that peek open until it leaves.
            fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail'));
            act(() => { vi.advanceTimersByTime(1000); });
            fireEvent.mouseDown(body);
            fireEvent.mouseLeave(panel);
            fireEvent.mouseUp(body, { clientX: 390, clientY: 400 });
            act(() => { vi.advanceTimersByTime(300); });
            expect(panel).not.toHaveClass('hidden');
            expect(body.scrollTop).toBe(80);
            fireEvent.mouseLeave(panel);
            act(() => { vi.advanceTimersByTime(250); });
            expect(panel).toHaveClass('hidden');
        } finally {
            vi.useRealTimers();
        }
    });

    it('hovering the collapsed rail floats the full panel back, and leaving hides it', () => {
        vi.useFakeTimers();
        try {
            // Start collapsed.
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-peek'), '1');
            render(
                <SplitWorkspacePanel
                    workspaceId="ws-peek"
                    chatList={<div data-testid="chat-content">chat</div>}
                    gitList={<div data-testid="git-content">git</div>}
                    detail={<div data-testid="detail-content">detail</div>}
                />,
            );
            const body = screen.getByTestId('split-workspace-left');
            // Hidden while collapsed and not peeking.
            expect(body.classList.contains('hidden')).toBe(true);

            // Hover the rail → after the open delay the body floats out as an overlay.
            act(() => { fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail')); });
            act(() => { vi.advanceTimersByTime(400); });
            expect(body.classList.contains('hidden')).toBe(true);
            act(() => { vi.advanceTimersByTime(599); });
            expect(body.classList.contains('hidden')).toBe(true);
            act(() => { vi.advanceTimersByTime(1); });
            expect(body.classList.contains('hidden')).toBe(false);
            expect(body.className).toContain('absolute');
            expect(body.className).toContain('z-30');
            // The persisted collapsed state is untouched by the peek.
            expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-peek'))).toBe('1');

            // Leaving the floated panel re-hides it after the grace delay.
            act(() => { fireEvent.mouseLeave(body); });
            act(() => { vi.advanceTimersByTime(300); });
            expect(body.classList.contains('hidden')).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps the rail above the peek overlay so the pin button stays clickable', () => {
        // Regression: the floated peek overlay (`z-30`) used to cover the collapsed
        // rail, hiding the `»` pin button. The rail carries `relative z-40` so it
        // stays above the overlay and the button is always hittable.
        vi.useFakeTimers();
        try {
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-peek'), '1');
            render(
                <SplitWorkspacePanel
                    workspaceId="ws-peek"
                    chatList={<div data-testid="chat-content">chat</div>}
                    gitList={<div data-testid="git-content">git</div>}
                    detail={<div data-testid="detail-content">detail</div>}
                />,
            );
            const rail = screen.getByTestId('split-workspace-left-rail');
            const expandBtn = screen.getByTestId('split-workspace-left-expand');
            expect(rail.className).toContain('relative');
            expect(rail.className).toContain('z-40');

            // Float the peek out, then confirm the pin button is still present and
            // re-labelled, and clicking it pins the column open.
            act(() => { fireEvent.mouseEnter(rail); });
            act(() => { vi.advanceTimersByTime(1000); });
            expect(screen.getByTestId('split-workspace-left').classList.contains('hidden')).toBe(false);
            expect(expandBtn.getAttribute('aria-label')).toBe('Keep sidebar open');

            act(() => { fireEvent.click(expandBtn); });
            expect(screen.queryByTestId('split-workspace-left-rail')).toBeNull();
            expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-peek'))).toBe('0');
        } finally {
            vi.useRealTimers();
        }
    });

    function renderWithFooter(workspaceId: string, onAdmin: () => void) {
        return render(
            <SplitWorkspacePanel
                workspaceId={workspaceId}
                chatList={<div data-testid="chat-content">chat</div>}
                gitList={<div data-testid="git-content">git</div>}
                detail={<div data-testid="detail-content">detail</div>}
                footer={<button type="button" aria-label="Admin" data-testid="footer-admin" onClick={onAdmin}>⚙</button>}
            />,
        );
    }

    it('floats the peek beside the rail so its left-edge footer controls stay clickable', () => {
        // Regression: the peek was anchored at `left-0`, so the `z-40` rail covered
        // the panel's left 36px — exactly where the footer Admin gear sits. The click
        // landed on the rail, which the peek's outside-mousedown handler treats as
        // outside, closing the peek and dropping the Admin click.
        vi.useFakeTimers();
        try {
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-admin'), '1');
            const onAdmin = vi.fn();
            renderWithFooter('ws-admin', onAdmin);
            const body = screen.getByTestId('split-workspace-left');

            act(() => { fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail')); });
            act(() => { vi.advanceTimersByTime(1000); });
            expect(body.className).toContain('left-9');
            expect(body.className).not.toContain('left-0');

            // Real pointer sequence on the footer gear inside the temporary peek.
            const gear = screen.getByTestId('footer-admin');
            act(() => { fireEvent.mouseDown(gear); });
            act(() => { fireEvent.mouseUp(gear); fireEvent.click(gear); });
            expect(onAdmin).toHaveBeenCalledTimes(1);
            expect(body.classList.contains('hidden')).toBe(false);
            // The temporary peek leaves the persisted collapse untouched.
            expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-admin'))).toBe('1');

            // A press on the rail still counts as outside and dismisses the peek.
            act(() => { fireEvent.mouseDown(screen.getByTestId('split-workspace-left-rail')); });
            expect(body.classList.contains('hidden')).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('footer controls work in the permanently expanded column', () => {
        const onAdmin = vi.fn();
        renderWithFooter('ws-admin-expanded', onAdmin);
        const body = screen.getByTestId('split-workspace-left');
        expect(body.className).not.toContain('absolute');
        const gear = screen.getByTestId('footer-admin');
        act(() => { fireEvent.mouseDown(gear); fireEvent.click(gear); });
        expect(onAdmin).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('split-workspace-left-rail')).toBeNull();
    });

    it('owns nested portals even when they stop bubbling, but not detail portals or subsequent outside presses', () => {
        vi.useFakeTimers();
        try {
            const selected = vi.fn();
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-portals'), '1');
            render(<SplitWorkspacePanel workspaceId="ws-portals"
                chatList={createPortal(<div>
                    {createPortal(<button data-testid="nested-option"
                        onMouseDown={event => event.stopPropagation()}
                        onClick={selected}>Select</button>, document.body)}
                    {createPortal(<div data-pane="detail"><button data-testid="list-owned-detail">Conversation</button></div>, document.body)}
                </div>, document.body)}
                gitList={null}
                detail={createPortal(<button data-testid="unowned-option">Other owner</button>, document.body)}
            />);
            const body = screen.getByTestId('split-workspace-left');
            const open = () => {
                fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail'));
                act(() => { vi.advanceTimersByTime(1000); });
            };
            open();
            const option = screen.getByTestId('nested-option');
            fireEvent.mouseDown(option);
            fireEvent.mouseUp(option);
            fireEvent.click(option);
            expect(selected).toHaveBeenCalledTimes(1);
            expect(body.classList.contains('hidden')).toBe(false);
            fireEvent.mouseDown(screen.getByTestId('unowned-option'));
            expect(body.classList.contains('hidden')).toBe(true);
            open();
            fireEvent.mouseOver(screen.getByTestId('list-owned-detail'));
            act(() => { vi.advanceTimersByTime(300); });
            expect(body.classList.contains('hidden')).toBe(true);
            open();
            fireEvent.mouseDown(screen.getByTestId('list-owned-detail'));
            expect(body.classList.contains('hidden')).toBe(true);
            open();
            fireEvent.mouseDown(document.body);
            expect(body.classList.contains('hidden')).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('SplitWorkspacePanel collapsed rail — shortcut slot', () => {
    beforeEach(() => {
        localStorage.clear();
        mockIsMobile = false;
        (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
            matches: true,
            media: query,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
        });
    });

    /** Mirrors RepoDetail: a host div in the rail, filled by a portal from another subtree. */
    function PortaledShortcutHarness({ onShortcut }: { onShortcut: () => void }) {
        const [host, setHost] = React.useState<HTMLDivElement | null>(null);
        return (
            <>
                <SplitWorkspacePanel
                    workspaceId="ws-slot"
                    chatList={<div data-testid="chat-content">chat</div>}
                    gitList={<div data-testid="git-content">git</div>}
                    detail={<div data-testid="detail-content">detail</div>}
                    onNewChat={() => {}}
                    runningCount={1}
                    queuedCount={1}
                    railShortcuts={<div ref={setHost} className="contents" />}
                />
                {host && createPortal(
                    <button type="button" data-testid="portaled-shortcut" onClick={onShortcut}>S</button>,
                    host,
                )}
            </>
        );
    }

    it('places shortcuts below "+ new chat" and keeps the existing rail controls', () => {
        localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-slot'), '1');
        render(<PortaledShortcutHarness onShortcut={() => {}} />);
        const rail = screen.getByTestId('split-workspace-left-rail');
        const ids = Array.from(rail.querySelectorAll('[data-testid]')).map(el => el.getAttribute('data-testid'));
        expect(ids).toEqual([
            'split-workspace-left-expand',
            'split-workspace-left-new-chat',
            'split-workspace-left-shortcuts',
            'portaled-shortcut',
            'split-workspace-left-running',
            'split-workspace-left-queued',
        ]);
    });

    it('omits the slot when no shortcuts are provided', () => {
        localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-slot'), '1');
        render(
            <SplitWorkspacePanel
                workspaceId="ws-slot"
                chatList={<div />}
                gitList={null}
                detail={<div />}
            />,
        );
        expect(screen.queryByTestId('split-workspace-left-shortcuts')).toBeNull();
    });

    it('a portaled shortcut click closes the hover-peek and leaves the column collapsed', () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem(splitWorkspaceLeftCollapsedStorageKey('ws-slot'), '1');
            const onShortcut = vi.fn();
            render(<PortaledShortcutHarness onShortcut={onShortcut} />);
            const body = screen.getByTestId('split-workspace-left');
            act(() => { fireEvent.mouseEnter(screen.getByTestId('split-workspace-left-rail')); });
            act(() => { vi.advanceTimersByTime(1000); });
            expect(body.classList.contains('hidden')).toBe(false);

            act(() => { fireEvent.click(screen.getByTestId('portaled-shortcut')); });

            expect(onShortcut).toHaveBeenCalledTimes(1);
            expect(body.classList.contains('hidden')).toBe(true);
            expect(screen.getByTestId('split-workspace-left-rail')).toBeTruthy();
            expect(localStorage.getItem(splitWorkspaceLeftCollapsedStorageKey('ws-slot'))).toBe('1');
        } finally {
            vi.useRealTimers();
        }
    });
});
