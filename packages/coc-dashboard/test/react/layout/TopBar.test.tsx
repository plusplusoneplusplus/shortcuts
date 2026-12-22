/**
 * Tests for the TopBar desktop title.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { mockViewport } from '../../helpers/viewport-mock';
import { TopBar } from '../../../src/react/layout/TopBar';

// ── Mock AppContext ────────────────────────────────────────────────────

const mockDispatch = vi.fn();

vi.mock('../../../src/react/contexts/AppContext', () => ({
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

vi.mock('../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
    ReposProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../../../src/react/layout/ThemeProvider', () => ({
    useTheme: () => ({
        theme: 'auto',
        toggleTheme: vi.fn(),
    }),
}));

vi.mock('../../../src/react/shared/NotificationBell', () => ({
    NotificationBell: () => null,
}));

vi.mock('../../../src/react/shared/AgentProviderQuotaIndicator', () => ({
    agentProviderQuotaIndicator: () => null,
}));

vi.mock('../../../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: any) => children,
    useQueue: () => ({ state: { repoQueueMap: {}, queued: [], running: [], history: [] }, dispatch: vi.fn() }),
}));

let mockIsMobile = false;
vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({
        breakpoint: mockIsMobile ? 'mobile' : 'desktop',
        isMobile: mockIsMobile,
        isTablet: false,
        isDesktop: !mockIsMobile,
    }),
}));

vi.mock('../../../src/react/hooks/useApi', () => ({
    fetchApi: vi.fn().mockResolvedValue({ gitGroupOrder: [] }),
}));

let mockMyWorkEnabled = false;
vi.mock('../../../src/react/hooks/feature-flags/useMyWorkEnabled', () => ({
    useMyWorkEnabled: () => mockMyWorkEnabled,
}));


describe('TopBar responsive behavior', () => {
    let viewportCleanup: (() => void) | undefined;

    beforeEach(() => {
        mockDispatch.mockClear();
        mockIsMobile = false;
        mockMyWorkEnabled = false;
    });

    afterEach(() => {
        viewportCleanup?.();
        viewportCleanup = undefined;
        delete (window as any).__DASHBOARD_CONFIG__;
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
});
