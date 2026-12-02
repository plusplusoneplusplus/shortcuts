/**
 * Tests for TopBar — responsive behavior (mobile title, tab bar visibility).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { mockViewport } from '../../helpers/viewport-mock';
import { TopBar } from '../../../../src/server/spa/client/react/layout/TopBar';

// ── Mock AppContext ────────────────────────────────────────────────────

const mockDispatch = vi.fn();

vi.mock('../../../../src/server/spa/client/react/contexts/AppContext', () => ({
    useApp: () => ({
        state: {
            activeTab: 'repos',
            reposSidebarCollapsed: false,
            wsStatus: 'open',
        },
        dispatch: mockDispatch,
    }),
    AppProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../../../../src/server/spa/client/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
    ReposProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../../../../src/server/spa/client/react/layout/ThemeProvider', () => ({
    useTheme: () => ({
        theme: 'auto',
        toggleTheme: vi.fn(),
    }),
}));

vi.mock('../../../../src/server/spa/client/react/shared/NotificationBell', () => ({
    NotificationBell: () => null,
}));

vi.mock('../../../../src/server/spa/client/react/shared/AgentProviderQuotaIndicator', () => ({
    agentProviderQuotaIndicator: () => null,
}));

vi.mock('../../../../src/server/spa/client/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: any) => children,
    useQueue: () => ({ state: { repoQueueMap: {}, queued: [], running: [], history: [] }, dispatch: vi.fn() }),
}));

let mockIsMobile = false;
vi.mock('../../../../src/server/spa/client/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({
        breakpoint: mockIsMobile ? 'mobile' : 'desktop',
        isMobile: mockIsMobile,
        isTablet: false,
        isDesktop: !mockIsMobile,
    }),
}));

vi.mock('../../../../src/server/spa/client/react/hooks/useApi', () => ({
    fetchApi: vi.fn().mockResolvedValue({ gitGroupOrder: [] }),
}));

let mockMyWorkEnabled = false;
vi.mock('../../../../src/server/spa/client/react/hooks/feature-flags/useMyWorkEnabled', () => ({
    useMyWorkEnabled: () => mockMyWorkEnabled,
}));

let mockMyLifeEnabled = false;
vi.mock('../../../../src/server/spa/client/react/hooks/feature-flags/useMyLifeEnabled', () => ({
    useMyLifeEnabled: () => mockMyLifeEnabled,
}));

describe('TopBar responsive behavior', () => {
    let viewportCleanup: (() => void) | undefined;

    beforeEach(() => {
        mockDispatch.mockClear();
        mockIsMobile = false;
        mockMyWorkEnabled = false;
        mockMyLifeEnabled = false;
    });

    afterEach(() => {
        viewportCleanup?.();
        viewportCleanup = undefined;
        delete (window as any).__DASHBOARD_CONFIG__;
    });

    it('renders no text tab bar (repos is the implicit default)', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const tabBar = document.getElementById('tab-bar');
        expect(tabBar).toBeNull();
    });

    it('mobile title "CoC" is visible with md:hidden class', () => {
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        const mobileTitle = document.querySelector('[data-tab-mobile="repos"]') as HTMLAnchorElement;
        expect(mobileTitle).toBeTruthy();
        expect(mobileTitle.tagName).toBe('A');
        expect(mobileTitle.href).toContain('#');
        expect(mobileTitle.className).toContain('md:hidden');
    });

    it('mobile title truncates instead of forcing narrow topbar overflow', () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            hostname: 'very-long-hostname-for-mobile.example',
        };
        mockMyLifeEnabled = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);

        const mobileTitle = document.querySelector('[data-tab-mobile="repos"]') as HTMLAnchorElement;
        expect(mobileTitle.textContent).toBe('CoC');
        expect(mobileTitle.title).toBe('Copilot of Copilot @ very-long-hostname-for-mobile.example');
        expect(mobileTitle.className).toContain('truncate');
        expect(mobileTitle.className).toContain('min-w-0');
        expect(mobileTitle.className).toContain('shrink');
        expect(mobileTitle.className).toContain('px-1');
        expect(mobileTitle.className).not.toContain('flex-shrink-0');
        expect(document.getElementById('my-life-toggle')).toBeTruthy();
    });

    it('desktop CoC link shows short label with tooltip', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const desktopTitle = document.querySelector('[data-tab="repos"]') as HTMLAnchorElement;
        expect(desktopTitle).toBeTruthy();
        expect(desktopTitle.textContent).toBe('CoC');
        expect(desktopTitle.tagName).toBe('A');
        expect(desktopTitle.href).toContain('#');
        expect(desktopTitle.className).toContain('hidden');
        expect(desktopTitle.className).toContain('md:inline');
        expect(desktopTitle.title).toBe('Copilot of Copilot');
    });

    it('desktop CoC link keeps the host name out of the label and in the tooltip', () => {
        (window as any).__DASHBOARD_CONFIG__ = {
            apiBasePath: '/api',
            wsPath: '/ws',
            hostname: 'Yihengs-MacBook-Pro',
        };
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const desktopTitle = document.querySelector('[data-tab="repos"]') as HTMLAnchorElement;
        expect(desktopTitle.textContent).toBe('CoC');
        expect(desktopTitle.title).toBe('Copilot of Copilot @ Yihengs-MacBook-Pro');
    });

    it('admin link is always present', () => {
        mockIsMobile = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        expect(document.getElementById('admin-toggle')).toBeTruthy();
    });

    it('WS status indicator is always present', () => {
        mockIsMobile = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        expect(screen.getByTestId('ws-status-indicator')).toBeTruthy();
    });

    it('theme toggle is always present', () => {
        mockIsMobile = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        expect(document.getElementById('theme-toggle')).toBeTruthy();
    });

    it('does not render the legacy Tools dropdown trigger or items', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        expect(document.getElementById('tools-toggle')).toBeNull();
        expect(document.getElementById('tools-popover')).toBeNull();
        // Tools were migrated to the Admin page sidebar; the topbar no longer
        // surfaces Skills/Logs/Stats/Models/Servers buttons directly.
        expect(document.getElementById('skills-toggle')).toBeNull();
        expect(document.getElementById('logs-toggle')).toBeNull();
        expect(document.getElementById('stats-toggle')).toBeNull();
        expect(document.getElementById('models-toggle')).toBeNull();
        expect(document.getElementById('servers-toggle')).toBeNull();
        expect(document.getElementById('memory-toggle')).toBeNull();
    });

    it('admin button does NOT have hidden class (always visible)', () => {
        mockIsMobile = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        const btn = document.getElementById('admin-toggle')!;
        expect(btn.className).not.toContain('hidden');
        expect(btn.className).toContain('inline-flex');
    });

    it('active tab uses bottom-border style instead of solid background fill', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        // repos is the active tab in these tests
        const desktopLink = document.querySelector('[data-tab="repos"]') as HTMLAnchorElement;
        expect(desktopLink.className).toContain('active');
        expect(desktopLink.className).toContain('border-b-2');
        expect(desktopLink.className).toContain('border-[#0078d4]');
        expect(desktopLink.className).not.toContain('bg-[#0078d4]');
        expect(desktopLink.className).not.toContain('text-white');
    });

});

describe('TopBar — My Work icon button', () => {
    let viewportCleanup: (() => void) | undefined;

    beforeEach(() => {
        mockDispatch.mockClear();
    });

    afterEach(() => {
        viewportCleanup?.();
        viewportCleanup = undefined;
    });

    it('does not render my-work-toggle when myWorkEnabled is false', () => {
        mockMyWorkEnabled = false;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        expect(document.getElementById('my-work-toggle')).toBeNull();
    });

    it('renders my-work-toggle when myWorkEnabled is true', () => {
        mockMyWorkEnabled = true;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const btn = document.getElementById('my-work-toggle');
        expect(btn).toBeTruthy();
        expect(btn!.getAttribute('aria-label')).toBe('My Work');
        expect(btn!.getAttribute('title')).toBe('My Work');
    });

    it('my-work-toggle is visible on mobile when enabled', () => {
        mockMyWorkEnabled = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        const btn = document.getElementById('my-work-toggle');
        expect(btn).toBeTruthy();
        expect(btn!.className).not.toContain('hidden');
    });

    it('my-work-toggle has touch-target class', () => {
        mockMyWorkEnabled = true;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const btn = document.getElementById('my-work-toggle')!;
        expect(btn.className).toContain('touch-target');
    });

    it('my-work-toggle is not active when My Work workspace is not selected', () => {
        mockMyWorkEnabled = true;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const btn = document.getElementById('my-work-toggle')!;
        expect(btn.className).not.toContain('bg-[#0078d4]');
        expect(btn.className).not.toContain('text-white');
    });

    it('contains 💼 emoji', () => {
        mockMyWorkEnabled = true;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const btn = document.getElementById('my-work-toggle')!;
        expect(btn.textContent).toContain('💼');
    });
});

// ── Compact header row (see "Compact Header Rows" spec) ─────────────────
// Row 1 shrinks on desktop (md:h-12 → md:h-10) while mobile stays h-10, and
// the icon buttons drop their md: up-size (md:h-8 → h-7) so the whole bar is a
// uniform 28px-control row inside a 40px chrome.
describe('TopBar compact header row', () => {
    let viewportCleanup: (() => void) | undefined;

    afterEach(() => {
        viewportCleanup?.();
        viewportCleanup = undefined;
    });

    it('header is 40px on desktop (md:h-10) and no longer md:h-12', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const header = document.querySelector('header')!;
        expect(header.className).toContain('md:h-10');
        expect(header.className).not.toContain('md:h-12');
    });

    it('keeps mobile header height at h-10 (mobile layout unchanged)', () => {
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        const header = document.querySelector('header')!;
        expect(header.className).toContain('h-10');
    });

    it('icon buttons are a uniform h-7 w-7 without the md: up-size', () => {
        mockMyWorkEnabled = true;
        mockMyLifeEnabled = true;
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        for (const id of ['hamburger-btn', 'my-work-toggle', 'my-life-toggle']) {
            const btn = document.getElementById(id)!;
            expect(btn.className, `${id} should be h-7 w-7`).toContain('h-7 w-7');
            expect(btn.className, `${id} should drop md:h-8`).not.toContain('md:h-8');
            expect(btn.className, `${id} should drop md:w-8`).not.toContain('md:w-8');
        }
    });

    it('interactive icon buttons keep their touch-target class after shrinking', () => {
        mockIsMobile = true;
        viewportCleanup = mockViewport(375);
        render(<TopBar />);
        for (const id of ['hamburger-btn', 'admin-toggle', 'theme-toggle']) {
            expect(document.getElementById(id)!.className).toContain('touch-target');
        }
    });

    it('desktop brand link shrinks to h-7 (no h-8)', () => {
        viewportCleanup = mockViewport(1024);
        render(<TopBar />);
        const brand = document.querySelector('[data-tab="repos"]')!;
        expect(brand.className).toContain('h-7');
        expect(brand.className).not.toContain('h-8');
    });
});
