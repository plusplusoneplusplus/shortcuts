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

import { ArtifactsView } from '../../../../src/react/features/projects-shell/ArtifactsView';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';
import { REMOTE_SERVER_WAIT_MS } from '../../../../src/react/features/canvas/components/RemoteServerPending';

const open = { selectionId: 'remote:arm:sandbox-s1', artifactId: 'a1' };
const armProject = { workspaceId: 'group-a', serverId: 'arm', baseUrl: 'http://arm:4000', cloneKey: 'remote:arm:group-a' };
const fetched: string[] = [];

beforeEach(() => {
    resetCloneRegistryForTests();
    fetched.length = 0;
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
        expect(screen.getByTestId('canvas-remote-pending').textContent).toContain('arm');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(fetched).toEqual([]);

        act(() => registerCloneBaseUrls([armProject]));
        await waitFor(() => expect(fetched.length).toBeGreaterThan(0));
        expect(screen.queryByTestId('canvas-remote-pending')).toBeNull();
        expect(fetched.every(url => url.startsWith('http://arm:4000'))).toBe(true);
    });

    it('says the server cannot be reached when it stays unknown', () => {
        vi.useFakeTimers();
        render(<ArtifactsView sources={[]} open={open} />);
        act(() => { vi.advanceTimersByTime(REMOTE_SERVER_WAIT_MS + 1); });
        expect(screen.getByTestId('canvas-remote-pending').textContent).toBe("arm can't be reached.");
        expect(fetched).toEqual([]);
    });
});
