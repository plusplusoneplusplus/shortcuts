/**
 * Runtime tests for useQueueBootstrap — the shared queue fetch-and-dispatch used
 * by both App (on connect/reconnect) and the popped-out chat window.
 *
 * Covers: the happy path and the no-op guards (rejected fetch, malformed snapshot) that keep an offline
 * or empty popout from crashing.
 */
/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const { queueListMock, getSpaCocClientMock, dispatchMock } = vi.hoisted(() => ({
    queueListMock: vi.fn(),
    getSpaCocClientMock: vi.fn(),
    dispatchMock: vi.fn(),
}));

vi.mock('../../src/react/api/cocClient', () => ({
    getSpaCocClient: getSpaCocClientMock,
}));

vi.mock('../../src/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: {}, dispatch: dispatchMock }),
}));

import { useQueueBootstrap } from '../../src/react/contexts/useQueueBootstrap';

beforeEach(() => {
    queueListMock.mockReset();
    getSpaCocClientMock.mockReset();
    dispatchMock.mockReset();
    getSpaCocClientMock.mockReturnValue({ queue: { list: queueListMock } });
});

describe('useQueueBootstrap', () => {
    it('dispatches the fetched snapshot', async () => {
        const data = { queued: [], running: [], stats: {} };
        queueListMock.mockResolvedValue(data);

        const { result } = renderHook(() => useQueueBootstrap());
        await result.current();

        expect(dispatchMock.mock.calls).toEqual([[{ type: 'QUEUE_UPDATED', queue: data }]]);
    });

    it('no-ops when the fetch rejects (offline popout does not crash)', async () => {
        queueListMock.mockRejectedValue(new Error('offline'));

        const { result } = renderHook(() => useQueueBootstrap());
        await result.current();

        expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('no-ops when the response is malformed (missing arrays)', async () => {
        queueListMock.mockResolvedValue({ queued: null, running: null });

        const { result } = renderHook(() => useQueueBootstrap());
        await result.current();

        expect(dispatchMock).not.toHaveBeenCalled();
    });
});
