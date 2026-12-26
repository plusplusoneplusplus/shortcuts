/**
 * ProjectService projects (repo groups): CreateProject with per-repo notes,
 * UpdateProject's repos / sandbox_setup / thread_marks / pinned_threads /
 * adopted_at / member_chats_in_repos semantics, ListRepos access, DeleteProject,
 * FileService search on a project root, the ChatService project feed and
 * GitService Pull all.
 * Every check makes its own repos and project and deletes them again.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChatService, FileService, GitService, ProjectService, RootKind } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap, uniqueLabel } from './helpers';

describe.each(conformanceTargets())('ProjectService projects ($name)', (factory) => {
    const test = itUnlessGap(factory, 'projects');
    let t: ConformanceTarget;
    let dir: string;
    beforeAll(async () => {
        t = await factory.start();
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-project-')));
    });
    afterAll(async () => {
        await t?.close();
        if (dir) {fs.rmSync(dir, { recursive: true, force: true });}
    });

    const client = () => t.client(ProjectService);

    async function withProject(run: (projectId: string, repoIds: [string, string]) => Promise<void>) {
        const ids: string[] = [];
        for (const name of ['a', 'b']) {
            const folder = path.join(dir, uniqueLabel(name));
            fs.mkdirSync(folder);
            ids.push((await client().createRepo({ rootPath: folder, name: uniqueLabel(`conformance-${name}`) })).repo!.id);
        }
        const [a, b] = ids as [string, string];
        const { project } = await client().createProject({
            name: uniqueLabel('conformance-project'),
            repoIds: [a, b],
            repos: [{ id: b, description: 'Docs', readOnly: true }],
        });
        try {
            await run(project!.id, [a, b]);
        } finally {
            await client().deleteProject({ id: project!.id }).catch(() => undefined);
            for (const id of ids) {await client().deleteRepo({ id }).catch(() => undefined);}
        }
    }

    test('creates a project with per-repo notes and read-only flags', async () => {
        await withProject(async (id, [a, b]) => {
            const { project } = await client().getProject({ id });
            expect(project!.repos.map(r => [r.id, r.description ?? '', r.readOnly ?? false])).toEqual([[a, '', false], [b, 'Docs', true]]);
        });
    });

    test('keeps notes and flags a repos update leaves unset, and clears an empty note', async () => {
        await withProject(async (id, [a, b]) => {
            const { project } = await client().updateProject({ project: { id, repos: [{ id: a, description: 'App' }, { id: b, description: '' }] }, updateMask: { paths: ['repos'] } });
            expect(project!.repos.map(r => [r.id, r.description ?? '', r.readOnly ?? false])).toEqual([[a, 'App', false], [b, '', true]]);
        });
    });

    test('merges sandbox setup and removes an empty entry', async () => {
        await withProject(async (id, [a, b]) => {
            await client().updateProject({ project: { id, sandboxSetup: { [a]: { command: 'npm ci' }, [b]: { copy: ['.env*'] } } }, updateMask: { paths: ['sandbox_setup'] } });
            const { project } = await client().updateProject({ project: { id, sandboxSetup: { [b]: {} } }, updateMask: { paths: ['sandbox_setup'] } });
            expect(Object.keys(project!.sandboxSetup)).toEqual([a]);
            expect(project!.sandboxSetup[a]?.command).toBe('npm ci');
        });
    });

    test('stamps adopted_at once and marks threads with the server time', async () => {
        await withProject(async (id) => {
            const adopted = (await client().updateProject({ project: { id }, updateMask: { paths: ['adopted_at'] } })).project!;
            expect(adopted.adoptedAt).toBeDefined();
            const marked = (await client().updateProject({ project: { id, threadMarks: { 'chat-x': { resolved: true } } }, updateMask: { paths: ['thread_marks'] } })).project!;
            expect(marked.adoptedAt).toEqual(adopted.adoptedAt);
            expect(marked.threadMarks['chat-x']?.resolved).toBe(true);
            expect(marked.threadMarks['chat-x']?.markedAt).toBeDefined();
        });
    });

    test('pins and unpins sandbox threads with pinned_threads, keeping a first pin time', async () => {
        await withProject(async (id) => {
            const pin = { pinnedAt: { seconds: 1n, nanos: 0 } };
            const pinned = (await client().updateProject({ project: { id, pinnedThreads: { 'sandbox:l1': pin, 'sandbox:l1:c2': pin } }, updateMask: { paths: ['pinned_threads'] } })).project!;
            expect(Object.keys(pinned.pinnedThreads).sort()).toEqual(['sandbox:l1', 'sandbox:l1:c2']);
            const first = pinned.pinnedThreads['sandbox:l1']?.pinnedAt;
            // The server stamps its own time, not the one sent.
            expect(first?.seconds).not.toBe(1n);
            const next = (await client().updateProject({ project: { id, pinnedThreads: { 'sandbox:l1': pin, 'sandbox:l1:c2': {} } }, updateMask: { paths: ['pinned_threads'] } })).project!;
            expect(Object.keys(next.pinnedThreads)).toEqual(['sandbox:l1']);
            expect(next.pinnedThreads['sandbox:l1']?.pinnedAt).toEqual(first);
            const read = (await client().getProject({ id })).project!;
            expect(Object.keys(read.pinnedThreads)).toEqual(['sandbox:l1']);
        });
    });

    test('saves member_chats_in_repos', async () => {
        await withProject(async (id) => {
            const { project } = await client().updateProject({ project: { id, memberChatsInRepos: true }, updateMask: { paths: ['member_chats_in_repos'] } });
            expect(project!.memberChatsInRepos).toBe(true);
        });
    });

    test('rejects create-time repo notes for repos outside repo_ids', async () => {
        await expectCode(client().createProject({ name: uniqueLabel('x'), repoIds: [], repos: [{ id: 'not-listed' }] }), Code.InvalidArgument);
    });

    test('answers the access snapshot and not_found for an unknown project', async () => {
        const access = await client().listRepos({ access: true });
        expect(typeof access.exclusiveWriter).toBe('boolean');
        if (!access.exclusiveWriter) {expect(access.repos.every(r => !r.access)).toBe(true);}
        await expectCode(client().listRepos({ access: true, accessProjectId: uniqueLabel('group-missing') }), Code.NotFound);
    });
    itUnlessGap(factory, 'projects', 'files')('searches a project root across its member repos', async () => {
        const files = t.client(FileService);
        const root = (id: string) => ({ kind: RootKind.PROJECT, id, name: '' });
        await expectCode(files.searchFiles({ root: root(uniqueLabel('no-such-project')), query: 'a' }), Code.NotFound);
        await withProject(async (id) => {
            await expectCode(files.searchFiles({ root: root(id), query: '' }), Code.InvalidArgument);
            const names = await files.searchFiles({ root: root(id), query: 'readme' });
            expect(names.project?.memberCount).toBe(2);
            expect(names.results.every(r => r.repoId !== '')).toBe(true);
            const text = await files.searchFiles({ root: root(id), query: 'needle', content: true, limit: 10 });
            expect(text.project?.memberCount).toBe(2);
            expect(text.project?.limit).toBe(10);
        });
    });
    test('lists a project feed of its own and its repos\' chats, checking filters and cursors', async () => {
        const chats = t.client(ChatService);
        const feed = (projectId: string, extra: Record<string, unknown> = {}) => chats.listChats({ projectId, projectFeed: {}, ...extra });
        await expectCode(feed(''), Code.InvalidArgument);
        await expectCode(feed(uniqueLabel('no-such-project')), Code.NotFound);
        await withProject(async (id, [a, b]) => {
            const res = await feed(id);
            expect(res.projectFeed?.sources.map(src => src.repoId)).toEqual([id, a, b]);
            expect(res.projectFeed?.counts?.partial).toBe(false);
            await expectCode(feed(id, { projectFeed: { statuses: ['nope'] } }), Code.InvalidArgument);
            await expectCode(feed(id, { projectFeed: { archived: 'nope' } }), Code.InvalidArgument);
        });
    });

    test('pulls every member of a project and answers not_found for an unknown one', async () => {
        const git = t.client(GitService);
        await expectCode(git.run({ repoId: '', op: { case: 'pullAll', value: {} } }), Code.InvalidArgument);
        await expectCode(git.run({ repoId: uniqueLabel('no-such-project'), op: { case: 'pullAll', value: {} } }), Code.NotFound);
        await withProject(async (id, [a, b]) => {
            const res = await git.run({ repoId: id, op: { case: 'pullAll', value: {} } });
            expect(res.memberPulls.map(m => m.repoId)).toEqual([a, b]);
            expect(res.memberPulls.every(m => m.outcome !== '')).toBe(true);
        });
    });
});
