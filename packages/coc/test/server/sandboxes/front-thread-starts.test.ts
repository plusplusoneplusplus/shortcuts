/** What this process leaves to coc-server when that starts the sandbox threads. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoreId } from '@plusplusoneplusplus/coc-native';
import { frontThreadStarts } from '../../../src/server/sandboxes/front-thread-starts';
import { RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

describe('threads started by coc-server', () => {
    const owners = (...node: StoreId[]) => (id: StoreId) => node.includes(id) ? 'node' as const : 'server' as const;

    it('needs every store that takes', () => {
        const channel = () => ({ call: vi.fn() });
        expect(frontThreadStarts(owners(), channel)).toBeDefined();
        for (const store of ['sqlite', 'sandboxes', 'queue', 'remote_servers', 'peer_channel'] as const) {
            expect(frontThreadStarts(owners(store), channel)).toBeUndefined();
        }
    });

    it('asks coc-server, and passes a refusal on', async () => {
        const call = vi.fn().mockResolvedValueOnce({ status: 429, message: 'full' }).mockResolvedValue({});
        const starts = frontThreadStarts(owners(), () => ({ call }))!;
        expect(await starts.ask('group-p', 'rc1')).toEqual({ status: 429, message: 'full' });
        expect(await starts.ask('group-p', 'rc2')).toBeUndefined();
        await starts.firstChat('sb1');
        await starts.hostChanged('far-id');
        await starts.report();
        expect(call.mock.calls.map(([store, op, body]) => [store, op, body])).toEqual([
            ['sandboxes', 'ask-thread', { projectId: 'group-p', id: 'rc1' }], ['sandboxes', 'ask-thread', { projectId: 'group-p', id: 'rc2' }],
            ['sandboxes', 'first-chat', { id: 'sb1' }], ['sandboxes', 'host-changed', { from: 'far-id' }], ['sandboxes', 'report-threads', {}],
        ]);
    });

    it('leaves the report pass to coc-server, and hands it the runs it finds', async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-thread-reports-'));
        try {
            const hostChanged = vi.fn(async () => {});
            const report = vi.fn(async () => {});
            const reportRun = vi.fn(async () => ({ state: 'reported' as const }));
            const endReportPass = vi.fn(async () => {});
            const onRemoteThreadChat = vi.fn();
            const threads = new RemoteProjectChats({
                dataDir, store: createMockProcessStore(), serverIdentity: 'me', starts: { ask: vi.fn(), hostChanged, report },
                reportRun, endReportPass, onRemoteChat: onRemoteThreadChat, remoteServers: { list: () => [] },
            });
            await threads.hostChanged('far-id');
            expect(hostChanged).toHaveBeenCalledWith('far-id');
            const offered = { projectId: 'group-p', key: 'run:1' } as never;
            expect(await threads.frontReport(offered)).toEqual({ state: 'reported' });
            expect(reportRun).toHaveBeenCalledWith(offered);
            await threads.frontEndPass(['group-p\u0000p1']);
            expect(endReportPass).toHaveBeenCalledWith(new Set(['group-p\u0000p1']));
            threads.frontChat({ projectId: 'group-p', id: 'rt1', serverId: 'far' }, { processId: 'c1', status: 'running' } as never);
            expect(onRemoteThreadChat).toHaveBeenCalledWith({ projectId: 'group-p', id: 'rt1', serverId: 'far' }, { processId: 'c1', status: 'running' });
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    });

    describe('a new thread', () => {
        let dataDir: string;
        let store: MockProcessStore;
        beforeEach(() => {
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-thread-starts-'));
            store = createMockProcessStore();
        });
        afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

        async function open(ask: (projectId: string, id: string) => Promise<{ status: number; message: string } | undefined>, front: { hostChanged?: (from: string) => Promise<void>; report?: () => Promise<void> } = {}) {
            await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: dataDir, remoteUrl: 'https://github.com/o/app' });
            const project = (await createRepoGroup(dataDir, store, { name: 'P', members: ['ws-app'], runOn: { serverId: 'far' } })).id;
            const start = vi.fn();
            const register = vi.fn();
            const changed = vi.fn();
            const threads = new RemoteProjectChats({
                dataDir, store, serverIdentity: 'me', starts: { ask, ...front }, peerThreads: { start }, scheduler: { register } as never, onLinksChanged: changed,
                remoteServers: { list: () => [{ id: 'far', label: 'Far', kind: 'url', url: 'http://far', effectiveUrl: 'http://far', serverIdentity: 'far-id', addedAt: 0, updatedAt: 0 } as never] },
            });
            return { project, threads, start, register, changed };
        }

        it('is stored here, then asked for there', async () => {
            const ask = vi.fn(async () => undefined);
            const { project, threads, start, register, changed } = await open(ask);
            const thread = await threads.start(project, { content: 'Do it' });
            expect(thread).toMatchObject({ state: 'preparing', serverLabel: 'Far' });
            expect(ask).toHaveBeenCalledWith(project, thread.id);
            expect(start).not.toHaveBeenCalled();
            expect(register.mock.calls.map(([job]) => job.id)).not.toContain('remote-project-chats:advance');
            // coc-server runs the report pass too.
            expect(register).not.toHaveBeenCalled();
            threads.frontChanged(project, thread.id);
            expect(changed).toHaveBeenLastCalledWith(project);
        });

        it('fails with the refusal, and stays when coc-server did not say how it went', async () => {
            const ask = vi.fn(async (): Promise<{ status: number; message: string } | undefined> => ({ status: 429, message: 'full' }));
            const { project, threads } = await open(ask);
            await expect(threads.start(project, { content: 'Do it' })).rejects.toMatchObject({ status: 429, message: 'full' });
            ask.mockRejectedValueOnce(new Error('timed out'));
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            expect(await threads.start(project, { content: 'Do it' })).toMatchObject({ state: 'preparing' });
            expect(error).toHaveBeenCalledOnce();
            error.mockRestore();
        });
    });
});
