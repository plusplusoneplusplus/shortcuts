import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { AppProvider } from '../../src/react/contexts/AppContext';
import { NotificationProvider } from '../../src/react/contexts/NotificationContext';
import { ThemeProvider } from '../../src/react/layout/ThemeProvider';
import { TopBar } from '../../src/react/layout/TopBar';

vi.mock('../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
    ReposProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../../src/react/hooks/useApi', () => ({
    fetchApi: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: any) => children,
    useQueue: () => ({ state: { repoQueueMap: {}, queued: [], running: [], history: [] }, dispatch: vi.fn() }),
}));

vi.mock('../../src/react/shared/AgentProviderQuotaIndicator', () => ({
    agentProviderQuotaIndicator: () => null,
}));

vi.mock('../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ breakpoint: 'mobile', isMobile: true, isTablet: false, isDesktop: false }),
}));

let mockMyWorkEnabled = false;
vi.mock('../../src/react/hooks/feature-flags/useMyWorkEnabled', () => ({
    useMyWorkEnabled: () => mockMyWorkEnabled,
}));

beforeEach(() => {
    location.hash = '';
    mockMyWorkEnabled = false;
    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    });
});

afterEach(() => {
    location.hash = '';
});

function renderTopBar() {
    return render(
        <AppProvider>
            <NotificationProvider>
                <ThemeProvider>
                    <TopBar />
                </ThemeProvider>
            </NotificationProvider>
        </AppProvider>
    );
}


// ─── TopBar rendering ───────────────────────────────────────────

describe('TopBar', () => {

    it('renders the dashboard title as a link to the root page', () => {
        renderTopBar();
        const titles = screen.getAllByText('CoC');
        const anchorTitles = titles.filter(el => el.tagName === 'A');
        expect(anchorTitles.length).toBeGreaterThan(0);
        const title = anchorTitles[0];
        expect((title as HTMLAnchorElement).href).toContain('/');
        expect((title as HTMLAnchorElement).target).not.toBe('_blank');
    });

    it('hamburger toggles popover open/closed on Repos tab (popover local state)', () => {
        renderTopBar();
        const btn = document.getElementById('hamburger-btn')!;
        // Initially on repos tab, popover is closed
        expect(btn.getAttribute('aria-pressed')).toBe('false');

        act(() => {
            fireEvent.click(btn);
        });
        expect(btn.getAttribute('aria-pressed')).toBe('true');

        act(() => {
            fireEvent.click(btn);
        });
        expect(btn.getAttribute('aria-pressed')).toBe('false');
    });
});



// ─── TopBar connection status indicator ─────────────────────────

describe('TopBar — connection status indicator', () => {
    it('shows "Disconnected" label by default (initial wsStatus is closed)', () => {
        renderTopBar();
        const indicator = screen.getByTestId('ws-status-indicator');
        // The tooltip headlines with the status label, then appends the backend
        // endpoint detail (host/API/WS), so match the leading label line.
        expect((indicator.getAttribute('title') ?? '').split('\n')[0]).toBe('Disconnected');
        expect(indicator.getAttribute('aria-label')).toBe('Connection: Disconnected');
        expect(indicator.getAttribute('data-ws-status')).toBe('closed');
    });

    it('shows red dot class for closed status', () => {
        renderTopBar();
        const indicator = screen.getByTestId('ws-status-indicator');
        const dot = indicator.querySelector('span[aria-hidden="true"]');
        expect(dot?.className).toContain('bg-danger-bright');
        expect(dot?.className).not.toContain('animate-pulse');
    });
});



// ─── TopBar My Work icon button ──────────────────────────────────

describe('TopBar — My Work icon button', () => {
    it('does not render my-work-toggle when myWorkEnabled is false', () => {
        mockMyWorkEnabled = false;
        renderTopBar();
        expect(document.getElementById('my-work-toggle')).toBeNull();
    });

    it('renders my-work-toggle when myWorkEnabled is true', () => {
        mockMyWorkEnabled = true;
        renderTopBar();
        const btn = document.getElementById('my-work-toggle');
        expect(btn).toBeTruthy();
        expect(btn!.getAttribute('aria-label')).toBe('My Work');
        expect(btn!.getAttribute('title')).toBe('My Work');
    });

    it('clicking my-work-toggle navigates to My Work', () => {
        mockMyWorkEnabled = true;
        renderTopBar();
        act(() => {
            fireEvent.click(document.getElementById('my-work-toggle')!);
        });
        expect(location.hash).toBe('#repos/my_work/today');
    });

    it('my-work-toggle becomes active after clicking it', () => {
        mockMyWorkEnabled = true;
        renderTopBar();
        act(() => {
            fireEvent.click(document.getElementById('my-work-toggle')!);
        });
        const btn = document.getElementById('my-work-toggle')!;
        expect(btn.className).toContain('bg-accent');
        expect(btn.className).toContain('text-white');
    });
});


// ─── TopBar brand label behavior ─────────────────────────────────

describe('TopBar — brand label navigates to repos (not My Work)', () => {
    it('clicking brand label sets hash to #repos', () => {
        mockMyWorkEnabled = true;
        renderTopBar();
        const brandLink = document.querySelector('[data-tab="repos"]') as HTMLAnchorElement;
        act(() => {
            fireEvent.click(brandLink);
        });
        expect(location.hash).toBe('#repos');
    });
});
