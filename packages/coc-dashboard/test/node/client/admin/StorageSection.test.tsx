/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('@plusplusoneplusplus/forge', () => ({}));

vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));

/** `getServer(request)` answers ServerService.GetServer (proto JSON). */
const mocks = vi.hoisted(() => ({ getServer: vi.fn() }));

vi.mock('../../../../src/react/utils/config', () => ({
    getApiBase: () => '',
    isRalphEnabled: () => false,
}));

vi.mock('../../../../src/react/api/cocClient', async () => {
    const { rpcFetch } = await import('../../../helpers/rpc-fetch');
    const fetch = rpcFetch({ 'ServerService/GetServer': req => mocks.getServer(req) });
    return {
        getSpaCocClient: () => ({ options: { baseUrl: '', apiBasePath: '/api', fetch } }),
        getSpaCocClientErrorMessage: (err: unknown, fallback: string) => err instanceof Error ? err.message : fallback,
    };
});

import StorageSection from '../../../../src/react/admin/StorageSection';

// ── Lifecycle ──────────────────────────────────────────────────────────────

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    cleanup();
});

describe('StorageSection', () => {
    it('shows spinner while loading', () => {
        mocks.getServer.mockImplementation(() => new Promise(() => {}));
        const { container } = render(<StorageSection />);
        expect(container.querySelector('[aria-label="Loading"]')).toBeTruthy();
    });

    it('displays the SQLite database with stats', async () => {
        mocks.getServer.mockResolvedValue({ server: { dataStats: { backend: 'sqlite', stats: { processes: '100', workspaces: '5' }, dbPath: '/data/processes.db' } } });
        render(<StorageSection />);

        await waitFor(() => {
            expect(screen.getByText(/^Current: SQLite/)).toBeTruthy();
        });
        expect(screen.getByText('Storage Backend')).toBeTruthy();
        expect(screen.getByText(/100 processes/)).toBeTruthy();
        expect(screen.getByText(/5 workspaces/)).toBeTruthy();
        expect(screen.getByText(/\/data\/processes\.db/)).toBeTruthy();
        expect(screen.queryByText(/Migrate/)).toBeNull();
        expect(screen.queryByText(/Import History/)).toBeNull();
        expect(mocks.getServer).toHaveBeenCalledWith({ readMask: 'dataStats' });
    });

    it('shows fallback when status fetch fails', async () => {
        mocks.getServer.mockRejectedValue(new Error('Server down'));
        render(<StorageSection />);

        await waitFor(() => {
            expect(screen.getByText(/Unable to load storage status/)).toBeTruthy();
        });
    });

    it('exports a default component (for lazy loading)', async () => {
        const mod = await import('../../../../src/react/admin/StorageSection');
        expect(typeof mod.default).toBe('function');
    });
});
