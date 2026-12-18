/**
 * @vitest-environment jsdom
 *
 * Opening a connected server's sandbox artifact from the Artifacts page reads it
 * from that server. The page, CanvasPanel, the clone registry and the client
 * lookup are all real; only `fetch` is replaced, so the test sees which origin
 * receives the request. A reader mock hid this: the registry knows projects and
 * repos, not a sandbox's hidden workspace, and the read went to this machine.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    getMonacoLanguage: () => 'plaintext',
    MonacoFileEditor: () => <textarea data-testid="mock-monaco" />,
}));

const listServers = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/react/utils/serverRegistry', async orig => ({ ...(await orig<object>()), fetchRemoteServers: listServers }));

import { ArtifactsView } from '../../../../src/react/features/projects-shell/ArtifactsView';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';
import { REMOTE_SERVER_WAIT_MS } from '../../../../src/react/features/canvas/components/RemoteServerPending';

const SERVER = '57daa059-b035-4c1e-9a52-0f3f6d1c2b7e';
const open = { selectionId: `remote:${SERVER}:sandbox-s1`, artifactId: 'a1' };
const armProject = { workspaceId: 'group-a', serverId: SERVER, baseUrl: 'http://arm:4000', cloneKey: `remote:${SERVER}:group-a` };
const fetched: string[] = [];

beforeEach(() => {
    resetCloneRegistryForTests();
    fetched.length = 0;
    listServers.mockReset().mockResolvedValue([{ id: SERVER, label: 'ubuntu-arm', kind: 'url', url: 'http://arm:4000' }]);
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
        fetched.push(String(typeof input === 'object' && input && 'url' in input ? (input as { url: string }).url : input));
        throw new Error('offline');
    }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); resetCloneRegistryForTests(); });

describe('Artifacts page — opening a sandbox artifact on a connected server', () => {
    it('reads it from that server, before the list has loaded', async () => {
        registerCloneBaseUrls([armProject]);
        render(<ArtifactsView sources={[]} open={open} />);
        await waitFor(() => expect(fetched.length).toBeGreaterThan(0));
        expect(fetched.every(url => url.startsWith('http://arm:4000'))).toBe(true);
    });

    it('never reads from this machine while the server is unknown, and loads once it is there', async () => {
        render(<ArtifactsView sources={[]} open={open} />);
        expect(screen.getByTestId('canvas-remote-pending').textContent).toContain('the server');
        await waitFor(() => expect(screen.getByTestId('canvas-remote-pending').textContent).toBe('Loading from ubuntu-arm…'));
        expect(screen.getByTestId('canvas-remote-pending').textContent).not.toContain(SERVER);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(fetched).toEqual([]);

        act(() => registerCloneBaseUrls([armProject]));
        await waitFor(() => expect(fetched.length).toBeGreaterThan(0));
        expect(screen.queryByTestId('canvas-remote-pending')).toBeNull();
        expect(fetched.every(url => url.startsWith('http://arm:4000'))).toBe(true);
    });

    it('names the server by its label when it stays unknown', async () => {
        vi.useFakeTimers();
        render(<ArtifactsView sources={[]} open={open} />);
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_SERVER_WAIT_MS + 1); });
        expect(screen.getByTestId('canvas-remote-pending').textContent).toBe("ubuntu-arm can't be reached.");
        expect(fetched).toEqual([]);
    });

    it('says "the server" when its name is not known, never the id', async () => {
        listServers.mockResolvedValue([]);
        vi.useFakeTimers();
        render(<ArtifactsView sources={[]} open={open} />);
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_SERVER_WAIT_MS + 1); });
        expect(screen.getByTestId('canvas-remote-pending').textContent).toBe("The server can't be reached.");
    });
});
