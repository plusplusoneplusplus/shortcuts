/**
 * ProjectService.ListRepos `tasks`: each repo's Plans count in the list call,
 * so the dashboard no longer reads every repo's task tree on load.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { countPlans, registerProjectService } from '../../src/server/rpc/project-service';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { TaskFolder } from '@plusplusoneplusplus/coc-native';

function folder(name: string, relativePath: string, parts: Partial<TaskFolder> = {}): TaskFolder {
    return {
        name, folderPath: `/t/${relativePath}`, relativePath, isArchived: false,
        children: [], tasks: [], documentGroups: [], singleDocuments: [],
        ...parts,
    } as TaskFolder;
}

const doc = (isArchived = false) => ({ isArchived }) as TaskFolder['singleDocuments'][number];
const group = (isArchived = false) => ({ isArchived }) as TaskFolder['documentGroups'][number];

describe('countPlans', () => {
    it('counts documents and groups in every folder but leaves archived items and archive folders out', () => {
        const tree = folder('tasks', '', {
            singleDocuments: [doc(), doc(true)],
            documentGroups: [group()],
            children: [
                folder('feature', 'feature', { singleDocuments: [doc(), doc()] }),
                folder('archive', 'archive', { singleDocuments: [doc(), doc()] }),
                folder('old', 'old', { isArchived: true, singleDocuments: [doc()] }),
            ],
        });
        expect(countPlans(tree)).toBe(4);
        expect(countPlans(undefined)).toBe(0);
    });
});

describe('Connect RPC: ListRepos tasks', () => {
    let tmp: string;
    let server: http.Server;
    let tree: ReturnType<typeof vi.fn>;
    let api: ReturnType<typeof createCocClient<typeof ProjectService>>;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-list-repos-tasks-')));
        const store = createMockProcessStore({
            initialWorkspaces: [
                { id: 'ws-a', name: 'A', rootPath: path.join(tmp, 'a') },
                { id: 'ws-b', name: 'B', rootPath: path.join(tmp, 'b') },
            ],
        });
        tree = vi.fn(async (id: string) => {
            if (id === 'ws-a') {return folder('tasks', '', { singleDocuments: [doc(), doc()], documentGroups: [group()] });}
            throw new Error('no task folder');
        });
        const handleRpc = createRpcHandler(router => registerProjectService(router, { dataDir: path.join(tmp, 'data'), store, tasks: { tree } }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        api = createCocClient(ProjectService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('fills task_count per repo in the same call, 0 when the tree cannot be read', async () => {
        const { repos } = await api.listRepos({ all: true, tasks: true });
        const counts = Object.fromEntries(repos.filter(r => r.id.startsWith('ws-')).map(r => [r.id, r.taskCount]));
        expect(counts).toEqual({ 'ws-a': 3, 'ws-b': 0 });
    });

    it('leaves task trees alone without `tasks`', async () => {
        const { repos } = await api.listRepos({ all: true });
        expect(repos.find(r => r.id === 'ws-a')?.taskCount).toBe(0);
        expect(tree).not.toHaveBeenCalled();
    });
});
