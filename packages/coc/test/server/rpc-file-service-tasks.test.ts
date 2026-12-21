import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    FileService, RootKind, SettingService, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { TasksConflict, createTasksFilesFacade, tasksTreeOf } from '../helpers/tasks-files-facade';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerFileService } from '../../src/server/rpc/file-service';
import { registerSettingService } from '../../src/server/rpc/setting-service';
import { flattenTaskTree } from '../../src/server/rpc/task-files';
import { TaskConflictError, TaskOpError, type TasksFileOps } from '../../src/server/tasks/tasks-file-ops';
import type { TaskFolder } from '@plusplusoneplusplus/coc-native';

const doc = (fileName: string, rel: string | undefined, extra: Record<string, unknown> = {}) => {
    const [baseName, docType] = fileName.replace(/\.md$/, '').split('.');
    return {
        baseName, ...(docType ? { docType } : {}), fileName, filePath: `/t/${rel ? `${rel}/` : ''}${fileName}`,
        modifiedTime: new Date('2026-12-01T00:00:00Z'), isArchived: false, ...(rel ? { relativePath: rel } : {}),
        status: 'pending', taskRootPath: '/t', ...extra,
    };
};

const TREE = {
    name: 'tasks', folderPath: '/t', relativePath: '', isArchived: false, taskRootPath: '/t', tasks: [],
    singleDocuments: [doc('alpha.md', undefined)],
    documentGroups: [{ baseName: 'beta', isArchived: false, latestModifiedTime: new Date('2026-12-01T00:00:00Z'), documents: [doc('beta.plan.md', undefined), doc('beta.spec.md', undefined, { status: 'done' })] }],
    contextDocuments: [doc('README.md', undefined)],
    children: [
        {
            name: 'feature', folderPath: '/t/feature', relativePath: 'feature', isArchived: false, taskRootPath: '/t', tasks: [],
            singleDocuments: [doc('gamma.md', 'feature')], documentGroups: [], children: [],
        },
        {
            name: 'archive', folderPath: '/t/archive', relativePath: 'archive', isArchived: true, taskRootPath: '/t', tasks: [],
            singleDocuments: [doc('old.md', 'archive', { isArchived: true })], documentGroups: [], children: [],
        },
    ],
} as unknown as TaskFolder;

function fakeOps(): TasksFileOps & { calls: unknown[][] } {
    const calls: unknown[][] = [];
    const rec = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    let folderPaths = ['.vscode/tasks'];
    return {
        calls,
        tree: vi.fn(async () => TREE),
        rootPath: vi.fn(async () => '/t'),
        read: vi.fn(async (_ws: string, path: string) => {
            if (path === 'missing.md') {throw new TaskOpError('File not found', 404);}
            return { content: `# ${path}`, mtime: 42 };
        }),
        write: vi.fn(async (ws: string, path: string, content: string, expected?: number, root?: string) => {
            rec('write')(ws, path, content, expected, root);
            if (expected === 1) {throw new TaskConflictError(42, 'newer');}
            return { mtime: 43 };
        }),
        createFolder: vi.fn(async (ws: string, parent: string, name: string) => { rec('createFolder')(ws, parent, name); return { path: parent ? `${parent}/${name}` : name, name }; }),
        createTask: vi.fn(async (ws: string, folder: string, name: string, docType?: string) => {
            rec('createTask')(ws, folder, name, docType);
            const file = docType ? `${name}.${docType}.md` : `${name}.md`;
            return { path: folder ? `${folder}/${file}` : file, name };
        }),
        rename: vi.fn(async (ws: string, path: string, newName: string) => { rec('rename')(ws, path, newName); return { path: `${newName}.md`, name: newName }; }),
        setStatus: vi.fn(async (...args: unknown[]) => { rec('setStatus')(...args); }),
        remove: vi.fn(async (...args: unknown[]) => { rec('remove')(...args); }),
        move: vi.fn(async (ws: string, src: string, dest: string, destWs?: string) => {
            rec('move')(ws, src, dest, destWs);
            return { path: dest ? `${dest}/${src}` : src, name: src };
        }),
        archive: vi.fn(async (ws: string, path: string, archived: boolean, root: string) => {
            rec('archive')(ws, path, archived, root);
            return { path: archived ? `archive/${path}` : path.replace(/^archive\//, '') };
        }),
        settings: vi.fn(async () => ({ folderPaths, hasDefaultFolderPaths: true, taskRootPath: '/data/repos/ws1/tasks' })),
        setFolderPaths: vi.fn(async (_ws: string, paths: string[]) => { folderPaths = paths; return paths; }),
    };
}

describe('Connect RPC: FileService TASKS root', () => {
    let server: http.Server;
    let baseUrl: string;
    let ops: ReturnType<typeof fakeOps>;

    beforeEach(async () => {
        ops = fakeOps();
        const handleRpc = createRpcHandler(router => {
            registerFileService(router, { tasks: ops });
            registerSettingService(router, {
                dataDir: '/nonexistent', tasks: ops,
                runtimeConfig: { getSnapshot: () => { throw new Error('unused'); }, updateConfig: async () => { throw new Error('unused'); }, defaults: {} } as never,
            });
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const transport = () => createCocTransport({ baseUrl });
    const files = () => createCocClient(FileService, transport());
    const facade = () => createTasksFilesFacade(files(), createCocClient(SettingService, transport()));

    it('round-trips the task tree through the flat listing', async () => {
        expect(tasksTreeOf(flattenTaskTree(TREE))).toMatchObject({
            name: 'tasks', relativePath: '', taskRootPath: '/t',
            singleDocuments: [{ fileName: 'alpha.md', status: 'pending', filePath: '/t/alpha.md' }],
            documentGroups: [{ baseName: 'beta', isArchived: false, documents: [{ docType: 'plan' }, { docType: 'spec', status: 'done' }] }],
            contextDocuments: [{ fileName: 'README.md' }],
            children: [
                { name: 'feature', relativePath: 'feature', singleDocuments: [{ fileName: 'gamma.md', relativePath: 'feature' }] },
                { name: 'archive', isArchived: true, singleDocuments: [{ fileName: 'old.md', isArchived: true }] },
            ],
        });
        const live = await facade().getTree('ws1');
        expect(live?.children.map(c => c.name)).toEqual(['feature']);
        expect((await facade().getTree('ws1', { showArchived: true }))?.children.map(c => c.name)).toEqual(['feature', 'archive']);
    });

    it('maps reads, writes and conflicts', async () => {
        await expect(facade().getContent('ws1', 'alpha.md')).resolves.toEqual({ content: '# alpha.md', path: 'alpha.md', mtime: 42 });
        await expect(files().getFile({ root: { kind: RootKind.TASKS, id: 'ws1' }, path: 'missing.md' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(facade().writeContent('ws1', { path: 'alpha.md', content: 'x', expectedMtime: 42, folderPath: '/t' }))
            .resolves.toEqual({ path: 'alpha.md', updated: true, mtime: 43 });
        expect(ops.calls.at(-1)).toEqual(['write', 'ws1', 'alpha.md', 'x', 42, '/t']);
        const conflict = await facade().writeContent('ws1', { path: 'alpha.md', content: 'x', expectedMtime: 1 }).catch(e => e);
        expect(conflict).toBeInstanceOf(TasksConflict);
        expect(conflict).toMatchObject({ currentMtime: 42, currentContent: '# alpha.md' });
    });

    it('maps create, rename, status, move, delete', async () => {
        const t = facade();
        await expect(t.create('ws1', { name: 'feat', type: 'folder', parent: 'a' })).resolves.toEqual({ path: 'a/feat', name: 'feat', type: 'folder' });
        await expect(t.create('ws1', { name: 'plan one', folder: 'a', docType: 'plan' })).resolves.toEqual({ path: 'a/plan one.plan.md', name: 'plan one', type: 'file' });
        await t.rename('ws1', 'alpha.md', 'renamed');
        await t.updateStatus('ws1', 'alpha.md', 'done');
        await t.move('ws1', { sourcePath: 'alpha.md', destinationFolder: 'feature', destinationWorkspaceId: 'ws2' });
        await t.delete('ws1', { path: 'alpha.md', folderPath: '/t' });
        expect(ops.calls).toEqual([
            ['createFolder', 'ws1', 'a', 'feat'],
            ['createTask', 'ws1', 'a', 'plan one', 'plan'],
            ['rename', 'ws1', 'alpha.md', 'renamed'],
            ['setStatus', 'ws1', 'alpha.md', 'done'],
            ['move', 'ws1', 'alpha.md', 'feature', 'ws2'],
            ['remove', 'ws1', 'alpha.md', '/t'],
        ]);
    });

    it('archives, and undoes the last archive', async () => {
        const t = facade();
        await expect(t.getUndoArchiveStatus('ws-undo')).resolves.toEqual({ available: false });
        await expect(t.archive('ws-undo', { path: 'alpha.md', action: 'archive' })).resolves.toEqual({ path: 'archive/alpha.md' });
        await expect(facade().getUndoArchiveStatus('ws-undo')).resolves.toMatchObject({ available: true, record: { type: 'file', originalPath: 'alpha.md' } });
        await expect(facade().undoArchive('ws-undo')).resolves.toEqual({ success: true, restoredPath: 'alpha.md' });
        expect(ops.calls).toEqual([['archive', 'ws-undo', 'alpha.md', true, ''], ['archive', 'ws-undo', 'archive/alpha.md', false, '']]);
        await expect(t.undoArchive('ws-undo')).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads and writes task folders as WORKSPACE settings', async () => {
        await expect(facade().getSettings('ws1')).resolves.toEqual({
            folderPath: '/data/repos/ws1/tasks', taskRootPath: '/data/repos/ws1/tasks', folderPaths: ['.vscode/tasks'], hasDefaultFolderPaths: true,
        });
        await expect(facade().updateSettings('ws1', { folderPaths: ['plans'] })).resolves.toEqual({ folderPaths: ['plans'] });
        expect(ops.setFolderPaths).toHaveBeenCalledWith('ws1', ['plans']);
        const settings = createCocClient(SettingService, transport());
        await expect(settings.updateSettings({ scope: { kind: 4 as never, id: 'ws1' }, values: { 'tasks.rootPath': { kind: { case: 'stringValue', value: 'x' } } as never } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('rejects task masks it does not know and unserved roots', async () => {
        await expect(files().updateFile({ root: { kind: RootKind.TASKS, id: 'ws1' }, path: 'a.md', updateMask: { paths: ['pinned'] } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().listFiles({ root: { kind: RootKind.TASKS, id: 'ws1' }, path: 'feature' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
