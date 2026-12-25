import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxDiskWarningBanner } from '../../../src/react/layout/SandboxDiskWarningBanner';

const mocks = vi.hoisted(() => ({
    capacity: vi.fn(),
    topology: {
        revision: 1,
        servers: [{ serverIdentity: 'remote-id', serverLabel: 'ubuntu-arm', serverKind: 'remote', online: true, baseUrl: 'https://remote.test' }],
    },
}));

vi.mock('../../../src/react/shared/dashboard-discovery/topology', () => ({
    getDashboardTopology: () => mocks.topology,
    subscribeDashboardTopology: () => () => {},
}));
vi.mock('../../../src/react/api/rpc', () => ({
    createRpcClient: () => ({ getSandboxCapacity: mocks.capacity }),
}));

const gib = 1024n ** 3n;
const status = {
    diskWarningsEnabled: true,
    diskWarningHostName: 'ubuntu-arm',
    diskWarningLowFree: true,
    freeBytesKnown: true,
    freeBytes: 18n * gib,
    diskWarningMaxSandboxBytes: 30n * gib,
    largestSandboxes: [
        { id: 'one', title: 'Build thread', chatId: 'thread-1', measuredSizeBytes: 40n * gib },
        { id: 'two', title: 'Fix thread', chatId: 'thread-2', measuredSizeBytes: 10n * gib },
    ],
};

describe('SandboxDiskWarningBanner', () => {
    beforeEach(() => mocks.capacity.mockReset());
    afterEach(() => { delete (window as any).matchMedia; });
    const setNarrow = () => {
        window.matchMedia = ((query: string) => ({
            matches: query.includes('max-width: 767px'), media: query,
            addEventListener: () => {}, removeEventListener: () => {},
        })) as any;
    };

    it('combines both remote problems in one low-space notice with thread links', async () => {
        mocks.capacity.mockResolvedValue(status);
        render(<SandboxDiskWarningBanner />);
        const low = await screen.findByTestId('sandbox-disk-warning-free');
        expect(screen.getAllByRole('alert')).toHaveLength(1);
        expect(screen.queryByTestId('sandbox-disk-warning-size')).not.toBeInTheDocument();
        expect(low).toHaveTextContent('ubuntu-arm');
        expect(low).toHaveTextContent('18');
        expect(low).toHaveTextContent('40');
        expect(within(low).getByRole('link', { name: 'Build thread' })).toHaveAttribute('href', '#process/thread-1?server=remote-id');
        expect(within(low).getByRole('link', { name: 'Fix thread' })).toHaveAttribute('href', '#process/thread-2?server=remote-id');
    });

    it('shows a large-sandbox notice when free space is healthy', async () => {
        mocks.capacity.mockResolvedValue({ ...status, diskWarningLowFree: false });
        render(<SandboxDiskWarningBanner />);
        const large = await screen.findByTestId('sandbox-disk-warning-size');
        expect(large).toHaveTextContent('ubuntu-arm');
        expect(screen.getAllByRole('alert')).toHaveLength(1);
        expect(screen.queryByTestId('sandbox-disk-warning-free')).not.toBeInTheDocument();
    });

    it('shows no notice when disk space and sandbox sizes are healthy', async () => {
        mocks.capacity.mockResolvedValue({ ...status, diskWarningLowFree: false, largestSandboxes: [] });
        await act(async () => { render(<SandboxDiskWarningBanner />); });
        expect(mocks.capacity).toHaveBeenCalled();
        expect(screen.queryByTestId('sandbox-disk-notices')).not.toBeInTheDocument();
    });

    it('leaves sandboxes under 1 GB out of the low-space list and drops Details when none is left', async () => {
        const small = (id: string, size: bigint) => ({ id, title: `Small ${id}`, chatId: id, measuredSizeBytes: size });
        mocks.capacity.mockResolvedValue({ ...status, largestSandboxes: [small('a', gib / 5n), small('b', gib / 10n)] });
        render(<SandboxDiskWarningBanner />);
        const low = await screen.findByTestId('sandbox-disk-warning-free');
        expect(low).toHaveTextContent('Low disk space');
        expect(within(low).queryByRole('link')).not.toBeInTheDocument();
        expect(low).not.toHaveTextContent('Largest sandboxes');
        expect(low).not.toHaveTextContent('not been measured');
        expect(within(low).queryByRole('button', { name: 'Details' })).not.toBeInTheDocument();
    });

    it('still says sizes are not measured when nothing was measured', async () => {
        mocks.capacity.mockResolvedValue({ ...status, largestSandboxes: [] });
        render(<SandboxDiskWarningBanner />);
        expect(await screen.findByTestId('sandbox-disk-warning-free')).toHaveTextContent('not been measured');
    });

    it('folds the list behind a Details button on narrow screens', async () => {
        setNarrow();
        mocks.capacity.mockResolvedValue(status);
        render(<SandboxDiskWarningBanner />);
        const low = await screen.findByTestId('sandbox-disk-warning-free');
        const button = within(low).getByRole('button', { name: 'Details' });
        expect(button).toHaveAttribute('aria-expanded', 'false');
        expect(within(low).queryByRole('link')).not.toBeInTheDocument();
        fireEvent.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'true');
        expect(within(low).getByRole('link', { name: 'Build thread' })).toBeInTheDocument();
        fireEvent.click(button);
        expect(within(low).queryByRole('link')).not.toBeInTheDocument();
    });
});
