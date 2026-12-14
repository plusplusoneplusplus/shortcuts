import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create, toJson } from '@bufbuild/protobuf';
import { capacityMessage, GetSandboxCapacityResponseSchema } from '@plusplusoneplusplus/coc-api';
import { SandboxDiskCard, formatGb } from '../../../src/react/admin/SandboxDiskCard';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), server: {} as { fetch: typeof fetch; apiBase: string } }));
vi.mock('../../../src/react/admin/adminTarget', () => ({
    useAdminServer: () => mocks.server,
}));

const GB = 1024 ** 3;
const CAPACITY_URL = 'https://configured.example.test/rpc/coc.v1.SandboxService/GetSandboxCapacity';
/** A GetSandboxCapacity answer for a status (disk fields overridable). */
const caps = (disk: { freeBytes?: number } = {}, extra: object = {}) => new Response(JSON.stringify(toJson(GetSandboxCapacityResponseSchema,
    create(GetSandboxCapacityResponseSchema, capacityMessage({
        version: 1, state: 'ok', enabled: true,
        capacity: { max: 10, active: 2, preparing: 0, parked: 0 },
        perRepo: { default: 5, usage: [] },
        disk: { location: '/data/sandboxes', freeBytes: 42 * GB, minFreeBytes: 5 * GB, cacheBytes: 0, ...disk },
        cachedRepos: [], auth: [], ...extra,
    })))), { headers: { 'content-type': 'application/json' } });

describe('SandboxDiskCard', () => {
    beforeEach(() => {
        mocks.fetch.mockReset();
        mocks.server = { fetch: mocks.fetch as unknown as typeof fetch, apiBase: 'https://configured.example.test/api' };
    });
    const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

    it('formats bytes as GB', () => {
        expect(formatGb(1.5 * GB)).toBe('1.5 GB');
        expect(formatGb(0)).toBe('0.0 GB');
    });

    it('shows free space, location and limits from the configured machine', async () => {
        mocks.fetch.mockResolvedValue(caps());
        render(<SandboxDiskCard />);
        await flush();
        expect(String(mocks.fetch.mock.calls[0][0])).toBe(CAPACITY_URL);
        expect(screen.getByTestId('sandbox-disk-free').textContent).toBe('42.0 GB free');
        expect(screen.getByTestId('sandbox-disk-location').textContent).toContain('/data/sandboxes');
        expect(screen.getByText(/Keeps 5.0 GB free/).textContent).toContain('2 of 10, at most 5 per repo');
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('shows the clone cache and sign-ins when the machine reports status', async () => {
        mocks.fetch.mockResolvedValue(caps({ cacheBytes: 2 * GB } as object, {
            capacity: { max: 10, active: 2, preparing: 0, parked: 3 },
            cachedRepos: [{ repo: 'github.com/acme/app' }, { repo: 'dev.azure.com/org/p/_git/r' }],
            auth: [{ host: 'dev.azure.com', ok: false, how: 'az' }, { host: 'github.com', ok: true, how: 'gh' }],
        }));
        render(<SandboxDiskCard />);
        await flush();
        await flush();
        expect(screen.getByTestId('sandbox-cache').textContent).toBe('Clone cache: 2.0 GB for 2 repos. Parked sandboxes: 3.');
        expect(screen.getByTestId('sandbox-auth').textContent).toBe('Sign-ins: dev.azure.com not signed in (az), github.com ok (gh)');
    });

    it('warns when free space is below the amount to keep free', async () => {
        mocks.fetch.mockResolvedValue(caps({ freeBytes: 1 * GB }));
        render(<SandboxDiskCard />);
        await flush();
        expect(screen.getByRole('alert').textContent).toContain('new sandboxes will be refused');
    });

    it('says when free space is unknown', async () => {
        mocks.fetch.mockResolvedValue(caps({ freeBytes: undefined }));
        render(<SandboxDiskCard />);
        await flush();
        expect(screen.getByTestId('sandbox-disk-free').textContent).toBe('Free space unknown');
    });

    it('shows an error and refetches on Refresh', async () => {
        mocks.fetch.mockResolvedValueOnce(new Response('nope', { status: 500 })).mockResolvedValueOnce(caps());
        render(<SandboxDiskCard />);
        await flush();
        expect(screen.getByRole('alert').textContent).toContain('Unable to read sandbox status');
        fireEvent.click(screen.getByText('Refresh'));
        await flush();
        expect(mocks.fetch.mock.calls.filter(([url]) => String(url) === CAPACITY_URL)).toHaveLength(2);
        expect(screen.getByTestId('sandbox-disk-free').textContent).toBe('42.0 GB free');
    });
});
