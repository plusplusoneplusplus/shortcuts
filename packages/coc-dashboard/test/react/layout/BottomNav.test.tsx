/**
 * Tests for BottomNav — mobile bottom navigation bar.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { mockViewport } from '../../helpers/viewport-mock';
import { BottomNav } from '../../../src/react/layout/BottomNav';

// ── Mock ResizeObserver (not available in jsdom) ──────────────────────

vi.stubGlobal('ResizeObserver', vi.fn().mockImplementation(function () { return ({
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
}); }));

// ── Mock config ───────────────────────────────────────────────────────

vi.mock('../../../src/react/utils/config', () => ({
    isRalphEnabled: () => false,
}));

// ── Mock AppContext ────────────────────────────────────────────────────

const mockDispatch = vi.fn();
let mockActiveTab = 'skills';
let mockSelectedRepoId: string | null = null;
let mockActiveRepoSubTab = 'info';

vi.mock('../../../src/react/contexts/AppContext', function () { return ({
    useApp: function () { return ({
        state: {
            activeTab: mockActiveTab,
            selectedRepoId: mockSelectedRepoId,
            activeRepoSubTab: mockActiveRepoSubTab,
        },
        dispatch: mockDispatch,
    }); },
    AppProvider: ({ children }: { children: React.ReactNode }) => children,
}); });

describe('BottomNav', () => {
    let viewportCleanup: (() => void) | undefined;

    beforeEach(() => {
        mockDispatch.mockClear();
        // Off the repos tab: there `MobileScopeBar` takes this row instead.
        mockActiveTab = 'skills';
        mockSelectedRepoId = null;
        mockActiveRepoSubTab = 'info';
    });

    afterEach(() => {
        viewportCleanup?.();
        viewportCleanup = undefined;
    });

    it('renders on mobile viewport', () => {
        viewportCleanup = mockViewport(375);
        render(<BottomNav />);
        expect(screen.getByTestId('bottom-nav')).toBeTruthy();
        const buttons = screen.getAllByRole('button');
        expect(buttons).toHaveLength(4); // skills, stats, servers, logs
    });

    it('hides on the repos tab, where MobileScopeBar owns the row', () => {
        viewportCleanup = mockViewport(375);
        mockActiveTab = 'repos';
        const { container } = render(<BottomNav />);
        expect(container.innerHTML).toBe('');
    });

    it('hidden on desktop viewport', () => {
        viewportCleanup = mockViewport(1024);
        const { container } = render(<BottomNav />);
        expect(container.innerHTML).toBe('');
    });

    it('hidden on tablet viewport', () => {
        viewportCleanup = mockViewport(768);
        const { container } = render(<BottomNav />);
        expect(container.innerHTML).toBe('');
    });

    it('dispatches SET_ACTIVE_TAB on click', () => {
        viewportCleanup = mockViewport(375);
        render(<BottomNav />);
        fireEvent.click(screen.getByText('Skills').closest('button')!);
        expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_ACTIVE_TAB', tab: 'skills' });
    });

    it('updates location hash on click', () => {
        viewportCleanup = mockViewport(375);
        render(<BottomNav />);
        fireEvent.click(screen.getByText('Logs').closest('button')!);
        expect(location.hash).toBe('#logs');
    });

    it('sets aria-current="page" on active tab only', () => {
        viewportCleanup = mockViewport(375);
        mockActiveTab = 'skills';
        render(<BottomNav />);
        const skillsBtn = screen.getByText('Skills').closest('button')!;
        expect(skillsBtn.getAttribute('aria-current')).toBe('page');
        const logsBtn = screen.getByText('Logs').closest('button')!;
        expect(logsBtn.getAttribute('aria-current')).toBeNull();
        // repos has no bottom nav button
        expect(screen.queryByText('Repos')).toBeNull();
        // processes removed from bottom nav
        expect(screen.queryByText('Processes')).toBeNull();
    });

    it('each button has data-tab attribute', () => {
        viewportCleanup = mockViewport(375);
        render(<BottomNav />);
        // repos is no longer in BottomNav — it is the implicit default view
        expect(screen.getByTestId('bottom-nav').querySelector('[data-tab="repos"]')).toBeNull();
        // processes removed from BottomNav
        expect(screen.getByTestId('bottom-nav').querySelector('[data-tab="processes"]')).toBeNull();
        expect(screen.getByTestId('bottom-nav').querySelector('[data-tab="skills"]')).toBeTruthy();
        expect(screen.getByTestId('bottom-nav').querySelector('[data-tab="logs"]')).toBeTruthy();
    });

    // ── Models and Servers tabs (responsive additions) ───────────────

    it('shows Servers tab when servers are enabled', () => {
        viewportCleanup = mockViewport(375);
        render(<BottomNav />);
        expect(screen.getByText('Servers')).toBeTruthy();
        expect(screen.getByTestId('bottom-nav').querySelector('[data-tab="servers"]')).toBeTruthy();
    });

    // ── Contextual repo nav ────────────────────────────────────────────

    describe('when a repo is selected', () => {
        beforeEach(() => {
            mockSelectedRepoId = 'my-repo';
            mockActiveRepoSubTab = 'info';
        });

        it('returns null (MobileTabBar in RepoDetail handles repo navigation)', () => {
            viewportCleanup = mockViewport(375);
            const { container } = render(<BottomNav />);
            expect(container.innerHTML).toBe('');
        });

        it('is hidden on desktop even when repo is selected', () => {
            viewportCleanup = mockViewport(1024);
            const { container } = render(<BottomNav />);
            expect(container.innerHTML).toBe('');
        });
    });
});
