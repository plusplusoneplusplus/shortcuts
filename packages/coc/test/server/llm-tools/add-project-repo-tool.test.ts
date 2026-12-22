/**
 * `add_project_repo`: adds what is already registered, and for anything new
 * posts an approval card; what the card showed is added over the real project membership path
 * (`registerRepoGroupRoutes`) with an in-memory store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { applyProjectAccess, type ProjectAccessApproval } from '../../../src/server/workspaces/project-access';
import type { AskUserSSEPayload } from '../../../src/server/llm-tools/ask-user-tool';
import { createAddProjectRepoTool } from '../../../src/server/llm-tools/add-project-repo-tool';
import { registerRepoGroupRoutes, type RepoGroupMembership } from '../../../src/server/workspaces/repo-group-handler';
import { createRepoGroup, readRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { createWorkspaceDirectory } from '../../../src/server/servers/workspace-directory';
import type { Route } from '../../../src/server/types';

describe('add_project_repo', () => {
    let dataDir: string;
    let store: SqliteProcessStore;
    let membership: RepoGroupMembership;
    let events: Array<{ workspaceId: string; action: string }>;
    let projectsChanged: number;
    let project: WorkspaceInfo;
    let other: WorkspaceInfo;
    let cards: AskUserSSEPayload[];
    let folders: string;
    let interactive: boolean;

    async function register(id: string, name: string): Promise<WorkspaceInfo> {
        const ws = { id, name, rootPath: path.join(dataDir, 'checkouts', id) };
        fs.mkdirSync(ws.rootPath, { recursive: true });
        await store.registerWorkspace(ws);
        return ws;
    }

    function call(args: unknown, projectId = project.id) {
        const tool = createAddProjectRepoTool({
            projectId, dataDir, store, directory: createWorkspaceDirectory({ store }), membership, processId: 'orch',
            askUser: {
                emitQuestions: async (payloads, control) => {
                    expect(control).toBeUndefined();
                    cards.push(...payloads);
                    await store.updateProcess('orch', { pendingAskUser: cards.map(card => ({ ...card, detached: true })) });
                },
                computeTurnIndex: () => 3,
                isInteractive: () => interactive,
            },
        });
        return tool.handler(args as never, {} as never) as Promise<any>;
    }

    const members = () => readRepoGroup(dataDir, project.id)!.members;
    const allow = (card: AskUserSSEPayload) => applyProjectAccess(membership, card.approval as ProjectAccessApproval);

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'add-project-repo-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await register('repo-a', 'alpha');
        await register('repo-b', 'beta');
        events = [];
        cards = [];
        interactive = true;
        folders = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'add-project-folder-')));
        await store.addProcess({ id: 'orch', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'p', fullPrompt: 'p' });
        projectsChanged = 0;
        const routes: Route[] = [];
        membership = registerRepoGroupRoutes(routes, store, dataDir, {
            getWsServer: () => ({ broadcastProcessEvent: (event: any) => { events.push(event); } }),
            onProjectsChanged: () => { projectsChanged++; },
        });
        project = await createRepoGroup(dataDir, store, { name: 'Main', members: ['repo-a'] });
        other = await createRepoGroup(dataDir, store, { name: 'Other', members: ['repo-a'] });
    });

    afterEach(() => {
        store.close?.();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(folders, { recursive: true, force: true });
    });

    it('adds a registered repo right away, also when nobody can answer', async () => {
        interactive = false;
        expect(await call({ workspaceId: 'BETA', readOnly: true, description: '  Shared API  ' })).toEqual({
            status: 'added', added: { name: 'beta', location: path.join(dataDir, 'checkouts', 'repo-b'), readOnly: true },
        });
        expect(cards).toEqual([]);
        const file = readRepoGroup(dataDir, project.id)!;
        expect(file.members).toEqual(['repo-a', 'repo-b']);
        expect(file.readOnlyMembers).toEqual(['repo-b']);
        expect(file.descriptions).toEqual({ 'repo-b': 'Shared API' });
        expect(events).toEqual([expect.objectContaining({ type: 'workspace-topology-changed', workspaceId: project.id, action: 'updated' })]);
        expect(projectsChanged).toBe(1);
    });

    it('adds a registered folder by path and a registered repo by URL right away', async () => {
        const clone = path.join(folders, 'clone');
        fs.mkdirSync(clone);
        await store.registerWorkspace({ id: 'repo-c', name: 'gamma', rootPath: clone });
        await store.registerWorkspace({ id: 'repo-d', name: 'delta', rootPath: path.join(folders, 'd'), remoteUrl: 'git@github.com:acme/delta.git' });
        expect(await call({ path: clone })).toMatchObject({ status: 'added', added: { name: 'gamma' } });
        expect(members()).toEqual(['repo-a', 'repo-c']);
        expect(await call({ url: 'https://github.com/acme/delta' })).toMatchObject({ status: 'added', added: { name: 'acme/delta' } });
        expect(readRepoGroup(dataDir, project.id)!.remoteRepos).toEqual([{ url: 'https://github.com/acme/delta' }]);
        expect(cards).toEqual([]);
    });

    it('asks before adding a new repo by URL', async () => {
        const result = await call({ url: 'https://github.com/acme/app', branch: 'dev', description: ' The app ' });
        expect(result).toMatchObject({ status: 'posted', batchId: cards[0].batchId, questionIds: [cards[0].questionId] });
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({
            type: 'select', turnIndex: 3, batchSize: 1,
            options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: "Don't Allow" }],
            approval: {
                kind: 'project-access', projectId: project.id, projectName: 'Main', item: 'github', name: 'acme/app',
                location: 'https://github.com/acme/app', branch: 'dev', readOnly: false, note: 'The app',
            },
        });
        expect(cards[0].question).toContain('Add the repository acme/app to Main?');
        expect(cards[0].question).toContain('(read and write)');
        expect(cards[0].approval).not.toHaveProperty('machine');
        expect(readRepoGroup(dataDir, project.id)!.remoteRepos ?? []).toEqual([]);
        expect(events).toEqual([]);

        await allow(cards[0]);
        expect(readRepoGroup(dataDir, project.id)!.remoteRepos).toEqual([{ url: 'https://github.com/acme/app', branch: 'dev', note: 'The app' }]);
        expect(events).toEqual([expect.objectContaining({ workspaceId: project.id, action: 'updated' })]);
        expect(projectsChanged).toBe(1);
        expect(await call({ url: 'git@github.com:Acme/App.git' })).toEqual({ error: 'Acme/App is already in this project' });
    });

    it('registers a new folder only once it is allowed', async () => {
        const notes = path.join(folders, 'design-notes');
        fs.mkdirSync(notes);
        await call({ path: notes });
        expect(cards[0].approval).toMatchObject({ item: 'folder', name: 'design-notes', location: notes, machine: os.hostname() });
        expect((await store.getWorkspaces()).some(ws => ws.rootPath === notes)).toBe(false);
        await allow(cards[0]);
        const added = (await store.getWorkspaces()).find(ws => ws.rootPath === notes)!;
        expect(added.name).toBe('design-notes');
        expect(members()).toEqual(['repo-a', added.id]);
        expect(events.map(e => [e.workspaceId, e.action])).toEqual([[added.id, 'added'], [project.id, 'updated']]);
    });

    it.skipIf(process.platform === 'win32')('shows where a linked folder really leads', async () => {
        const real = path.join(folders, 'real');
        fs.mkdirSync(real);
        fs.symlinkSync(real, path.join(folders, 'innocent'));
        await call({ path: path.join(folders, 'innocent') });
        expect(cards[0].approval).toMatchObject({ name: 'real', location: real });
    });

    it('refuses folders that are missing, relative, too broad or CoC\'s own', async () => {
        fs.writeFileSync(path.join(folders, 'file.txt'), 'x');
        expect(await call({ path: path.join(folders, 'nope') })).toEqual({ error: expect.stringContaining('is not a folder') });
        expect(await call({ path: path.join(folders, 'file.txt') })).toEqual({ error: expect.stringContaining('is not a folder') });
        expect(await call({ path: 'docs' })).toEqual({ error: expect.stringContaining('full path') });
        for (const folder of ['~', path.parse(os.homedir()).root, dataDir, path.join(dataDir, 'checkouts')]) {
            expect(await call({ path: folder })).toEqual({ error: expect.stringContaining('too broad') });
        }
        expect(cards).toEqual([]);
    });

    it('does not ask twice while a card for the same thing is open', async () => {
        await call({ url: 'https://github.com/acme/app' });
        expect(await call({ url: 'https://github.com/acme/app' })).toEqual({ error: expect.stringContaining('already waiting') });
        expect(cards).toHaveLength(1);
    });

    it('refuses something new when nobody can answer', async () => {
        interactive = false;
        expect(await call({ url: 'https://github.com/acme/app' })).toEqual({ error: expect.stringContaining('nobody can answer') });
        expect(cards).toEqual([]);
        expect(members()).toEqual(['repo-a']);
    });

    it('rejects unknown, project, existing and remote repos without a card', async () => {
        expect(await call({ workspaceId: 'nope' })).toEqual({ error: expect.stringContaining("Unknown workspaceId: 'nope'") });
        for (const ref of [other.id, 'Other', project.id]) {
            expect(await call({ workspaceId: ref })).toEqual({ error: expect.stringContaining('is not a repo workspace') });
        }
        expect(await call({ workspaceId: 'alpha' })).toEqual({ error: '"alpha" is already in this project' });
        expect(await call({ workspaceId: 'remote:srv-1:ws-x' })).toEqual({ error: expect.stringContaining('on another server') });
        expect(cards).toEqual([]);
    });

    it('errors when the chat is not in a project', async () => {
        expect(await call({ workspaceId: 'repo-b' }, 'repo-a')).toEqual({ error: expect.stringContaining('not in a project') });
        expect(await call({ workspaceId: 'repo-b' }, 'group-missing')).toEqual({ error: 'Project not found' });
    });

    it('validates arguments', async () => {
        const one = { error: 'Pass exactly one of workspaceId, url or path' };
        expect(await call({})).toEqual(one);
        expect(await call({ workspaceId: 'repo-b', url: 'https://github.com/acme/app' })).toEqual(one);
        expect(await call({ workspaceId: 'repo-b', readOnly: 'yes' })).toEqual({ error: 'readOnly must be a boolean' });
        expect(await call({ url: 3 })).toEqual({ error: 'url must be a string' });
        expect(await call({ workspaceId: 'repo-b', branch: 'dev' })).toEqual({ error: 'branch goes with url only' });
        expect(await call({ workspaceId: 'repo-b', description: 'x'.repeat(281) })).toEqual({ error: expect.stringContaining('exceeds 280') });
        expect(await call({ url: 'https://user:secret@github.com/acme/app' })).toEqual({ error: expect.stringContaining('Remove the user name') });
        expect(cards).toEqual([]);
    });
});
