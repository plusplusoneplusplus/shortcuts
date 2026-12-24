/** Moving a project's thread to another computer: the dialog and the bar over the thread. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { SandboxCapacityState, ThreadMoveSchema, ThreadMoveState } from '@plusplusoneplusplus/coc-api';
import { resetSandboxRpc, sandboxRpc, sandboxThread } from '../../../helpers/sandbox-rpc';

const serversList = vi.hoisted(() => vi.fn());
const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../../../../src/react/utils/serverRegistry', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../../src/react/utils/serverRegistry')>()),
    fetchRemoteServers: () => serversList(),
}));
vi.mock('../../../../src/react/hooks/feature-flags/useMoveThreadsEnabled', () => ({ useMoveThreadsEnabled: () => flag.on }));
vi.mock('../../../../src/react/api/rpc', async (importOriginal) =>
    (await import('../../../helpers/sandbox-rpc')).withSandboxRpc(await importOriginal()));

import { MoveThreadDialog, ThreadMoveBar, useThreadMove } from '../../../../src/react/features/projects-shell/ThreadMove';

const FAR = 'http://far:4000';
const thread = sandboxThread({ id: 'rc1', serverId: 'local', sandboxId: 'sb1', title: 'Fix it' });
const move = (state: ThreadMoveState, error = '', sandboxId = 'sb1') => create(ThreadMoveSchema, { id: 'mv1', sandboxId, serverId: 'far', state, error });

beforeEach(() => {
    resetSandboxRpc();
    flag.on = true;
    serversList.mockResolvedValue([
        { id: 'off', label: 'Old box', status: 'offline' },
        { id: 'full', label: 'Full box', status: 'online', effectiveUrl: 'http://full:4000' },
        { id: 'far', label: 'Far box', status: 'online', effectiveUrl: FAR },
    ]);
    sandboxRpc.getSandboxCapacity.mockImplementation(async (_req, baseUrl) => baseUrl === FAR
        ? { state: SandboxCapacityState.OK, max: 4, active: 1 }
        : { state: SandboxCapacityState.FULL, max: 4, active: 4 });
});

describe('MoveThreadDialog', () => {
    it('offers the computers that can take the thread and moves it with the files the user keeps ticked', async () => {
        sandboxRpc.listThreadLocalFiles.mockResolvedValue({ files: [
            { path: 'app/.env', sizeBytes: 5n, tooBig: false },
            { path: 'app/notes', sizeBytes: 5n, tooBig: false },
            { path: 'app/big', sizeBytes: 6291456n, tooBig: true },
        ] });
        const onStarted = vi.fn();
        const onClose = vi.fn();
        render(<MoveThreadDialog projectId="p" thread={thread} onStarted={onStarted} onClose={onClose} />);

        const targets = await screen.findAllByTestId('move-thread-target');
        expect(targets.map(t => t.textContent)).toEqual(['Old boxOffline', 'Full boxNo sandbox free', 'Far box3 sandboxes free']);
        const radios = targets.map(t => within(t).getByRole<HTMLInputElement>('radio'));
        expect(radios.map(r => [r.disabled, r.checked])).toEqual([[true, false], [true, false], [false, true]]);

        const files = await screen.findByTestId('move-thread-files');
        expect(files.textContent).toContain('2 of 3 files that Git ignores also move');
        const ticks = within(files).getAllByRole<HTMLInputElement>('checkbox', { hidden: true });
        expect(ticks.map(t => [t.checked, t.disabled])).toEqual([[true, false], [true, false], [false, true]]);
        fireEvent.click(ticks[1]);

        fireEvent.click(screen.getByTestId('move-thread-confirm'));
        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(sandboxRpc.createThreadMove.mock.calls[0][0]).toEqual({ projectId: 'p', threadId: 'rc1', serverId: 'far', leaveOut: ['app/big', 'app/notes'] });
        expect(onStarted).toHaveBeenCalled();
    });

    it('stays open and says why when the server refuses', async () => {
        sandboxRpc.createThreadMove.mockRejectedValue(new Error('The thread is being moved already'));
        const onClose = vi.fn();
        render(<MoveThreadDialog projectId="p" thread={thread} onStarted={vi.fn()} onClose={onClose} />);
        const confirm = await screen.findByTestId<HTMLButtonElement>('move-thread-confirm');
        await waitFor(() => expect(confirm.disabled).toBe(false));
        fireEvent.click(confirm);
        expect((await screen.findByRole('alert')).textContent).toContain('The thread is being moved already');
        expect(onClose).not.toHaveBeenCalled();
    });

    it('says so when there is no other computer', async () => {
        serversList.mockResolvedValue([]);
        render(<MoveThreadDialog projectId="p" thread={thread} onStarted={vi.fn()} onClose={vi.fn()} />);
        expect(await screen.findByText(/No other computer is connected/)).toBeTruthy();
        expect(screen.getByTestId<HTMLButtonElement>('move-thread-confirm').disabled).toBe(true);
    });
});

describe('ThreadMoveBar', () => {
    it('can cancel until the thread runs there, and puts a failure away', async () => {
        const onChanged = vi.fn();
        const bar = (state: ThreadMoveState, error?: string) => <ThreadMoveBar projectId="p" move={move(state, error)} onChanged={onChanged} />;
        const { rerender } = render(bar(ThreadMoveState.COPYING, 'connection lost'));
        expect(screen.getByRole('status').textContent).toContain('Trying again: connection lost');
        fireEvent.click(screen.getByTestId('thread-move-cancel'));
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
        expect(sandboxRpc.deleteThreadMove.mock.calls[0][0]).toEqual({ projectId: 'p', id: 'mv1' });
        rerender(bar(ThreadMoveState.FINISHING));
        expect(screen.queryByTestId('thread-move-cancel')).toBeNull();
        rerender(bar(ThreadMoveState.FAILED, 'It is full'));
        expect(screen.getByRole('alert').textContent).toContain('It is full');
        expect(screen.getByTestId('thread-move-cancel').textContent).toBe('Dismiss');
    });
});

describe('useThreadMove', () => {
    it('finds the move of the thread and tells when it goes a step on', async () => {
        sandboxRpc.listThreadMoves.mockResolvedValue({ moves: [move(ThreadMoveState.PREPARING, '', 'other'), move(ThreadMoveState.COPYING)] });
        const onChanged = vi.fn();
        const { result } = renderHook(() => useThreadMove('p', thread, onChanged));
        expect(onChanged).not.toHaveBeenCalled();
        await waitFor(() => expect(result.current.move?.state).toBe(ThreadMoveState.COPYING));
        expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('asks nothing while the setting is off', () => {
        flag.on = false;
        const { result } = renderHook(() => useThreadMove('p', thread, vi.fn()));
        expect(result.current).toMatchObject({ enabled: false, move: null });
        expect(sandboxRpc.listThreadMoves).not.toHaveBeenCalled();
    });
});
