import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { claimRepoGroupOrchestrator, createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { createProjectOrchestratorLookup, projectOrchestratorContext } from '../../../src/server/messaging/project-orchestrator';

describe('project orchestrator for phone chats', () => {
    let dir: string;
    let store: SqliteProcessStore;
    let groupId: string;

    const addProcess = async (id: string, workspaceId: string, status: AIProcess['status'] = 'completed') => {
        await store.addProcess({
            id, type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status, startTime: new Date(),
            metadata: { type: 'chat', workspaceId },
        } as AIProcess);
    };

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-phone-orch-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        const rootPath = path.join(dir, 'checkout');
        fs.mkdirSync(rootPath);
        await store.registerWorkspace({ id: 'ws-v2-aaa', name: 'Repo A', rootPath });
        groupId = (await createRepoGroup(dir, store, { name: 'Team', members: ['ws-v2-aaa'] })).id;
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('finds the live orchestrator of a project', async () => {
        await addProcess('orch-1', groupId);
        await claimRepoGroupOrchestrator(dir, store, groupId, 'orch-1');
        const lookup = createProjectOrchestratorLookup(dir, store);
        expect(await lookup(groupId)).toBe('orch-1');
    });

    it('finds nothing for plain repos, projects without one, or a failed orchestrator', async () => {
        const lookup = createProjectOrchestratorLookup(dir, store);
        expect(await lookup('ws-v2-aaa')).toBeUndefined();
        expect(await lookup(groupId)).toBeUndefined();
        await claimRepoGroupOrchestrator(dir, store, groupId, 'missing');
        expect(await lookup(groupId)).toBeUndefined();
        await addProcess('orch-failed', groupId, 'failed');
        await claimRepoGroupOrchestrator(dir, store, groupId, 'orch-failed');
        expect(await lookup(groupId)).toBeUndefined();
    });

    it('counts a queued first turn as the live orchestrator', async () => {
        await claimRepoGroupOrchestrator(dir, store, groupId, 'queue_t1');
        const tasks: Record<string, unknown> = { t1: { id: 't1', repoId: groupId, status: 'queued' } };
        const lookup = createProjectOrchestratorLookup(dir, store, { getTask: (id: string) => tasks[id] as any });
        expect(await lookup(groupId)).toBe('queue_t1');
        tasks.t1 = { id: 't1', repoId: groupId, status: 'cancelled' };
        expect(await lookup(groupId)).toBeUndefined();
    });

    it('asks new project chats without a mode prefix to become the orchestrator', () => {
        expect(projectOrchestratorContext('group-team', undefined)).toEqual({ orchestrator: true });
        expect(projectOrchestratorContext('group-team', 'autopilot')).toBeUndefined();
        expect(projectOrchestratorContext('ws-v2-aaa', undefined)).toBeUndefined();
    });
});
