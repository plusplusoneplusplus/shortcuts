import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxOverviewRow } from '@plusplusoneplusplus/coc-client';
import { SandboxListCard, sandboxChatsLine, sandboxRowState, sandboxUsedBy } from '../../../src/react/admin/SandboxListCard';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), server: {} as { fetch: typeof fetch; apiBase: string; isRemote: boolean } }));
vi.mock('../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

function row(over: Partial<SandboxOverviewRow> = {}): SandboxOverviewRow {
    return {
        id: 'sb1', title: 'Global search', status: 'ready', branch: 'coc/global-search-1', repos: ['shortcuts'],
        usedBy: { local: true, server: 'me', projectId: 'group-coc', projectName: 'CoC' },
        chats: [{ processId: 'queue_1', title: 'Global search', status: 'running' }],
        sizeBytes: 1.5 * 1024 ** 3, createdAt: '2026-12-12T00:00:00Z', activityAt: new Date().toISOString(),
        ...over,
    };
}

const ROWS = [
    row(),
    row({ id: 'sb2', title: 'Fix login', usedBy: { local: false, server: 'id-laptop', serverLabel: 'laptop', projectId: 'group-shop' }, chats: [{ processId: 'q2', title: 'Fix login', status: 'completed', pendingAskUserCount: 1 }], availableRepos: ['docs'] }),
    row({ id: 'sb3', title: 'Dark mode', status: 'parked', chats: [] }),
    row({ id: 'sb4', title: 'Parser', status: 'failed', error: 'clone failed', chats: [], usedBy: { local: false, server: 'devbox' } }),
];

describe('SandboxListCard helpers', () => {
    it('describes state, owner and chats', () => {
        expect(ROWS.map(sandboxRowState)).toEqual(['running', 'ready', 'parked', 'failed']);
        expect(sandboxUsedBy(ROWS[0])).toBe('Project CoC · this computer');
        expect(sandboxUsedBy(ROWS[1])).toBe('Project group-shop · from laptop');
        expect(sandboxUsedBy(ROWS[3])).toBe('Server devbox (no project)');
        expect(sandboxChatsLine(ROWS[0])).toBe('1 chat: Global search (running)');
        expect(sandboxChatsLine(ROWS[1])).toBe('1 chat: Fix login (waiting on you)');
        expect(sandboxChatsLine(ROWS[2])).toMatch(/Work kept on its branch/);
    });
});

describe('SandboxListCard', () => {
    beforeEach(() => {
        mocks.fetch.mockReset();
        mocks.server = { fetch: mocks.fetch as unknown as typeof fetch, apiBase: 'https://m.test/api', isRemote: false };
    });

    it('lists every sandbox with who uses it, filters by state and opens a chat', async () => {
        mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ sandboxes: ROWS })));
        render(<SandboxListCard />);
        await waitFor(() => expect(screen.getAllByTestId('sandbox-row')).toHaveLength(4));
        expect(mocks.fetch).toHaveBeenCalledWith('https://m.test/api/sandboxes/overview', expect.objectContaining({ cache: 'no-store' }));
        expect(screen.getAllByTestId('sandbox-used-by').map(el => el.textContent)).toContain('Project group-shop · from laptop');
        expect(screen.getByText('can add docs')).toBeInTheDocument();
        expect(screen.getAllByTestId('sandbox-open-chat')[0]).toHaveAttribute('href', '#process/queue_1');

        fireEvent.click(screen.getByTestId('sandbox-filter-parked'));
        expect(screen.getAllByTestId('sandbox-row').map(el => el.getAttribute('data-state'))).toEqual(['parked']);
        expect(screen.getByTestId('sandbox-restore')).toBeInTheDocument();
    });

    it('discards after a confirm click and reloads', async () => {
        mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => init?.method === 'DELETE'
            ? new Response('{}')
            : new Response(JSON.stringify({ sandboxes: [ROWS[1]] })));
        render(<SandboxListCard />);
        fireEvent.click(await screen.findByTestId('sandbox-discard'));
        fireEvent.click(screen.getByTestId('sandbox-discard-confirm'));
        await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith('https://m.test/api/sandboxes/sb2?force=true', { method: 'DELETE' }));
        await waitFor(() => expect(mocks.fetch.mock.calls.filter(([u]) => String(u).endsWith('/overview'))).toHaveLength(2));
    });

    it('says when the machine is too old to list sandboxes', async () => {
        mocks.fetch.mockResolvedValue(new Response('', { status: 404 }));
        render(<SandboxListCard />);
        expect(await screen.findByRole('alert')).toHaveTextContent('older CoC');
    });
});
