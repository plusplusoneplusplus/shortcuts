import { describe, expect, it, vi } from 'vitest';
import { ActiveWorkspaceTracker } from '../../src/server/dashboard/active-workspace-tracker';
import { gitInfoCache } from '../../src/server/git/git-info-cache';
import { disposeLanguageServersForWorkspace } from '../../src/server/language-servers/active';
import type { ProjectServiceDeps } from '../../src/server/rpc/project-service';
import { projectFrontRegistration, type ProjectFrontDeps } from '../../src/server/workspaces/front-projects';

vi.mock('../../src/server/language-servers/active', () => ({ disposeLanguageServersForWorkspace: vi.fn(async () => undefined) }));

describe('project changes made by coc-server', () => {
    it('run the hooks a change here runs', async () => {
        const calls: unknown[] = [];
        const workspace = { id: 'group-a', name: 'A', rootPath: '/a' };
        const events = projectFrontRegistration({
            store: { getWorkspaces: async () => [workspace] },
            onProjectCreated: async ws => { await Promise.resolve(); calls.push(['created', ws]); },
            onProjectChanged: (id, action) => { calls.push([action, id]); },
            onThreadPinsChanged: id => { calls.push(['pins', id]); },
            onProjectsReordered: () => { calls.push(['order']); },
            changes: { notify: (...topics: string[]) => { calls.push(topics); } },
        } as unknown as ProjectFrontDeps).events!;
        await events['project-changed'].handle({ projectId: 'group-a', action: 'added' });
        await events['project-changed'].handle({ projectId: 'group-b', action: 'removed' });
        await events['project-pins-changed'].handle({ projectId: 'group-a' });
        await events['project-order-changed'].handle({});
        await events['chat-list-changed'].handle({});
        expect(calls).toEqual([['created', workspace], ['added', 'group-a'], ['removed', 'group-b'], ['pins', 'group-a'], ['order'], ['chats', 'projects']]);
        await expect(events['project-changed'].handle({ projectId: 'group-b', action: 'added' })).rejects.toThrow('not registered');
    });

    it('and to repos run them too, with the state kept here', async () => {
        const invalidate = vi.spyOn(gitInfoCache, 'invalidate');
        const calls: unknown[] = [];
        const repo = { id: 'ws-a', name: 'A', rootPath: '/a' };
        let repos = [repo];
        // What wraps these methods (watchers, the queue's folders, file indexes) hears of the change.
        const store = Object.fromEntries(['registerWorkspace', 'updateWorkspace', 'removeWorkspace']
            .map(method => [method, async (...args: unknown[]) => { calls.push([method, ...args]); }]));
        const events = projectFrontRegistration({
            store: { ...store, getWorkspaces: async () => repos },
            onRepoChanged: (id, action) => { calls.push([action, id]); },
        } as unknown as ProjectFrontDeps).events!;
        for (const action of ['added', 'updated', 'removed']) {
            if (action === 'removed') {repos = [];}
            await events['repo-changed'].handle({ repoId: 'ws-a', action });
        }
        expect(calls).toEqual([
            ['registerWorkspace', repo], ['added', 'ws-a'],
            ['updateWorkspace', 'ws-a', {}], ['updated', 'ws-a'],
            ['removeWorkspace', 'ws-a'], ['removed', 'ws-a'],
        ]);
        expect(invalidate.mock.calls).toEqual([['ws-a']]);
        expect(disposeLanguageServersForWorkspace).toHaveBeenCalledExactlyOnceWith('ws-a');
        invalidate.mockRestore();
    });

    it('are checked against the live settings and servers', async () => {
        const exclusiveWriter = vi.fn(() => true);
        const rules = projectFrontRegistration({ exclusiveWriter, remoteServers: { list: () => [{ id: 'mac' }] } as unknown as ProjectServiceDeps['remoteServers'] }).queries!['project-rules'];
        expect(await rules({})).toEqual({ exclusiveWriter: true, serverIds: ['mac'] });
        exclusiveWriter.mockReturnValue(false);
        expect(await rules({})).toEqual({ exclusiveWriter: false, serverIds: ['mac'] });
    });

    it('and a project\'s usage gets the threads and pull requests known here', async () => {
        const threads = vi.fn(async () => ({
            local: [{ workspaceId: 'box' }],
            servers: [{ label: 'Off', threads: [] }, { label: 'Mac', threads: [], usage: { threads: [{ chatId: 'r1', startedAt: new Date(1000) }] } }],
        }));
        const usage = { threads, pullRequests: async (ids: string[]) => Object.fromEntries(ids.map(id => [id, []])) };
        const queries = projectFrontRegistration({ usage } as unknown as ProjectFrontDeps).queries!;
        expect(await queries['project-usage-threads']({ projectId: 'group-a', days: 7 })).toEqual({
            local: [{ workspaceId: 'box' }],
            servers: [{ label: 'Off', threads: [] }, { label: 'Mac', threads: [], usage: { threads: [{ chatId: 'r1', startedAt: 1000 }] } }],
        });
        expect(threads).toHaveBeenCalledWith('group-a', 7);
        expect(await queries['project-usage-threads']({ projectId: 'group-a' })).toBeUndefined();
        expect(await queries['chat-pull-request-states']({ chatIds: ['c'] })).toEqual({ c: [] });
        expect(await queries['chat-pull-request-states']({ chatIds: 'c' })).toBeUndefined();
    });

    it('and the repos the open pages show are taken over, with each change told once', async () => {
        const activeRepos = new ActiveWorkspaceTracker();
        const heard: string[][] = [];
        activeRepos.onChange(({ activeWorkspaceIds }) => { heard.push(activeWorkspaceIds); });
        const { handle } = projectFrontRegistration({ activeRepos } as unknown as ProjectFrontDeps).events!['open-repos-changed'];
        for (const repoIds of [['ws-a'], ['ws-a'], []]) {await handle({ repoIds: JSON.stringify(repoIds) });}
        expect(heard).toEqual([['ws-a'], []]);
        expect(activeRepos.getSnapshot()).toEqual({ activeWorkspaceIds: [], clients: [] });
    });

    it('and repo lists get the git status kept here', async () => {
        const read = vi.fn(async (id: string) => {
            if (id === 'broken') {throw new Error('git');}
            return { data: { branch: 'main', dirty: true, isGitRepo: true, remoteUrl: null }, outcome: 'hit' as const, gitProcessCount: 0, gitDurationMs: 0 };
        });
        const status = projectFrontRegistration({ gitInfo: { getOrFetchWithOutcome: read } } as unknown as ProjectFrontDeps).queries!['repo-git-status'];
        expect(await status({ ids: ['ws-a', 'broken'], refresh: true, trigger: '' })).toEqual({ 'ws-a': { isGitRepo: true, branch: 'main', dirty: true }, broken: { error: true } });
        expect(read).toHaveBeenCalledWith('ws-a', true, { staleOk: true });
        expect(await status({ ids: 'ws-a' })).toBeUndefined();
        expect(await status({ ids: [1] })).toBeUndefined();
    });
});
