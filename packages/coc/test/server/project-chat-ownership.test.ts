/**
 * Project chat ownership: member repos' chats move into the project that owns
 * the repo, in place, and move back when that no longer holds.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createRepoGroup, deleteRepoGroup, updateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import {
    createProjectChatReconciler,
    MIGRATED_FROM_KEY,
    projectChatOwners,
    reconcileProjectChats,
} from '../../src/server/workspaces/project-chat-ownership';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { ChatPadStore } from '../../src/server/pad/pad-store';
import { CHAT_SIDENOTES_DIR_NAME, sidenoteFileName } from '../../src/server/processes/chat-sidenotes/chat-sidenotes-manager';
import { getRepoDataPath } from '../../src/server/paths';

describe('project chat ownership', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let canvasStore: CanvasStore;
    let projectId: string;

    async function registerRepo(id: string): Promise<string> {
        const rootPath = path.join(tmpDir, 'checkouts', id);
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id, name: id, rootPath });
        return rootPath;
    }

    async function addChat(id: string, workspaceId: string, extra: Partial<AIProcess> = {}): Promise<void> {
        await store.addProcess({
            id,
            type: 'clarification',
            promptPreview: id,
            fullPrompt: id,
            status: 'completed',
            startTime: new Date('2026-12-01T00:00:00Z'),
            endTime: new Date('2026-12-01T00:01:00Z'),
            workingDirectory: path.join(tmpDir, 'checkouts', workspaceId),
            metadata: { type: 'chat', workspaceId },
            ...extra,
        } as AIProcess);
    }

    async function owner(id: string): Promise<{ workspaceId: string; workingDirectory?: string; from?: string }> {
        const proc = await store.getProcess(id);
        const row = store.getDatabase().prepare('SELECT workspace_id FROM processes WHERE id = ?').get<{ workspace_id: string }>(id)!;
        expect(proc?.metadata?.workspaceId).toBe(row.workspace_id);
        return {
            workspaceId: row.workspace_id,
            workingDirectory: proc?.workingDirectory,
            ...(proc?.metadata?.[MIGRATED_FROM_KEY] ? { from: proc.metadata[MIGRATED_FROM_KEY] as string } : {}),
        };
    }

    const deps = () => ({ dataDir: tmpDir, store, canvasStore });

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-project-chats-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        canvasStore = new CanvasStore(tmpDir);
        await registerRepo('ws-v2-aaa');
        await registerRepo('ws-v2-bbb');
        await registerRepo('ws-v2-ccc');
        projectId = (await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa', 'ws-v2-bbb'] })).id;
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('owns repos that are in exactly one project', async () => {
        await createRepoGroup(tmpDir, store, { name: 'Other', members: ['ws-v2-bbb'] });
        const owners = await projectChatOwners(tmpDir, store);
        expect([...owners]).toEqual([['ws-v2-aaa', projectId]]);
    });

    it('moves idle member chats into the project in place and leaves the rest', async () => {
        await addChat('queue_idle', 'ws-v2-aaa');
        await addChat('queue_running', 'ws-v2-aaa', { status: 'running' });
        await addChat('queue_bot', 'ws-v2-aaa', { metadata: { type: 'chat', workspaceId: 'ws-v2-aaa', botControl: { owner: 'x' } } as AIProcess['metadata'] });
        await addChat('queue_outside', 'ws-v2-ccc');

        expect(await reconcileProjectChats(deps())).toEqual({ moved: 1, restored: 0 });
        expect(await owner('queue_idle')).toEqual({ workspaceId: projectId, workingDirectory: path.join(tmpDir, 'checkouts', 'ws-v2-aaa'), from: 'ws-v2-aaa' });
        expect((await owner('queue_running')).workspaceId).toBe('ws-v2-aaa');
        expect((await owner('queue_bot')).workspaceId).toBe('ws-v2-aaa');
        expect((await owner('queue_outside')).workspaceId).toBe('ws-v2-ccc');

        // Idempotent; the running chat moves once it stops.
        expect(await reconcileProjectChats(deps())).toEqual({ moved: 0, restored: 0 });
        await store.updateProcess('queue_running', { status: 'completed' });
        expect(await reconcileProjectChats(deps())).toEqual({ moved: 1, restored: 0 });
        expect((await owner('queue_running')).workspaceId).toBe(projectId);
    });

    it('carries the chat pad, side notes, artifacts and wake-ups with the chat', async () => {
        await addChat('queue_a', 'ws-v2-aaa');
        const pads = new ChatPadStore(store.getDatabase(), tmpDir);
        pads.setValue('ws-v2-aaa', 'queue_a', 'goal', 'remember this');
        const notesDir = getRepoDataPath(tmpDir, 'ws-v2-aaa', CHAT_SIDENOTES_DIR_NAME);
        fs.mkdirSync(notesDir, { recursive: true });
        fs.writeFileSync(path.join(notesDir, sidenoteFileName('queue_a')), '[]');
        const artifact = canvasStore.createCanvas({ workspaceId: 'ws-v2-aaa', type: 'markdown', title: 'Notes', content: '# hi', processId: 'queue_a' } as never);
        const other = canvasStore.createCanvas({ workspaceId: 'ws-v2-aaa', type: 'markdown', title: 'Keep', content: '# keep', processId: 'queue_x' } as never);
        store.getDatabase().prepare(
            `INSERT INTO wakeups (id, process_id, workspace_id, status, fires_at, created_at, prompt) VALUES ('w1', 'queue_a', 'ws-v2-aaa', 'pending', '2026-12-20T00:00:00Z', '2026-12-01T00:00:00Z', 'ping')`,
        ).run();

        await reconcileProjectChats(deps());

        expect(JSON.stringify(pads.getPad(projectId, 'queue_a'))).toContain('remember this');
        expect(JSON.stringify(pads.getPad('ws-v2-aaa', 'queue_a'))).not.toContain('remember this');
        expect(fs.existsSync(path.join(getRepoDataPath(tmpDir, projectId, CHAT_SIDENOTES_DIR_NAME), sidenoteFileName('queue_a')))).toBe(true);
        expect(canvasStore.listArtifacts(projectId, { processId: 'queue_a' }).map(d => d.id)).toEqual([artifact.id]);
        expect(canvasStore.listArtifacts(projectId, { processId: 'queue_a' })[0].workspaceId).toBe(projectId);
        expect(canvasStore.listArtifacts('ws-v2-aaa').map(d => d.id)).toEqual([other.id]);
        const wakeup = store.getDatabase().prepare("SELECT workspace_id FROM wakeups WHERE id = 'w1'").get<{ workspace_id: string }>();
        expect(wakeup?.workspace_id).toBe(projectId);
    });

    it('moves chats back when the project turns it off, drops the repo, or is deleted', async () => {
        await addChat('queue_a', 'ws-v2-aaa');
        await addChat('queue_b', 'ws-v2-bbb');
        await addChat('queue_own', projectId, { metadata: { type: 'chat', workspaceId: projectId } as AIProcess['metadata'] });
        await reconcileProjectChats(deps());
        expect((await owner('queue_a')).workspaceId).toBe(projectId);

        await updateRepoGroup(tmpDir, store, projectId, { members: ['ws-v2-bbb'] });
        expect(await reconcileProjectChats(deps())).toEqual({ moved: 0, restored: 1 });
        expect(await owner('queue_a')).toEqual({ workspaceId: 'ws-v2-aaa', workingDirectory: path.join(tmpDir, 'checkouts', 'ws-v2-aaa') });

        await updateRepoGroup(tmpDir, store, projectId, { memberChatsInRepos: true });
        expect(await reconcileProjectChats(deps())).toEqual({ moved: 0, restored: 1 });
        expect((await owner('queue_b')).workspaceId).toBe('ws-v2-bbb');

        await updateRepoGroup(tmpDir, store, projectId, { memberChatsInRepos: false });
        await reconcileProjectChats(deps());
        expect((await owner('queue_b')).workspaceId).toBe(projectId);
        await deleteRepoGroup(store, projectId);
        expect(await reconcileProjectChats(deps())).toEqual({ moved: 0, restored: 1 });
        expect((await owner('queue_b')).workspaceId).toBe('ws-v2-bbb');
        // The project's own chat is never touched.
        expect((await owner('queue_own')).workspaceId).toBe(projectId);
    });

    it('runs one pass at a time and coalesces calls made during it', async () => {
        await addChat('queue_a', 'ws-v2-aaa');
        const messages: string[] = [];
        const reconcile = createProjectChatReconciler({ ...deps(), log: m => messages.push(m) });
        await Promise.all([reconcile(), reconcile(), reconcile()]);
        expect(messages.filter(m => m.includes('moved 1'))).toHaveLength(1);
        expect((await owner('queue_a')).workspaceId).toBe(projectId);
    });
});
