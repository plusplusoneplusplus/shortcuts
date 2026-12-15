import { describe, it, expect, vi } from 'vitest';
import { createServerUpdateMonitor } from '../../../../src/react/layout/server-update/serverUpdateMonitor';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function monitorWith(pageBuildId: string | undefined, reads: Array<string | undefined | Error>) {
    const readServerBuildId = vi.fn(async () => {
        const next = reads.shift();
        if (next instanceof Error) throw next;
        return next;
    });
    const onChange = vi.fn();
    const monitor = createServerUpdateMonitor({ pageBuildId, readServerBuildId, onChange });
    return { monitor, readServerBuildId, onChange };
}

describe('createServerUpdateMonitor', () => {
    it('shows nothing after a restart with the same build', async () => {
        const { monitor, onChange } = monitorWith('build-a', ['build-a', 'build-a']);
        await monitor.check();
        await monitor.check();
        expect(monitor.getState()).toEqual({ updateBuildId: null, visible: false });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('shows the notice when the server serves a different build', async () => {
        const { monitor, onChange } = monitorWith('build-a', ['build-b']);
        await monitor.check();
        expect(monitor.getState()).toEqual({ updateBuildId: 'build-b', visible: true });
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a failed read (network error or 404)', new Error('HTTP 404')],
        ['a server that does not report a build', undefined],
    ])('treats %s as unknown, not as a new version', async (_label, read) => {
        const { monitor, onChange } = monitorWith('build-a', [read]);
        await monitor.check();
        expect(monitor.getState().visible).toBe(false);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('keeps a shown notice through later failed reads', async () => {
        const { monitor } = monitorWith('build-a', ['build-b', new Error('offline'), undefined]);
        await monitor.check();
        await monitor.check();
        await monitor.check();
        expect(monitor.getState()).toEqual({ updateBuildId: 'build-b', visible: true });
    });

    it('never reports an update for a page without a build id', async () => {
        const { monitor, readServerBuildId } = monitorWith(undefined, ['build-b']);
        await monitor.check();
        expect(readServerBuildId).not.toHaveBeenCalled();
        expect(monitor.getState().visible).toBe(false);
    });

    it('clears the notice when the server goes back to this page build', async () => {
        const { monitor } = monitorWith('build-a', ['build-b', 'build-a']);
        await monitor.check();
        expect(monitor.getState().visible).toBe(true);
        await monitor.check();
        expect(monitor.getState()).toEqual({ updateBuildId: null, visible: false });
    });

    it('does not repeat the notice for the same build across reconnects', async () => {
        const { monitor, onChange } = monitorWith('build-a', ['build-b', 'build-b', 'build-b']);
        await monitor.check();
        await monitor.check();
        await monitor.check();
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(monitor.getState().visible).toBe(true);
    });

    it('keeps a dismissed build hidden but shows a newer one', async () => {
        const { monitor } = monitorWith('build-a', ['build-b', 'build-b', 'build-c']);
        await monitor.check();
        monitor.dismiss();
        expect(monitor.getState()).toEqual({ updateBuildId: 'build-b', visible: false });
        await monitor.check();
        expect(monitor.getState().visible).toBe(false);
        await monitor.check();
        expect(monitor.getState()).toEqual({ updateBuildId: 'build-c', visible: true });
    });

    it('folds overlapping checks into one follow-up read that sees the latest server', async () => {
        const first = deferred<string>();
        const reads = [first.promise, Promise.resolve('build-c')];
        const readServerBuildId = vi.fn(() => reads.shift()!);
        const monitor = createServerUpdateMonitor({ pageBuildId: 'build-a', readServerBuildId });
        const a = monitor.check();
        const b = monitor.check();
        const c = monitor.check();
        first.resolve('build-b');
        await Promise.all([a, b, c]);
        expect(readServerBuildId).toHaveBeenCalledTimes(2);
        expect(monitor.getState().updateBuildId).toBe('build-c');
    });
});
