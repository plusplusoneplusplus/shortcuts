/**
 * AC-03 — dispatch-time chat context for repo-group workspaces.
 *
 * The resolver maps member workspace IDs to names and absolute roots in the
 * prompt block and builds `additionalDirectories` from LIVE members only;
 * stale members (workspace removed / path missing) are silently skipped.
 *
 * `shouldInjectRepoGroupContext` then decides whether the block rides THIS
 * turn's prompt: the model keeps it across a live session, so it is re-sent
 * only on a first turn / history rebuild, when it was never sent, when the
 * membership listing changed, or after a compaction may have summarized it
 * away.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createRepoGroup, updateRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import {
    REPO_GROUP_CONTEXT_TAG,
    resolveRepoGroupChatContext,
    appendRepoGroupContext,
    shouldInjectRepoGroupContext,
    resolveOwningProject,
    SANDBOX_PULL_REQUESTS_SECTION,
    SANDBOX_FRESH_BRANCH_OVERRIDE,
    SANDBOX_PR_WATCH_SENTENCE,
} from '../../src/server/workspaces/repo-group-chat-context';
import { DocumentCollection } from '../../src/server/storage/document-collection';
import { projectFilesContextSection } from '../../src/server/workspaces/project-files';
import { updateRepoGroupPinnedFiles } from '../../src/server/workspaces/repo-group-workspace';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import { repoGroupRootsOverlap } from '../../src/server/workspaces/repo-group-access-policy';

describe('repo-group-chat-context', () => {
    let tmpDir: string;
    let filesRoot: (groupId: string) => string;
    let filesSection: (groupId: string, pins?: string[]) => string;
    let store: SqliteProcessStore;
    let repoA: string;
    let repoB: string;

    async function registerRepo(id: string, name: string): Promise<string> {
        const rootPath = path.join(tmpDir, 'checkouts', id);
        fs.mkdirSync(rootPath, { recursive: true });
        const canonicalRootPath = fs.realpathSync.native(rootPath);
        await store.registerWorkspace({ id, name, rootPath: canonicalRootPath });
        return canonicalRootPath;
    }

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-repo-group-ctx-'));
        filesRoot = (groupId: string) => path.join(tmpDir, 'repos', groupId, 'files');
        filesSection = (groupId: string, pins: string[] = []) => projectFilesContextSection(filesRoot(groupId), pins);
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        repoA = await registerRepo('ws-v2-aaa', 'Repo A');
        repoB = await registerRepo('ws-v2-bbb', 'Repo B');
    });

    describe('repoGroupRootsOverlap', () => {
        it('handles Windows drive and UNC roots case-insensitively', () => {
            expect(repoGroupRootsOverlap(
                'C:\\src\\Storage-XStore',
                'c:\\SRC\\Storage-XStore\\src',
                'win32',
            )).toBe(true);
            expect(repoGroupRootsOverlap(
                '\\\\wsl$\\Ubuntu\\home\\user\\repo',
                '\\\\WSL$\\UBUNTU\\home\\user\\repo\\src',
                'win32',
            )).toBe(true);
            expect(repoGroupRootsOverlap(
                '\\\\server\\share',
                '\\\\server\\share\\protected',
                'win32',
            )).toBe(true);
            expect(repoGroupRootsOverlap(
                'C:\\src\\repo-a',
                'C:\\src\\repo-b',
                'win32',
            )).toBe(false);
        });

        it('uses path boundaries for POSIX roots', () => {
            expect(repoGroupRootsOverlap('/work/repo', '/work/repo/src', 'linux')).toBe(true);
            expect(repoGroupRootsOverlap('/work/repo', '/work/repository', 'linux')).toBe(false);
            expect(repoGroupRootsOverlap('/', '/work/repo', 'linux')).toBe(true);
            expect(repoGroupRootsOverlap('/work/repo', '/', 'linux')).toBe(true);
            expect(repoGroupRootsOverlap('C:\\', 'C:\\repo', 'win32')).toBe(true);
            expect(repoGroupRootsOverlap('C:\\', 'D:\\repo', 'win32')).toBe(false);
        });
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('builds policy-labelled member rows and writable directories', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'My Team', members: ['ws-v2-aaa', 'ws-v2-bbb'] });

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(ctx).toBeDefined();
        expect(ctx!.additionalDirectories).toEqual([repoA, repoB]);
        expect(ctx!.readOnlyDirectories).toEqual([]);
        expect(ctx!.promptBlock).toBe(
            `<${REPO_GROUP_CONTEXT_TAG}>\n` +
            'Project "My Team" members:\n' +
            `- Repo A [read-write]: ${repoA} [workspace_id=ws-v2-aaa]\n` +
            `- Repo B [read-write]: ${repoB} [workspace_id=ws-v2-bbb]\n\n` +
            `${filesSection(ws.id)}\n` +
            `</${REPO_GROUP_CONTEXT_TAG}>`,
        );
    });

    it('maps stable workspace IDs to member roots without origin/branch metadata', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        const body = ctx!.promptBlock;
        expect(body).not.toMatch(/origin|branch/i);
        expect(body).toContain(`- Repo A [read-write]: ${repoA}`);
        expect(body).toContain('[workspace_id=ws-v2-aaa]');
    });

    it('appends the membership description to the member line', async () => {
        const ws = await createRepoGroup(tmpDir, store, {
            name: 'My Team',
            members: ['ws-v2-aaa', 'ws-v2-bbb'],
            descriptions: { 'ws-v2-aaa': 'the API server', 'ws-v2-bbb': 'the web client' },
        });

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(ctx!.promptBlock).toBe(
            `<${REPO_GROUP_CONTEXT_TAG}>\n` +
            'Project "My Team" members:\n' +
            `- Repo A [read-write]: ${repoA} [workspace_id=ws-v2-aaa] — the API server\n` +
            `- Repo B [read-write]: ${repoB} [workspace_id=ws-v2-bbb] — the web client\n\n` +
            `${filesSection(ws.id)}\n` +
            `</${REPO_GROUP_CONTEXT_TAG}>`,
        );
    });

    it('keeps the bare form for a member with no description', async () => {
        const ws = await createRepoGroup(tmpDir, store, {
            name: 'Mixed',
            members: ['ws-v2-aaa', 'ws-v2-bbb'],
            descriptions: { 'ws-v2-bbb': 'the web client' },
        });

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(ctx!.promptBlock).toContain(`- Repo A [read-write]: ${repoA} [workspace_id=ws-v2-aaa]\n`);
        expect(ctx!.promptBlock).not.toContain('[workspace_id=ws-v2-aaa] —');
        expect(ctx!.promptBlock).toContain(`- Repo B [read-write]: ${repoB} [workspace_id=ws-v2-bbb] — the web client`);
    });

    it('produces a byte-identical block to the no-descriptions form when every description is blank', async () => {
        const plain = await createRepoGroup(tmpDir, store, { name: 'Same', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
        const blank = await createRepoGroup(tmpDir, store, {
            name: 'Same',
            members: ['ws-v2-aaa', 'ws-v2-bbb'],
            descriptions: { 'ws-v2-aaa': '', 'ws-v2-bbb': '   ' },
        });

        const plainCtx = await resolveRepoGroupChatContext(store, tmpDir, plain.id);
        const blankCtx = await resolveRepoGroupChatContext(store, tmpDir, blank.id);

        expect(blankCtx!.promptBlock).toBe(plainCtx!.promptBlock.replace(filesRoot(plain.id), filesRoot(blank.id)));
        expect(plainCtx!.promptBlock).toBe(
            `<${REPO_GROUP_CONTEXT_TAG}>\n` +
            'Project "Same" members:\n' +
            `- Repo A [read-write]: ${repoA} [workspace_id=ws-v2-aaa]\n` +
            `- Repo B [read-write]: ${repoB} [workspace_id=ws-v2-bbb]\n\n` +
            `${filesSection(plain.id)}\n` +
            `</${REPO_GROUP_CONTEXT_TAG}>`,
        );
    });

    it('a description change drifts the block so it is re-injected', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        const before = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        await updateRepoGroup(tmpDir, store, ws.id, { descriptions: { 'ws-v2-aaa': 'the API server' } });
        const after = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(after!.promptBlock).not.toBe(before!.promptBlock);
        expect(
            shouldInjectRepoGroupContext({
                context: after,
                turns: [{ role: 'user', content: 'hi', timestamp: new Date(), repoGroupContext: before!.promptBlock }] as unknown as ConversationTurn[],
                compaction: undefined,
                canResumeSession: true,
            }),
        ).toBe(true);
    });

    it('separates read-only members and policy changes drift the prompt block', async () => {
        const ws = await createRepoGroup(tmpDir, store, {
            name: 'Policy',
            members: ['ws-v2-aaa', 'ws-v2-bbb'],
        });
        const before = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        await updateRepoGroup(tmpDir, store, ws.id, {
            readOnly: { 'ws-v2-bbb': true },
        });

        const after = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(after!.additionalDirectories).toEqual([repoA]);
        expect(after!.readOnlyDirectories).toEqual([repoB]);
        expect(after!.promptBlock).toContain(`- Repo A [read-write]: ${repoA}`);
        expect(after!.promptBlock).toContain(`- Repo B [read-only]: ${repoB}`);
        expect(after!.promptBlock).not.toBe(before!.promptBlock);
        expect(shouldInjectRepoGroupContext({
            context: after,
            turns: [{ role: 'user', content: 'hi', timestamp: new Date(), repoGroupContext: before!.promptBlock }] as unknown as ConversationTurn[],
            compaction: undefined,
            canResumeSession: true,
        })).toBe(true);
    });

    it('keeps a project\'s read-only members read-only in a chat opened in a member repo', async () => {
        const repoC = await registerRepo('ws-v2-ccc', 'Repo C');
        // No project: nothing to add.
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-aaa')).toBeUndefined();
        const ws = await createRepoGroup(tmpDir, store, {
            name: 'Policy',
            members: ['ws-v2-aaa', 'ws-v2-bbb'],
            readOnly: { 'ws-v2-bbb': true },
        });
        // A second project marks the same repo and another one read-only; each root is listed once.
        await createRepoGroup(tmpDir, store, {
            name: 'Other',
            members: ['ws-v2-aaa', 'ws-v2-bbb', 'ws-v2-ccc'],
            readOnly: { 'ws-v2-bbb': true, 'ws-v2-ccc': true },
        });

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-aaa');
        expect(ctx!.additionalDirectories).toEqual([]);
        expect(ctx!.readOnlyDirectories).toEqual([repoB, repoC]);
        expect(ctx!.promptBlock).toContain(`<${REPO_GROUP_CONTEXT_TAG}>`);
        expect(ctx!.promptBlock).toContain(`- Repo B [read-only]: ${repoB}`);
        expect(ctx!.promptBlock).toContain(`- Repo C [read-only]: ${repoC}`);

        // A read-only repo opened directly is not read-only to itself.
        expect((await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-bbb'))!.readOnlyDirectories).toEqual([repoC]);
        // A repo outside every project, and a project with no read-only members, add nothing.
        await registerRepo('ws-v2-ddd', 'Repo D');
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-ddd')).toBeUndefined();
        await updateRepoGroup(tmpDir, store, ws.id, { readOnly: { 'ws-v2-bbb': false } });
        fs.rmSync(repoC, { recursive: true, force: true });
        expect((await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-aaa'))!.readOnlyDirectories).toEqual([repoB]);
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-unknown')).toBeUndefined();
    });

    it('rejects overlapping read-only and read-write member roots', async () => {
        const nestedRoot = path.join(repoA, 'nested');
        fs.mkdirSync(nestedRoot, { recursive: true });
        await store.registerWorkspace({
            id: 'ws-v2-nested',
            name: 'Nested',
            rootPath: nestedRoot,
        });
        const ws = await createRepoGroup(tmpDir, store, {
            name: 'Conflict',
            members: ['ws-v2-aaa', 'ws-v2-nested'],
        });
        await updateRepoGroup(tmpDir, store, ws.id, {
            readOnly: { 'ws-v2-nested': true },
        });
        await expect(resolveRepoGroupChatContext(store, tmpDir, ws.id))
            .rejects.toThrow(/overlap/i);
    });

    it('skips a member whose workspace was removed', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
        await store.removeWorkspace('ws-v2-bbb');

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(ctx!.additionalDirectories).toEqual([repoA]);
        expect(ctx!.readOnlyDirectories).toEqual([]);
        expect(ctx!.promptBlock).not.toContain('Repo B');
    });

    it('skips a member whose root path no longer exists on disk', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa', 'ws-v2-bbb'] });
        fs.rmSync(repoB, { recursive: true, force: true });

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(ctx!.additionalDirectories).toEqual([repoA]);
        expect(ctx!.readOnlyDirectories).toEqual([]);
        expect(ctx!.promptBlock).not.toContain('Repo B');
    });

    it('lists no members when every member is stale, keeping the project files folder', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        await store.removeWorkspace('ws-v2-aaa');

        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        expect(ctx!.additionalDirectories).toEqual([]);
        expect(ctx!.promptBlock).toBe(`<${REPO_GROUP_CONTEXT_TAG}>\n${filesSection(ws.id)}\n</${REPO_GROUP_CONTEXT_TAG}>`);
    });

    it('returns undefined for non-group, unknown-group, and missing workspace IDs', async () => {
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'ws-v2-aaa')).toBeUndefined();
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'group-nope')).toBeUndefined();
        expect(await resolveRepoGroupChatContext(store, tmpDir, undefined)).toBeUndefined();
    });

    it('adds project instructions after the member listing, and drifts when they change', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        const before = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        await updateRepoGroup(tmpDir, store, ws.id, { instructions: 'Always open a PR.' });
        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        expect(ctx!.promptBlock).toContain(`[workspace_id=ws-v2-aaa]\n\nProject instructions`);
        expect(ctx!.promptBlock).toContain('Always open a PR.\n\nProject files: ');
        expect(ctx!.promptBlock).not.toBe(before!.promptBlock);
    });

    it('carries instructions for a project with no live members', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: [] });
        expect((await resolveRepoGroupChatContext(store, tmpDir, ws.id))!.promptBlock).not.toContain('Project instructions');
        await updateRepoGroup(tmpDir, store, ws.id, { instructions: 'Be brief.' });
        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);
        expect(ctx!.additionalDirectories).toEqual([]);
        expect(ctx!.promptBlock).not.toContain('members:');
        expect(ctx!.promptBlock).toContain('Be brief.');
    });

    it('gives sandbox threads their project\'s instructions: live for a local sandbox, else the copy sent with the sandbox', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        await updateRepoGroup(tmpDir, store, ws.id, { instructions: 'Live rules.' });
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        records.put('_server', 'sbloc', { id: 'sbloc', local: true, origin: { server: 'me', project: ws.id, instructions: 'Stale copy.' } });
        records.put('_server', 'sbrem', { id: 'sbrem', origin: { server: 'other', project: 'group-x', instructions: 'Sent rules.' } });
        records.put('_server', 'sbnone', { id: 'sbnone', origin: { server: 'other' } });

        const local = await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbloc');
        expect(local!.promptBlock).toContain('Live rules.');
        // A local sandbox reaches its project's files folder (granted and created); a remote one does not.
        expect(local!.additionalDirectories).toEqual([filesRoot(ws.id)]);
        expect(local!.promptBlock).toContain(filesSection(ws.id));
        expect(fs.existsSync(filesRoot(ws.id))).toBe(true);
        const remote = (await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbrem'))!;
        expect(remote.promptBlock).toContain('Sent rules.');
        expect(remote.promptBlock).not.toContain('Project files:');
        expect(remote.additionalDirectories).toEqual([]);
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbnone')).toBeUndefined();
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-missing')).toBeUndefined();
        expect(resolveOwningProject(store, tmpDir, 'sandbox-sbloc')?.name).toBe('G');
        expect(resolveOwningProject(store, tmpDir, 'sandbox-sbrem')).toBeUndefined();
        expect(resolveOwningProject(store, tmpDir, ws.id)?.instructions).toBe('Live rules.');
    });

    it('names pinned project files by path, never inlining them, and drifts when the pins change', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        fs.mkdirSync(path.join(filesRoot(ws.id), 'specs'), { recursive: true });
        fs.writeFileSync(path.join(filesRoot(ws.id), 'specs', 'api.md'), 'SECRET-BODY');
        const before = (await resolveRepoGroupChatContext(store, tmpDir, ws.id))!.promptBlock;
        expect(await updateRepoGroupPinnedFiles(tmpDir, ws.id, { pin: 'specs/api.md', pinned: true })).toEqual(['specs/api.md']);
        const after = (await resolveRepoGroupChatContext(store, tmpDir, ws.id))!.promptBlock;
        expect(after).not.toBe(before);
        expect(after).toContain(`Pinned files (the user pinned these for every chat; read them before you start):\n- ${path.join(filesRoot(ws.id), 'specs', 'api.md')}`);
        expect(after).not.toContain('SECRET-BODY');
    });

    it('tells a sandbox thread which project repos it can still add', async () => {
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        records.put('_server', 'sbavail', {
            id: 'sbavail', status: 'ready', origin: { server: 'other' },
            repos: [{ name: 'shortcuts', url: 'https://github.com/o/shortcuts.git' }],
            available: [{ name: 'tiptap-kit', url: 'https://github.com/o/tiptap-kit.git', readOnly: true }],
        });
        records.put('_server', 'sbprep', { id: 'sbprep', status: 'preparing', origin: { server: 'other' }, repos: [], available: [{ name: 'x', url: 'u', readOnly: false }] });
        const block = (await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbavail'))!.promptBlock;
        expect(block).toContain('This sandbox has checked out shortcuts.');
        expect(block).toContain('- tiptap-kit [read-only]: https://github.com/o/tiptap-kit.git');
        expect(block).toContain('add_sandbox_repo');
        // Prefer native binding, but allow other authorized PR creation methods.
        expect(block).toContain(SANDBOX_PULL_REQUESTS_SECTION);
        expect(block).toContain('prefer the create_pull_request tool');
        expect(block).toContain('you may use `gh pr create`, `az repos pr create`');
        expect(block).toContain('Verify no PR already exists before retrying');
        // CoC's Auto-fix monitor waits for CI, so the thread moves on (next slice or end of turn) instead of polling.
        expect(block).toContain(SANDBOX_PR_WATCH_SENTENCE);
        expect(SANDBOX_PR_WATCH_SENTENCE).toBe('When create_pull_request reports Auto-fix enabled, CoC watches the PR and wakes this thread '
            + 'if a CI check fails or it gets a merge conflict (not when CI passes or it merges), so do not wait for CI once the PR is open: '
            + 'go on with any remaining work for the task, or end your turn; never sleep or poll `gh pr checks` to wait for CI.');
        // Validation counts only by exit code, which a pipe into tail hides.
        expect(block).toContain('push only when each exits 0');
        expect(block).toContain('`set -o pipefail` or check `${PIPESTATUS[0]}`');
        expect(await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbprep')).toBeUndefined();
    });

    it('tells a sandbox thread to branch fresh from the latest base while its PR has merged, until it opens another', async () => {
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        const repo = (pullRequest: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
            name: 'shortcuts', url: 'https://github.com/o/shortcuts.git', path: path.join('sb', 'shortcuts'), readOnly: false,
            ...(pullRequest ? { pullRequest } : {}), ...extra,
        });
        const sandbox = (repos: unknown[]) => records.put('_server', 'sbpr', { id: 'sbpr', status: 'ready', branch: 'coc/layer-1', origin: { server: 'other' }, repos });
        const block = async () => (await resolveRepoGroupChatContext(store, tmpDir, 'sandbox-sbpr'))!.promptBlock;

        sandbox([repo({ url: 'https://github.com/o/shortcuts/pull/7', id: 7, state: 'open' })]);
        const open = await block();
        expect(open).not.toContain('have merged');
        expect(open).not.toContain(SANDBOX_FRESH_BRANCH_OVERRIDE);

        sandbox([
            repo({ url: 'https://github.com/o/shortcuts/pull/7', id: 7, state: 'merged' }),
            repo({ url: 'https://github.com/o/docs/pull/3', id: 3, state: 'merged' }, { name: 'docs', path: path.join('sb', 'docs'), baseRef: 'release' }),
            repo({ url: 'https://github.com/o/ro/pull/1', id: 1, state: 'merged' }, { name: 'ro', readOnly: true }),
        ]);
        const merged = await block();
        // The block changes, so the thread's next turn carries it.
        expect(merged).not.toBe(open);
        expect(merged).toContain('Pull requests from this sandbox\'s branch `coc/layer-1` have merged.');
        expect(merged).toContain('never add commits to `coc/layer-1`');
        expect(merged).toContain(`- shortcuts: https://github.com/o/shortcuts/pull/7 merged. Before any new change, run \`git fetch origin\` and \`git switch -c <new-branch> origin/HEAD\` in ${path.join('sb', 'shortcuts')} (then \`git submodule update --init --recursive\` if it has submodules).`);
        expect(merged).toContain(`\`git switch -c <new-branch> origin/release\` in ${path.join('sb', 'docs')} (then`);
        expect(merged).not.toContain('ro/pull/1');
        // A repo rule "never switch branches" (AGENTS.md, an earlier CI-fix turn) must not stall the thread.
        expect(merged).toContain(SANDBOX_FRESH_BRANCH_OVERRIDE);
        expect(SANDBOX_FRESH_BRANCH_OVERRIDE).toContain('needs no approval');
        expect(SANDBOX_FRESH_BRANCH_OVERRIDE).toContain('Do not stop or ask for a fresh workspace');
        expect(SANDBOX_FRESH_BRANCH_OVERRIDE).toContain('AGENTS.md');

        // A new PR from the fresh branch replaces the merged one: the note goes.
        sandbox([repo({ url: 'https://github.com/o/shortcuts/pull/9', id: 9, state: 'open' })]);
        expect(await block()).not.toContain('have merged');
    });

    it('appendRepoGroupContext appends the block after a blank line, and is identity without context', async () => {
        const ws = await createRepoGroup(tmpDir, store, { name: 'G', members: ['ws-v2-aaa'] });
        const ctx = await resolveRepoGroupChatContext(store, tmpDir, ws.id);

        expect(appendRepoGroupContext('hello', ctx)).toBe(`hello\n\n${ctx!.promptBlock}`);
        expect(appendRepoGroupContext('hello', undefined)).toBe('hello');
    });
});


describe('shouldInjectRepoGroupContext', () => {
    const CONTEXT = {
        promptBlock: '<repo_group_context>\nRepo group "G" members:\n- A: /a\n</repo_group_context>',
        additionalDirectories: ['/a'],
        readOnlyDirectories: [],
    };
    const DRIFTED = {
        promptBlock: '<repo_group_context>\nRepo group "G" members:\n- A: /a\n- B: /b\n</repo_group_context>',
        additionalDirectories: ['/a', '/b'],
        readOnlyDirectories: [],
    };

    /** A turn at `turnIndex`, one minute apart so timestamp ordering is stable. */
    function turn(turnIndex: number, overrides: Partial<ConversationTurn>): ConversationTurn {
        return {
            role: 'user',
            content: 'msg',
            timestamp: new Date(Date.UTC(2026, 0, 1, 0, turnIndex)),
            turnIndex,
            timeline: [],
            ...overrides,
        } as ConversationTurn;
    }

    /** A session that already carries the block, injected on turn 0. */
    function injectedHistory(): ConversationTurn[] {
        return [
            turn(0, { repoGroupContext: CONTEXT.promptBlock }),
            turn(1, { role: 'assistant', content: 'ok' }),
            turn(2, {}),
        ];
    }

    function check(overrides: Partial<Parameters<typeof shouldInjectRepoGroupContext>[0]> = {}) {
        return shouldInjectRepoGroupContext({
            context: CONTEXT,
            turns: injectedHistory(),
            compaction: undefined,
            canResumeSession: true,
            ...overrides,
        });
    }

    it('never injects without a context (non-group chats)', () => {
        expect(check({ context: undefined, canResumeSession: false })).toBe(false);
        expect(check({ context: undefined, turns: [] })).toBe(false);
    });

    it('injects when there is no resumable session (first turn / history rebuild)', () => {
        expect(check({ canResumeSession: false, turns: undefined })).toBe(true);
        // Even though the block was injected earlier, a rebuilt history drops it.
        expect(check({ canResumeSession: false })).toBe(true);
    });

    it('injects when no earlier turn ever carried the block', () => {
        expect(check({ turns: [] })).toBe(true);
        expect(check({ turns: [turn(0, {}), turn(1, { role: 'assistant', content: 'ok' })] })).toBe(true);
    });

    it('skips injection on a live session that already carries the same block', () => {
        expect(check()).toBe(false);
    });

    it('re-injects when the resolved membership listing drifted', () => {
        expect(check({ context: DRIFTED })).toBe(true);
    });

    it('re-injects after a compaction result turn was appended', () => {
        const turns = injectedHistory();
        turns.push(turn(3, { role: 'assistant', content: 'Context compacted', displayOnly: true }));
        expect(check({ turns })).toBe(true);
    });

    it('re-injects after the provider compacted the context on its own', () => {
        const turns = injectedHistory();
        turns.push(turn(3, { role: 'assistant', content: 'done', timeline: [
            { type: 'compaction', timestamp: new Date(), compaction: { id: 'c1', phase: 'completed', trigger: 'threshold' } },
        ] }));
        expect(check({ turns })).toBe(true);
    });

    it('does not re-inject for a provider compaction that only started or failed', () => {
        for (const phase of ['started', 'failed'] as const) {
            const turns = injectedHistory();
            turns.push(turn(3, { role: 'assistant', content: 'done', timeline: [
                { type: 'compaction', timestamp: new Date(), compaction: { id: 'c1', phase, trigger: 'threshold' } },
            ] }));
            expect(check({ turns })).toBe(false);
        }
    });

    it('re-injects after a completed compaction recorded in process metadata', () => {
        expect(check({
            compaction: { state: 'completed', completedAt: new Date(Date.UTC(2026, 0, 1, 1)).toISOString() },
        })).toBe(true);
    });

    it('ignores a compaction that settled before the last injection', () => {
        expect(check({
            compaction: { state: 'completed', completedAt: new Date(Date.UTC(2025, 0, 1)).toISOString() },
        })).toBe(false);
    });

    it('ignores a running or failed compaction', () => {
        const startedAt = new Date(Date.UTC(2026, 0, 1, 1)).toISOString();
        expect(check({ compaction: { state: 'running', startedAt } })).toBe(false);
        expect(check({ compaction: { state: 'failed', startedAt, completedAt: startedAt } })).toBe(false);
    });

    it('reads ISO-string timestamps from a serialized transcript', () => {
        const turns = injectedHistory().map(t => ({ ...t, timestamp: t.timestamp.toISOString() })) as unknown as ConversationTurn[];
        expect(check({ turns })).toBe(false);
        expect(check({
            turns,
            compaction: { state: 'completed', completedAt: new Date(Date.UTC(2026, 0, 1, 1)).toISOString() },
        })).toBe(true);
    });

    it('compares against the MOST RECENT injection, not the first', () => {
        const turns = injectedHistory();
        // A later turn re-injected the drifted listing; the current resolve
        // matches that one, so nothing more is needed.
        turns.push(turn(3, { repoGroupContext: DRIFTED.promptBlock }));
        expect(check({ turns, context: DRIFTED })).toBe(false);
        expect(check({ turns, context: CONTEXT })).toBe(true);
    });
});
