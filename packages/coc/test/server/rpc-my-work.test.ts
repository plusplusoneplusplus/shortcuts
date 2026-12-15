/**
 * WorkItemService on repo id `my_work`: the My Work task lines in
 * `Action Items.md` and `Follow Ups.md`, read and written over Connect RPC.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind, WorkItemService, WorkItemStatus, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';

const TIMELINE_NOTE_PATH = 'Work/timeline.md';
import { SqliteProcessStore, getRepoDataPath } from '@plusplusoneplusplus/forge';
import { createExecutionServer } from '../../src/server/index';
import type { ExecutionServer } from '../../src/server/types';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerWorkItemService } from '../../src/server/rpc/work-item-service';
import { createMyWorkOps } from '../../src/server/workspaces/my-work-ops';
import { MY_WORK_WORKSPACE_ID } from '../../src/server/workspaces/my-work-workspace';

const repoId = MY_WORK_WORKSPACE_ID;

describe('Connect RPC: My Work items on WorkItemService', () => {
    let dataDir: string;
    let server: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-work-rpc-test-'));
        fs.mkdirSync(notesDir(), { recursive: true });
        writeActionItems('# Action Items\n');
        writeFollowUps('# Follow Ups\n');
        const handleRpc = createRpcHandler(router => registerWorkItemService(router, {
            myWork: createMyWorkOps(dataDir),
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(WorkItemService, createCocTransport({ baseUrl }));
    function notesDir() { return getRepoDataPath(dataDir, MY_WORK_WORKSPACE_ID, 'notes'); }
    const writeActionItems = (c: string) => fs.writeFileSync(path.join(notesDir(), 'Action Items.md'), c, 'utf-8');
    const writeFollowUps = (c: string) => fs.writeFileSync(path.join(notesDir(), 'Follow Ups.md'), c, 'utf-8');
    const readActionItems = () => fs.readFileSync(path.join(notesDir(), 'Action Items.md'), 'utf-8');
    const readFollowUps = () => fs.readFileSync(path.join(notesDir(), 'Follow Ups.md'), 'utf-8');
    const list = async () => (await client().listWorkItems({ repoId })).workItems;
    const update = (workItem: Record<string, unknown>, paths: string[]) =>
        client().updateWorkItem({ repoId, workItem: workItem as never, updateMask: { paths } });

    it('lists action items then follow-ups as work items', async () => {
        writeActionItems('# Action Items\n- [ ] Ship the slice @due(2026-08-19) #contoso [↗](https://x.test/t)\n- [x] Write parser\n');
        writeFollowUps('# Follow Ups\n## Sarah\n- [ ] API timeline\n');
        const items = await list();
        expect(items.map(w => [w.title, w.status, w.person])).toEqual([
            ['Ship the slice', WorkItemStatus.CREATED, ''],
            ['Write parser', WorkItemStatus.DONE, ''],
            ['API timeline', WorkItemStatus.CREATED, 'Sarah'],
        ]);
        expect(items[0]).toMatchObject({ repoId, due: '2026-08-19', tags: ['contoso'], externalUrl: 'https://x.test/t' });
        expect(items[0]?.id).toBeTruthy();
        expect(items[0]?.createdAt).toBeUndefined();
    });

    it('dates synced items by their heading', async () => {
        writeActionItems('# Action Items\n\n## Synced Jan 5\n- [ ] From sync\n');
        const [item] = await list();
        expect(item?.createdAt).toBeDefined();
        const date = new Date(Number(item!.createdAt!.seconds) * 1000).toISOString().slice(0, 10);
        expect(date.endsWith('-01-05')).toBe(true);
    });

    it('treats missing files as empty lists', async () => {
        fs.unlinkSync(path.join(notesDir(), 'Action Items.md'));
        fs.unlinkSync(path.join(notesDir(), 'Follow Ups.md'));
        expect(await list()).toEqual([]);
    });

    it('toggles one checkbox through status, flipping only that line', async () => {
        writeActionItems('# Action Items\n- [ ] First\n- [ ] Second\n- [ ] Third\n');
        const second = (await list()).find(w => w.title === 'Second')!;
        await update({ id: second.id, status: WorkItemStatus.DONE }, ['status']);
        expect(readActionItems()).toBe('# Action Items\n- [ ] First\n- [x] Second\n- [ ] Third\n');
        const done = (await list()).find(w => w.title === 'Second')!;
        await update({ id: done.id, status: WorkItemStatus.CREATED }, ['status']);
        expect(readActionItems()).toBe('# Action Items\n- [ ] First\n- [ ] Second\n- [ ] Third\n');
    });

    it('edits text and keeps the line metadata', async () => {
        writeActionItems('# Action Items\n- [ ] Old text #tag\n');
        const [item] = await list();
        await update({ id: item!.id, title: 'New text' }, ['title']);
        expect(readActionItems()).toBe('# Action Items\n- [ ] New text #tag\n');
    });

    it('snoozes with due and clears it with an empty due', async () => {
        writeActionItems('# Action Items\n- [ ] Chase sign-off #contoso [↗](https://x.test/t)\n');
        await update({ id: (await list())[0]!.id, due: '2026-08-19' }, ['due']);
        expect(readActionItems()).toBe('# Action Items\n- [ ] Chase sign-off @due(2026-08-19) #contoso [↗](https://x.test/t)\n');
        await update({ id: (await list())[0]!.id, due: '' }, ['due']);
        expect(readActionItems()).toBe('# Action Items\n- [ ] Chase sign-off #contoso [↗](https://x.test/t)\n');
    });

    it('rejects a due that is not an ISO day and leaves the file alone', async () => {
        const original = '# Action Items\n- [ ] Chase sign-off\n';
        writeActionItems(original);
        await expect(update({ id: (await list())[0]!.id, due: 'next tuesday' }, ['due'])).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(readActionItems()).toBe(original);
    });

    it('toggles a follow-up', async () => {
        writeFollowUps('# Follow Ups\n## Bob\n- [ ] Waiting on review\n');
        await update({ id: (await list())[0]!.id, status: WorkItemStatus.DONE }, ['status']);
        expect(readFollowUps()).toBe('# Follow Ups\n## Bob\n- [x] Waiting on review\n');
    });

    it('answers NotFound for an unknown id and rejects other fields', async () => {
        writeActionItems('# Action Items\n- [ ] Only item\n');
        await expect(update({ id: 'deadbeef0000', status: WorkItemStatus.DONE }, ['status'])).rejects.toMatchObject({ code: Code.NotFound });
        await expect(update({ id: 'x', description: 'd' }, ['description'])).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().getWorkItem({ repoId, id: 'deadbeef0000' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().deleteWorkItem({ repoId, id: 'x' })).rejects.toMatchObject({ code: Code.Unimplemented });
    });

    it('quick-adds an action item and a follow-up under a person', async () => {
        writeActionItems('# Action Items\n- [ ] Existing\n');
        writeFollowUps('# Follow Ups\n## Sarah\n- [ ] Existing\n');
        const made = await client().createWorkItem({ repoId, title: ' Brand new task ' });
        expect(made.workItem).toMatchObject({ title: 'Brand new task', person: '' });
        expect(readActionItems()).toContain('- [ ] Brand new task');
        const follow = await client().createWorkItem({ repoId, title: 'Ping about design', person: 'Sarah' });
        expect(follow.workItem).toMatchObject({ title: 'Ping about design', person: 'Sarah' });
        expect(readFollowUps()).toContain('- [ ] Ping about design');
        await expect(client().createWorkItem({ repoId, title: '  ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('archives every checked action item with an empty id', async () => {
        writeActionItems('# Action Items\n- [ ] Keep me\n- [x] Done one\n- [x] Done two\n');
        const res = await update({ id: '', archived: true }, ['archived']);
        expect(res.archivedCount).toBe(2);
        const [active] = readActionItems().split('## Archive');
        expect(active).toContain('- [ ] Keep me');
        expect(active).not.toContain('Done one');
        expect(readActionItems()).toContain('- [x] Done two');
        expect((await update({ id: '', archived: true }, ['archived'])).archivedCount).toBe(0);
        await expect(update({ id: 'x', archived: true }, ['archived'])).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});

describe('My Work over a real server (dashboard facade)', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let server: ExecutionServer;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-work-facade-test-'));
        store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
        server = await createExecutionServer({ port: 0, dataDir: tmpDir, store });
    });

    afterEach(async () => {
        await server.close();
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('adds, lists, archives and reads the timeline note through WorkItemService and FileService', async () => {
        const transport = createCocTransport({ baseUrl: server.url.replace(/\/+$/, '') });
        const workItems = createCocClient(WorkItemService, transport);
        const files = createCocClient(FileService, transport);
        const repoId = 'my_work';
        const timeline = () => files.getFile({ root: { kind: RootKind.NOTES, id: repoId, name: '' }, path: TIMELINE_NOTE_PATH });
        const list = async () => (await workItems.listWorkItems({ repoId, pageSize: 200 })).workItems;

        await expect(timeline()).rejects.toMatchObject({ code: Code.NotFound });

        await workItems.createWorkItem({ repoId, title: 'Ship it' });
        await workItems.createWorkItem({ repoId, title: 'Review', person: 'Sam' });
        const items = await list();
        expect(items.filter(w => !w.person).map(w => w.title)).toEqual(['Ship it']);
        expect(items.filter(w => w.person).map(w => [w.title, w.person])).toEqual([['Review', 'Sam']]);

        const ship = items.find(w => w.title === 'Ship it')!;
        await workItems.updateWorkItem({ repoId, workItem: { id: ship.id, status: WorkItemStatus.DONE }, updateMask: { paths: ['status'] } });
        expect((await workItems.updateWorkItem({ repoId, workItem: { id: '', archived: true }, updateMask: { paths: ['archived'] } })).archivedCount).toBe(1);
        expect((await list()).filter(w => !w.person)).toEqual([]);

        const note = path.join(getRepoDataPath(tmpDir, MY_WORK_WORKSPACE_ID, 'notes'), ...TIMELINE_NOTE_PATH.split('/'));
        fs.mkdirSync(path.dirname(note), { recursive: true });
        fs.writeFileSync(note, '## 2026-08-09\n- 06:00 cutover slipped\n', 'utf-8');
        expect((await timeline()).content).toContain('cutover slipped');
    });
});
