/**
 * Project context: folders and repos (GitHub, Azure DevOps, git URL) as one
 * typed list, repos added by URL with no checkout, and CoC-managed clones
 * made on first use.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRepoGroup, mutateRepoGroup, readRepoGroup, updateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import {
    addProjectRepos,
    listProjectContext,
    parseContextRepoUrl,
    removeProjectContextItem,
    setProjectContextPin,
    updateProjectContextItem,
} from '@plusplusoneplusplus/coc-native';
import { ProjectRepoClones, getProjectRepoClones, resetProjectRepoClonesForTests } from '../../src/server/workspaces/project-repo-clones';
import { resolveRepoGroupChatContext } from '../../src/server/workspaces/repo-group-chat-context';
import { createMockProcessStore, type MockProcessStore } from './helpers/mock-process-store';

const GH = 'https://github.com/acme/app.git';
const ADO = 'https://dev.azure.com/contoso/Platform/_git/billing-api';

describe('parseContextRepoUrl', () => {
    it('reads GitHub URLs in every form as one repo', () => {
        const https = parseContextRepoUrl(GH);
        expect(https).toMatchObject({ kind: 'github', name: 'acme/app', webUrl: 'https://github.com/acme/app', key: 'github.com/acme/app' });
        expect(parseContextRepoUrl('git@github.com:Acme/App.git').key).toBe(https.key);
    });

    it('folds Azure DevOps https, user@, visualstudio.com and ssh forms together', () => {
        const repo = parseContextRepoUrl(ADO);
        expect(repo).toMatchObject({
            kind: 'ado', name: 'contoso/Platform/billing-api',
            webUrl: 'https://dev.azure.com/contoso/Platform/_git/billing-api',
        });
        for (const url of [
            'https://contoso@dev.azure.com/contoso/Platform/_git/billing-api',
            'https://contoso.visualstudio.com/Platform/_git/billing-api',
            'git@ssh.dev.azure.com:v3/contoso/Platform/billing-api',
        ]) {
            expect(parseContextRepoUrl(url).key).toBe(repo.key);
        }
    });

    it('treats other hosts as plain git and refuses local paths and odd Azure DevOps paths', () => {
        expect(parseContextRepoUrl('https://git.example.test/team/tool.git')).toMatchObject({ kind: 'git', name: 'team/tool' });
        expect(() => parseContextRepoUrl('/home/me/repo')).toThrow(/local paths/);
        expect(() => parseContextRepoUrl('https://dev.azure.com/contoso/billing-api')).toThrow(/Azure DevOps/);
        expect(() => parseContextRepoUrl('https://github.com/acme')).toThrow(/owner\/repo/);
        expect(() => parseContextRepoUrl('https://github.com/acme/app/tree/main')).toThrow(/owner\/repo/);
    });
});

describe('project context', () => {
    let tmp: string;
    let dataDir: string;
    let store: MockProcessStore;
    let groupId: string;
    let notesRoot: string;
    let ownAppRoot: string;
    let clone: ReturnType<typeof vi.fn>;
    let clones: ProjectRepoClones;

    beforeEach(async () => {
        resetProjectRepoClonesForTests();
        tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-context-')));
        dataDir = path.join(tmp, 'data');
        store = createMockProcessStore();
        notesRoot = path.join(tmp, 'notes');
        ownAppRoot = path.join(tmp, 'src', 'app');
        fs.mkdirSync(notesRoot, { recursive: true });
        fs.mkdirSync(ownAppRoot, { recursive: true });
        await store.registerWorkspace({ id: 'ws-notes', name: 'notes', rootPath: notesRoot });
        groupId = (await createRepoGroup(dataDir, store, { name: 'Shop', members: ['ws-notes'] })).id;
        clone = vi.fn(async (args: string[]) => { fs.mkdirSync(path.join(args[args.length - 1], '.git'), { recursive: true }); });
        clones = getProjectRepoClones(dataDir, store, { clone, authHeader: async () => undefined, hostname: () => 'test-host' });
    });

    afterEach(() => {
        resetProjectRepoClonesForTests();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('lists a member with no remote as a folder on this computer, and a repo added by URL as not cloned', async () => {
        const items = await addProjectRepos(dataDir, store, groupId, [{ url: ADO, branch: 'develop', readOnly: true, note: 'billing' }]);
        expect(items).toEqual([
            expect.objectContaining({ id: 'ws-notes', kind: 'folder', name: 'notes', rootPath: notesRoot, checkout: 'own', machine: os.hostname() }),
            expect.objectContaining({
                id: `repo:${parseContextRepoUrl(ADO).key}`, kind: 'ado', name: 'contoso/Platform/billing-api', url: ADO,
                branch: 'develop', readOnly: true, note: 'billing', checkout: 'none',
            }),
        ]);
        expect(readRepoGroup(dataDir, groupId)?.members).toEqual(['ws-notes']);
    });

    it('pins files from a folder, from an unlinked repo, and keeps a repo\'s pins when it links', async () => {
        fs.mkdirSync(path.join(notesRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(notesRoot, 'docs', 'plan.md'), '# plan');
        expect(await setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'docs/plan.md', true)).toBe(true);
        await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'docs/missing.md', true)).rejects.toThrow(/not a file/);
        await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', '../escape.md', true)).rejects.toThrow(/file path/);
        expect(await setProjectContextPin(dataDir, store, groupId, 'nope', 'a.md', true)).toBe(false);

        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const repoId = `repo:${parseContextRepoUrl(GH).key}`;
        // No checkout here yet: the path is taken as given.
        expect(await setProjectContextPin(dataDir, store, groupId, repoId, 'README.md', true)).toBe(true);
        let items = (await listProjectContext(dataDir, store, groupId))!;
        expect(items.map(i => i.pinnedFiles)).toEqual([['docs/plan.md'], ['README.md']]);
        let context = await resolveRepoGroupChatContext(store as never, dataDir, groupId);
        expect(context?.promptBlock).toContain(`Pinned repo files (the user pinned these for every chat; read them before you start):\n- ${path.join(notesRoot, 'docs', 'plan.md')}`);

        // The chat cloned the repo (linking it); its pin follows and is named by absolute path.
        items = (await listProjectContext(dataDir, store, groupId))!;
        const linked = items.find(i => i.url === GH)!;
        expect(linked).toMatchObject({ checkout: 'managed', pinnedFiles: ['README.md'] });
        context = await resolveRepoGroupChatContext(store as never, dataDir, groupId);
        expect(context?.promptBlock).toContain(`- ${path.join(linked.rootPath!, 'README.md')}`);

        expect(await setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'docs/plan.md', false)).toBe(true);
        await removeProjectContextItem(dataDir, groupId, linked.id, await store.getWorkspaces());
        expect(readRepoGroup(dataDir, groupId)?.repoPins).toBeUndefined();
    });

    it('pins a file once whatever spelling names it, and refuses absolute paths and links out of the repo', async () => {
        fs.mkdirSync(path.join(notesRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(notesRoot, 'docs', 'plan.md'), '# plan');
        const outsideFile = path.join(tmp, 'outside.txt');
        fs.writeFileSync(outsideFile, 'x');
        let linked = true;
        try {
            fs.symlinkSync(path.join(notesRoot, 'docs', 'plan.md'), path.join(notesRoot, 'alias.md'));
            fs.symlinkSync(outsideFile, path.join(notesRoot, 'escape.md'));
        } catch {
            linked = false; // Windows without symlink rights
        }
        await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', '/etc/hosts', true)).rejects.toThrow(/not an absolute path/);
        await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'C:\\x.md', true)).rejects.toThrow(/not an absolute path/);
        await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'docs', true)).rejects.toThrow(/not a file in notes/);
        expect(await setProjectContextPin(dataDir, store, groupId, 'ws-notes', './docs//plan.md', true)).toBe(true);
        if (linked) {
            expect(await setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'alias.md', true)).toBe(true);
            await expect(setProjectContextPin(dataDir, store, groupId, 'ws-notes', 'escape.md', true)).rejects.toThrow('escape.md is outside notes');
        }
        const [notes] = (await listProjectContext(dataDir, store, groupId))!;
        expect(notes.pinnedFiles).toEqual(['docs/plan.md']);
    });

    it('skips a repo already in the project, in any URL form', async () => {
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        await addProjectRepos(dataDir, store, groupId, [{ url: 'git@github.com:acme/app.git' }, { url: GH }]);
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: GH }]);
    });

    it('links a repo to the user\'s own registered clone straight away', async () => {
        await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: ownAppRoot, remoteUrl: 'git@github.com:acme/app.git' });
        const items = await addProjectRepos(dataDir, store, groupId, [{ url: GH, readOnly: true, note: 'the app' }]);
        const group = readRepoGroup(dataDir, groupId)!;
        expect(group.members).toEqual(['ws-notes', 'ws-app']);
        expect(group.readOnlyMembers).toEqual(['ws-app']);
        expect(group.descriptions).toEqual({ 'ws-app': 'the app' });
        expect(group.remoteRepos).toEqual([{ url: GH, workspaceId: 'ws-app' }]);
        expect(items?.[1]).toMatchObject({ id: 'ws-app', kind: 'github', name: 'acme/app', rootPath: ownAppRoot, readOnly: true, note: 'the app', checkout: 'own' });
    });

    it('shows a member with a GitHub remote as a GitHub repo', async () => {
        await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: ownAppRoot, remoteUrl: GH });
        await updateRepoGroup(dataDir, store, groupId, { members: ['ws-notes', 'ws-app'] });
        const items = await listProjectContext(dataDir, store, groupId);
        expect(items?.[1]).toMatchObject({ id: 'ws-app', kind: 'github', url: GH, webUrl: 'https://github.com/acme/app', checkout: 'own' });
    });

    it('changes branch, read-only and note on a repo with no checkout and on a member', async () => {
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const repoId = `repo:${parseContextRepoUrl(GH).key}`;
        expect(await updateProjectContextItem(dataDir, groupId, repoId, { branch: 'release', readOnly: true, note: 'n' })).toBe(true);
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: GH, branch: 'release', readOnly: true, note: 'n' }]);
        await updateProjectContextItem(dataDir, groupId, repoId, { branch: null, readOnly: false, note: '' });
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: GH }]);

        expect(await updateProjectContextItem(dataDir, groupId, 'ws-notes', { readOnly: true, note: 'docs' })).toBe(true);
        const group = readRepoGroup(dataDir, groupId)!;
        expect(group.readOnlyMembers).toEqual(['ws-notes']);
        expect(group.descriptions).toEqual({ 'ws-notes': 'docs' });
        await expect(updateProjectContextItem(dataDir, groupId, 'ws-notes', { branch: 'main' }, await store.getWorkspaces())).rejects.toThrow(/no branch/);
        await expect(updateProjectContextItem(dataDir, groupId, repoId, { branch: '--upload-pack=x' })).rejects.toThrow(/not a valid branch/);
        expect(await updateProjectContextItem(dataDir, groupId, 'ws-missing', { readOnly: true })).toBe(false);
    });

    it('keeps a member repo\'s branch on a linked entry, and sandboxes read it from there', async () => {
        await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: ownAppRoot, remoteUrl: GH });
        await updateRepoGroup(dataDir, store, groupId, { members: ['ws-notes', 'ws-app'] });
        await updateProjectContextItem(dataDir, groupId, 'ws-app', { branch: 'release' }, await store.getWorkspaces());
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: GH, branch: 'release', workspaceId: 'ws-app' }]);
    });

    it('removes a repo with no checkout, and a linked repo with its member; detaching a member drops its entry', async () => {
        await store.registerWorkspace({ id: 'ws-app', name: 'app', rootPath: ownAppRoot, remoteUrl: GH });
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }, { url: ADO }]);
        expect(await removeProjectContextItem(dataDir, groupId, `repo:${parseContextRepoUrl(ADO).key}`)).toBe(true);
        expect(await removeProjectContextItem(dataDir, groupId, 'ws-app')).toBe(true);
        let group = readRepoGroup(dataDir, groupId)!;
        expect(group.members).toEqual(['ws-notes']);
        expect(group.remoteRepos).toBeUndefined();

        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        await updateRepoGroup(dataDir, store, groupId, { members: ['ws-notes'] });
        group = readRepoGroup(dataDir, groupId)!;
        expect(group.remoteRepos).toBeUndefined();
        expect(await removeProjectContextItem(dataDir, groupId, 'nope')).toBe(false);
    });

    it('clones a repo into the managed folder on first use, registers it and links it', async () => {
        await addProjectRepos(dataDir, store, groupId, [{ url: GH, branch: 'release', readOnly: true, note: 'app' }]);
        const [first, second] = await Promise.all([clones.ensure(groupId), clones.ensure(groupId)]);
        expect(first).toEqual([]);
        expect(second).toEqual([]);
        expect(clone).toHaveBeenCalledTimes(1);
        const dest = path.join(dataDir, 'clones', 'github.com', 'acme', 'app');
        expect(dest).toBe(path.join(dataDir, 'clones', 'github.com', 'acme', 'app'));
        expect(clone.mock.calls[0][0]).toEqual(['clone', '--branch', 'release', '--', GH, dest]);

        const ws = (await store.getWorkspaces()).find(w => w.rootPath === dest)!;
        expect(ws).toMatchObject({ name: 'app', remoteUrl: GH });
        const group = readRepoGroup(dataDir, groupId)!;
        expect(group.members).toEqual(['ws-notes', ws.id]);
        expect(group.readOnlyMembers).toEqual([ws.id]);
        expect(group.descriptions).toEqual({ [ws.id]: 'app' });
        const items = await listProjectContext(dataDir, store, groupId, clones);
        expect(items?.[1]).toMatchObject({ id: ws.id, kind: 'github', checkout: 'managed', branch: 'release', readOnly: true });
    });

    it('reports a failed clone on the item and from ensure, and leaves no half folder', async () => {
        clone.mockImplementationOnce(async (args: string[]) => {
            fs.mkdirSync(path.join(args[args.length - 1], 'partial'), { recursive: true });
            throw new Error('Repository not found');
        });
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        expect(await clones.ensure(groupId)).toEqual([{ name: 'acme/app', error: 'Repository not found' }]);
        expect(fs.existsSync(path.join(dataDir, 'clones', 'github.com', 'acme', 'app'))).toBe(false);
        const items = await listProjectContext(dataDir, store, groupId, clones);
        expect(items?.[1]).toMatchObject({ checkout: 'failed', checkoutError: 'Repository not found' });
        // Retry by item id.
        await clones.cloneItem(groupId, items![1].id);
        expect((await listProjectContext(dataDir, store, groupId, clones))?.[1]).toMatchObject({ checkout: 'managed' });
    });

    it('tells listeners when a clone starts and ends', async () => {
        const heard: string[] = [];
        clones.subscribe(id => heard.push(id));
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        await clones.ensure(groupId);
        expect(heard.length).toBeGreaterThanOrEqual(2);
        expect(new Set(heard)).toEqual(new Set([groupId]));
    });

    it('refuses URLs with credentials, and drops stored ones', async () => {
        for (const url of ['https://user:secret@github.com/acme/app', 'https://token@github.com/acme/app', 'ssh://git:secret@host.example/acme/app', 'https://someone@dev.azure.com/contoso/Platform/_git/billing-api']) {
            expect(() => parseContextRepoUrl(url)).toThrow(/user name and password/);
        }
        expect(parseContextRepoUrl('ssh://git@github.com/acme/app').key).toBe(parseContextRepoUrl(GH).key);
        expect(parseContextRepoUrl('git@github.com:acme/app.git').kind).toBe('github');
        await expect(addProjectRepos(dataDir, store, groupId, [{ url: 'https://user:secret@github.com/acme/app' }])).rejects.toThrow(/user name and password/);

        // A hand-edited group.json with credentials never reaches git or the API.
        await mutateRepoGroup(dataDir, groupId, current => ({ ...current, remoteRepos: [{ url: 'https://user:secret@github.com/acme/app' }, { url: ADO }] }));
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: ADO }]);
    });

    it('rewrites a group.json saved with a credential URL so the secret leaves the disk', () => {
        const file = path.join(dataDir, 'repos', groupId, 'group.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
        fs.writeFileSync(file, JSON.stringify({ ...raw, remoteRepos: [{ url: 'https://user:secret@github.com/acme/app' }, { url: ADO, note: 'keep' }] }));
        expect(readRepoGroup(dataDir, groupId)?.remoteRepos).toEqual([{ url: ADO, note: 'keep' }]);
        const text = fs.readFileSync(file, 'utf-8');
        expect(text).not.toContain('secret');
        expect(JSON.parse(text)).toMatchObject({ name: raw.name, members: raw.members, remoteRepos: [{ url: ADO, note: 'keep' }] });
    });

    it('redacts credentials in clone errors and leaves no empty clone folders', async () => {
        clone.mockRejectedValueOnce(new Error("fatal: could not read from 'https://user:secret@github.com/acme/app'"));
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const failures = await getProjectRepoClones(dataDir, store).ensure(groupId);
        expect(failures).toEqual([{ name: 'acme/app', error: "fatal: could not read from 'https://***@github.com/acme/app'" }]);
        expect(fs.existsSync(path.join(dataDir, 'clones', 'github.com'))).toBe(false);
        expect(fs.existsSync(path.join(dataDir, 'clones'))).toBe(true);
    });

    it('clones repos with no checkout before a chat in the project folder, and lists them as members', async () => {
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const context = await resolveRepoGroupChatContext(store as never, dataDir, groupId);
        const dest = path.join(dataDir, 'clones', 'github.com', 'acme', 'app');
        expect(clone).toHaveBeenCalledTimes(1);
        expect(context?.additionalDirectories).toContain(dest);
        expect(context?.promptBlock).toContain(dest);
        expect(context?.promptBlock).not.toContain('not available');
    });

    it('names a repo that could not be cloned as not available in the chat', async () => {
        clone.mockRejectedValueOnce(new Error('auth failed'));
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const context = await resolveRepoGroupChatContext(store as never, dataDir, groupId);
        expect(context?.promptBlock).toContain('Project repos not available in this chat:\n- acme/app: could not be cloned (auth failed)');
    });

    it('clones nothing for a project whose chats run in sandboxes', async () => {
        await updateRepoGroup(dataDir, store, groupId, { runOn: { serverId: 'local' } });
        await addProjectRepos(dataDir, store, groupId, [{ url: GH }]);
        const context = await resolveRepoGroupChatContext(store as never, dataDir, groupId);
        expect(clone).not.toHaveBeenCalled();
        expect(context?.promptBlock).toContain(`- ${GH}: not cloned on this computer; threads in sandboxes check it out`);
        expect(context?.promptBlock).toContain('New threads run in sandboxes on server `local`');
    });
});
