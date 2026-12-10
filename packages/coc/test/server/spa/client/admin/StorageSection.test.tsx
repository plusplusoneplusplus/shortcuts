/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock('@plusplusoneplusplus/forge', () => ({}));

vi.mock('../../../../../src/server/spa/client/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({ isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' }),
}));

const mocks = vi.hoisted(() => ({
    admin: {
        getStorageStatus: vi.fn(),
    },
}));

vi.mock('../../../../../src/server/spa/client/react/utils/config', () => ({
    isContainerMode: () => false,
    getApiBase: () => '',
    isRalphEnabled: () => false,
}));

vi.mock('../../../../../src/server/spa/client/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ admin: mocks.admin }),
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) => err instanceof Error ? err.message : fallback,
}));

import StorageSection from '../../../../../src/server/spa/client/react/admin/StorageSection';

// ── Lifecycle ──────────────────────────────────────────────────────────────

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    cleanup();
});

describe('StorageSection', () => {
    it('shows spinner while loading', () => {
        mocks.admin.getStorageStatus.mockImplementation(() => new Promise(() => {}));
        const { container } = render(<StorageSection />);
        expect(container.querySelector('[aria-label="Loading"]')).toBeTruthy();
    });

    it('displays the SQLite database with stats', async () => {
        mocks.admin.getStorageStatus.mockResolvedValue({ backend: 'sqlite', stats: { processes: 100, workspaces: 5 }, dbPath: '/data/processes.db' });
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
    });

    it('shows fallback when status fetch fails', async () => {
        mocks.admin.getStorageStatus.mockRejectedValue(new Error('Server down'));
        render(<StorageSection />);

        await waitFor(() => {
            expect(screen.getByText(/Unable to load storage status/)).toBeTruthy();
        });
    });

    it('exports a default component (for lazy loading)', async () => {
        const mod = await import('../../../../../src/server/spa/client/react/admin/StorageSection');
        expect(typeof mod.default).toBe('function');
    });
});
