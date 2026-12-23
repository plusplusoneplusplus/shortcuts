import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    REPO_GROUP_ID_PREFIX,
    REPO_GROUP_FILE_NAME,
    isRepoGroupWorkspaceId,
    createRepoGroup,
    readRepoGroup,
    updateRepoGroup,
    resolveRepoGroupMembers,
    deleteRepoGroup,
    claimRepoGroupOrchestrator,
} from '../../src/server/workspaces/repo-group-workspace';

describe('repo-group-workspace', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let repoA: string;
    let repoB: string;

    async function registerRepo(id: string, name: string): Promise<string> {
        const rootPath = path.join(tmpDir, 'checkouts', id);
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id, name, rootPath });
        return rootPath;
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-repo-group-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        repoA = await registerRepo('ws-v2-aaa', 'Repo A');
        repoB = await registerRepo('ws-v2-bbb', 'Repo B');
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe('isRepoGroupWorkspaceId', () => {
        it('accepts well-formed group IDs and rejects everything else', () => {
            expect(isRepoGroupWorkspaceId('group-my-team')).toBe(true);
            expect(isRepoGroupWorkspaceId('group-x2')).toBe(true);
            expect(isRepoGroupWorkspaceId('ws-v2-aaa')).toBe(false);
            expect(isRepoGroupWorkspaceId('group-')).toBe(false);
            expect(isRepoGroupWorkspaceId('group-../escape')).toBe(false);
            expect(isRepoGroupWorkspaceId('my_work')).toBe(false);
        });
    });

    describe('createRepoGroup', () => {
        it('registers a virtual workspace with a group- prefixed ID and persists group.json', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'My Team', members: ['ws-v2-aaa', 'ws-v2-bbb'] });

            expect(ws.id).toBe('group-my-team');
            expect(ws.id.startsWith(REPO_GROUP_ID_PREFIX)).toBe(true);
            expect(ws.name).toBe('My Team');
            expect(ws.virtual).toBe(true);
            expect(ws.rootPath).toBe(path.join(tmpDir, 'repos', ws.id));

            const registered = (await store.getWorkspaces()).find(w => w.id === ws.id);
            expect(registered).toBeDefined();
            expect(registered!.virtual).toBe(true);

            const file = JSON.parse(fs.readFileSync(path.join(ws.rootPath, REPO_GROUP_FILE_NAME), 'utf-8'));
            expect(file).toEqual({ name: 'My Team', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
        });
    });

    describe('updateRepoGroup', () => {
        it('renames the group in both group.json and the workspace registry', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'Old', members: ['ws-v2-aaa'] });
            const updated = await updateRepoGroup(tmpDir, store, ws.id, { name: 'New Name' });

            expect(updated).toEqual({ name: 'New Name', members: ['ws-v2-aaa'] });
            expect(readRepoGroup(tmpDir, ws.id)!.name).toBe('New Name');
            const registered = (await store.getWorkspaces()).find(w => w.id === ws.id);
            expect(registered!.name).toBe('New Name');
            expect(registered!.id).toBe(ws.id);
        });
    });

    describe('resolveRepoGroupMembers', () => {
        it('resolves live members with registry name and rootPath', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
            const members = await resolveRepoGroupMembers(tmpDir, store, ws.id);
            expect(members).toEqual([
                { workspaceId: 'ws-v2-aaa', stale: false, name: 'Repo A', rootPath: repoA, readOnly: false },
                { workspaceId: 'ws-v2-bbb', stale: false, name: 'Repo B', rootPath: repoB, readOnly: false },
            ]);
        });

        it('marks a member stale when its workspace was removed from the registry', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
            await store.removeWorkspace('ws-v2-bbb');

            const members = await resolveRepoGroupMembers(tmpDir, store, ws.id);
            expect(members[0]).toMatchObject({ workspaceId: 'ws-v2-aaa', stale: false });
            expect(members[1]).toEqual({ workspaceId: 'ws-v2-bbb', stale: true, staleReason: 'workspace-removed', readOnly: false });
        });

        it('marks a member stale when its root path no longer exists on disk', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
            fs.rmSync(repoA, { recursive: true, force: true });

            const members = await resolveRepoGroupMembers(tmpDir, store, ws.id);
            expect(members[0]).toEqual({
                workspaceId: 'ws-v2-aaa',
                stale: true,
                staleReason: 'path-missing',
                name: 'Repo A',
                rootPath: repoA,
                readOnly: false,
            });
        });
    });

    describe('member descriptions', () => {
        it('resolves descriptions onto live and stale members', async () => {
            const ws = await createRepoGroup(tmpDir, store, {
                name: 'Resolved',
                members: ['ws-v2-aaa', 'ws-v2-bbb'],
                descriptions: { 'ws-v2-aaa': 'the API server' },
            });

            const before = await resolveRepoGroupMembers(tmpDir, store, ws.id);
            expect(before[0]).toMatchObject({ workspaceId: 'ws-v2-aaa', stale: false, description: 'the API server' });
            expect(before[1].description).toBeUndefined();

            fs.rmSync(repoA, { recursive: true, force: true });
            const after = await resolveRepoGroupMembers(tmpDir, store, ws.id);
            expect(after[0]).toMatchObject({ stale: true, staleReason: 'path-missing', description: 'the API server' });
        });
    });

    describe('deleteRepoGroup', () => {
        it('deregisters the workspace but leaves the group directory on disk', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'Doomed', members: ['ws-v2-aaa'] });
            const notesDir = path.join(ws.rootPath, 'notes');
            fs.mkdirSync(notesDir, { recursive: true });
            fs.writeFileSync(path.join(notesDir, 'keep.md'), '# keep\n', 'utf-8');

            expect(await deleteRepoGroup(store, ws.id)).toBe(true);

            expect((await store.getWorkspaces()).find(w => w.id === ws.id)).toBeUndefined();
            expect(fs.existsSync(path.join(ws.rootPath, REPO_GROUP_FILE_NAME))).toBe(true);
            expect(fs.existsSync(path.join(notesDir, 'keep.md'))).toBe(true);
            expect(readRepoGroup(tmpDir, ws.id)).toBeDefined();
        });

        it('returns false for unknown or non-group IDs', async () => {
            expect(await deleteRepoGroup(store, 'group-missing')).toBe(false);
            expect(await deleteRepoGroup(store, 'ws-v2-aaa')).toBe(false);
            expect((await store.getWorkspaces()).find(w => w.id === 'ws-v2-aaa')).toBeDefined();
        });
    });
    describe('claimRepoGroupOrchestrator', () => {
        it('records the first orchestrator, keeps it across updates, and refuses a second while it exists', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa'] });
            expect(await claimRepoGroupOrchestrator(tmpDir, store, ws.id, 'queue_one')).toBe('queue_one');
            expect(readRepoGroup(tmpDir, ws.id)?.orchestratorProcessId).toBe('queue_one');

            await updateRepoGroup(tmpDir, store, ws.id, { name: 'Renamed' });
            expect(readRepoGroup(tmpDir, ws.id)?.orchestratorProcessId).toBe('queue_one');

            await store.addProcess({ id: 'queue_one', type: 'chat', promptPreview: 'p', fullPrompt: 'p', status: 'completed', startTime: new Date(), metadata: { type: 'chat', workspaceId: ws.id } } as any);
            expect(await claimRepoGroupOrchestrator(tmpDir, store, ws.id, 'queue_two')).toBe('queue_one');
        });

        it('replaces an orchestrator whose chat is gone', async () => {
            const ws = await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa'] });
            await claimRepoGroupOrchestrator(tmpDir, store, ws.id, 'queue_gone');
            expect(await claimRepoGroupOrchestrator(tmpDir, store, ws.id, 'queue_new')).toBe('queue_new');
        });
    });
});
