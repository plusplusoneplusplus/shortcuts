import { describe, it, expect, vi, beforeEach } from 'vitest';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../../src/react/api/workspaceReads', () => ({
    readWorkspaceQueue: (...args: unknown[]) => mocks.read(...args),
    workspaceReadSource: (client: { options?: { baseUrl?: string } }) => JSON.stringify([client.options?.baseUrl ?? '', '']),
}));
import { subscribeQueueChanges } from '../../../src/react/queue/queueChanges';

describe('subscribeQueueChanges', () => {
    beforeEach(() => { serverChangesFake.reset(); mocks.read.mockReset(); });

    it('re-reads each changed repo queue from its own server and keeps its provenance', async () => {
        const client = { options: { baseUrl: 'https://owner.example' } } as never;
        const dispatch = vi.fn();
        const onChange = vi.fn();
        const queue = { repoId: 'ws-a', queued: [], running: [{ id: 'job' }] };
        mocks.read.mockResolvedValue(queue);
        const stop = subscribeQueueChanges(client, dispatch, onChange);
        emitServerChange('queue', ['ws-a'], [], 'https://other.example');
        expect(mocks.read).not.toHaveBeenCalled();
        emitServerChange('queue', ['ws-a'], [], 'https://owner.example');
        expect(mocks.read).toHaveBeenCalledWith(client, 'ws-a', true);
        expect(onChange).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({
            type: 'REPO_QUEUE_UPDATED', repoId: 'ws-a', queue, source: JSON.stringify(['https://owner.example', '']),
        }));
        stop();
        emitServerChange('queue', ['ws-a'], [], 'https://owner.example');
        expect(mocks.read).toHaveBeenCalledTimes(1);
    });

    it('re-reads nothing per repo for a signal that names no repo, but still runs onChange', () => {
        const dispatch = vi.fn();
        const onChange = vi.fn();
        subscribeQueueChanges({ options: {} } as never, dispatch, onChange);
        emitServerChange('queue');
        expect(mocks.read).not.toHaveBeenCalled();
        expect(onChange).toHaveBeenCalledTimes(1);
    });
});
