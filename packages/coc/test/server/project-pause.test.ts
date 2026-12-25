/** What a project's pause needs of this server: its queues, its chats' turns and the hold of a chat. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createRepoGroup, setRepoGroupPaused } from '../../src/server/workspaces/repo-group-workspace';
import { createProjectPauseOps, projectPauseFrontRegistration, type ProjectPauseDeps } from '../../src/server/workspaces/project-pause';
import { processOperationAdmission } from '../../src/server/processes/process-operation-admission';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

describe('project pause', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;
    let groupId: string;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-project-pause-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const rootPath = path.join(tmpDir, 'checkouts', 'a');
        fs.mkdirSync(rootPath, { recursive: true });
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'A', rootPath });
        groupId = (await createRepoGroup(tmpDir, store, { name: 'Proj', members: ['ws-v2-aaa'] })).id;
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function fakeDeps(): ProjectPauseDeps & { calls: string[] } {
        const calls: string[] = [];
        return {
            calls,
            dataDir: tmpDir,
            pauseQueue: async id => { calls.push(`pause ${id}`); },
            resumeQueue: async id => { calls.push(`resume ${id}`); },
            cancelChat: async id => { calls.push(`cancel ${id}`); },
            sendMessage: async (id, content) => { calls.push(`send ${id} ${content}`); },
            localThreads: async () => [{ workspaceId: 'sandbox-1' }],
            closeWarm: async id => { calls.push(`warm ${id}`); },
        };
    }

    it('re-applies queue pauses only for paused projects', async () => {
        const deps = fakeDeps();
        const ops = createProjectPauseOps(deps);
        await ops.reapply([groupId]);
        expect(deps.calls).toEqual([]);
        await setRepoGroupPaused(tmpDir, groupId, { pausedAt: '2026-12-15T06:00:00.000Z', pausedChats: [] });
        await ops.reapply([groupId]);
        expect(deps.calls).toEqual([`pause ${groupId}`, 'pause sandbox-1']);
    });

    it('gives coc-server the effects, and why one failed', async () => {
        const deps = fakeDeps();
        deps.cancelChat = async () => { throw new Error('gone'); };
        const { queries } = projectPauseFrontRegistration(deps);
        expect(await queries!['project-workspaces']({ projectId: groupId })).toEqual([groupId, 'sandbox-1']);
        expect(await queries!['project-queue']({ workspaceId: 'w', paused: true })).toEqual({ failed: null });
        expect(await queries!['project-queue']({ workspaceId: 'w', paused: false })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'stop' })).toEqual({ failed: 'gone' });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'close' })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'continue', content: 'go' })).toEqual({ failed: null });
        expect(await queries!['project-chat']({ chatId: 'a', action: 'other' })).toBeUndefined();
        expect(deps.calls).toEqual(['pause w', 'resume w', 'warm a', 'send a go']);
    });

    it('holds a chat for coc-server until it lets go', async () => {
        const hold = projectPauseFrontRegistration({ ...fakeDeps(), hasActiveTask: () => true }).streams!['chat-hold'];
        const lines: unknown[] = [];
        const release = hold({ chatId: 'held' }, line => lines.push(line))!;
        await vi.waitFor(() => expect(lines).toEqual([{ active: true }]));
        const next = vi.fn(async () => undefined);
        const later = processOperationAdmission.runExclusive('held', next);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(next).not.toHaveBeenCalled();
        release();
        await later;
        expect(next).toHaveBeenCalledOnce();
    });
});
