/**
 * `create_pull_request` LLM tool: calls the shared create-PR service with the
 * chat's own repo and writes the chat ↔ PR binding for the calling process.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { autoFixWatchNote, createCreatePullRequestTool } from '../../../src/server/llm-tools/create-pull-request-tool';
import {
    CreatePullRequestError,
    type CreatePullRequestInput,
    type CreatePullRequestResult,
} from '../../../src/server/git/create-pull-request-service';
import type { PrBindingWriterStore } from '../../../src/server/processes/record-pull-request-binding';
import { PullRequestChatBindingStore } from '../../../src/server/processes/pull-request-chat-binding-store';
import { DocumentCollection } from '../../../src/server/storage/document-collection';
import { createPrRepairOwnerValidator } from '../../../src/server/triggers/pr-repair-owner';

const WORKSPACE_ID = 'ws-shortcuts';
const REMOTE_URL = 'https://github.com/plusplusoneplusplus/shortcuts.git';
const ORIGIN_ID = resolveCanonicalOriginId({ workspaceId: WORKSPACE_ID, remoteUrl: REMOTE_URL });
const PROCESS_ID = 'queue_1790000000000-abc123';
const BARE_TASK_ID = '1790000000000-abc123';

const RESULT: CreatePullRequestResult = {
    url: 'https://github.com/plusplusoneplusplus/shortcuts/pull/77',
    id: 77,
    provider: 'github',
    branch: 'pr/abc1234-fix-thing',
    base: 'main',
    existing: false,
    autoMerge: { requested: false, enabled: false },
};

function workspace(overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
    return { id: WORKSPACE_ID, name: 'shortcuts', rootPath: '/repos/shortcuts', remoteUrl: REMOTE_URL, ...overrides } as WorkspaceInfo;
}

async function invoke(tool: { handler: (...a: any[]) => unknown }, args: unknown): Promise<any> {
    return tool.handler(args, { sessionId: 's', toolCallId: 't', toolName: 'create_pull_request', arguments: args } as any);
}

describe('create_pull_request tool', () => {
    let db: Database;
    let store: PrBindingWriterStore;

    function rows(): Array<{ workspace_id: string; pr_id: string; task_id: string }> {
        return db.prepare('SELECT workspace_id, pr_id, task_id FROM pull_request_chat_bindings').all() as any;
    }

    beforeEach(() => {
        db = new Database(':memory:');
        initializeDatabase(db);
        store = { getDatabase: () => db, getWorkspaces: async () => [workspace()] };
    });

    describe('repository selection', () => {
        let dataDir: string;
        let members: WorkspaceInfo[];
        const groupId = 'group-coc';
        function membership(ids = members.map(member => member.id), readOnlyMembers: string[] = []) {
            fs.writeFileSync(path.join(dataDir, 'repos', groupId, 'group.json'),
                JSON.stringify({ name: 'CoC', members: ids, readOnlyMembers }));
        }
        function makeTool(workspaceId = groupId) {
            const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
            const createTrigger = vi.fn(async () => ({ id: 'monitor', status: 'active', event: { monitor: 'ci-failure', repairScope: 'ci-and-conflicts' } }));
            const { tool } = createCreatePullRequestTool({ workspaceId, processId: PROCESS_ID,
                workingDirectory: workspaceId === groupId ? path.join(dataDir, 'repos', groupId) : path.join(dataDir, 'worktree'), dataDir, store,
                createPullRequest: service, getCreateTrigger: () => createTrigger as any });
            return { tool, service, createTrigger };
        }
        beforeEach(() => {
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pr-selection-'));
            fs.mkdirSync(path.join(dataDir, 'repos', groupId), { recursive: true });
            members = [workspace({ rootPath: path.join(dataDir, 'shortcuts') }),
                workspace({ id: 'ws-tiptap', rootPath: path.join(dataDir, 'tiptap'), remoteUrl: 'https://github.com/example/tiptap.git' })];
            members.forEach(member => fs.mkdirSync(member.rootPath));
            store.getWorkspaces = async () => [...members, workspace({ id: groupId, virtual: true,
                rootPath: path.join(dataDir, 'repos', groupId) }), workspace({ id: 'ws-outsider' })];
            membership();
        });
        afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

        it.each([0, 1])('routes range, base and PR ownership to selected member %s', async index => {
            const { tool, service, createTrigger } = makeTool();
            const selected = members[index];
            expect(await invoke(tool, { title: 'Submit member', repositoryWorkspaceId: selected.id,
                commits: ['base..head'], base: 'develop', autoFix: true })).toMatchObject({ success: true, bound: true, autoFix: { enabled: true } });
            expect(service).toHaveBeenCalledExactlyOnceWith({ repoRoot: fs.realpathSync.native(selected.rootPath),
                title: 'Submit member', commits: ['base..head'], base: 'develop' });
            const originId = resolveCanonicalOriginId({ workspaceId: selected.id, remoteUrl: selected.remoteUrl });
            expect(rows()).toEqual([{ workspace_id: originId, pr_id: '77', task_id: BARE_TASK_ID }]);
            expect(createTrigger).toHaveBeenCalledWith(groupId, expect.objectContaining({ processId: PROCESS_ID,
                event: expect.objectContaining({ originId }) }), true);
        });
        it('requires explicit selection among multiple members', async () => {
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', commits: ['base..head'] })).toMatchObject({
                success: false, code: 'repository-selection-required', repositoryWorkspaceIds: members.map(member => member.id) });
            expect(service).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
        });
        it.each(['unknown', 'shortcuts', 'group-coc', 'ws-outsider'])('rejects invalid/non-member selector %s', async repositoryWorkspaceId => {
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
        });
        it.each(['readonly', 'removed', 'missing', 'virtual', 'overlap', 'unavailable'])('rejects inaccessible member: %s', async state => {
            if (state === 'readonly') membership(undefined, [WORKSPACE_ID]);
            if (state === 'removed') members = members.slice(1);
            if (state === 'missing') fs.rmSync(members[0].rootPath, { recursive: true });
            if (state === 'virtual') members[0].virtual = true;
            if (state === 'overlap') { members[1].rootPath = members[0].rootPath; membership(undefined, [members[1].id]); }
            if (state === 'unavailable') fs.unlinkSync(path.join(dataDir, 'repos', groupId, 'group.json'));
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId: WORKSPACE_ID })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
        });
        it('requires a selection when the group is empty', async () => {
            membership([]);
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T' })).toMatchObject({ success: false, code: 'repository-selection-required' });
            expect(service).not.toHaveBeenCalled();
        });
        it('rechecks membership on each invocation', async () => {
            const { tool, service } = makeTool();
            membership([members[1].id]);
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId: WORKSPACE_ID })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
        });
        it('uses the sole member when omitted', async () => {
            membership([WORKSPACE_ID]);
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T' })).toMatchObject({ success: true });
            expect(service).toHaveBeenCalledWith({ title: 'T', repoRoot: fs.realpathSync.native(members[0].rootPath) });
        });
        it.each([undefined, WORKSPACE_ID])('preserves single-repo cwd with selector %s', async repositoryWorkspaceId => {
            const { tool, service } = makeTool(WORKSPACE_ID);
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId })).toMatchObject({ success: true });
            expect(service).toHaveBeenCalledWith({ title: 'T', repoRoot: path.join(dataDir, 'worktree') });
        });
        it('rejects another workspace from a single-repo chat', async () => {
            const { tool, service } = makeTool(WORKSPACE_ID);
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId: members[1].id })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
        });
        it.each(['', ' ', 42, ['ws-shortcuts']])('rejects malformed selector %s', async repositoryWorkspaceId => {
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId })).toMatchObject({ success: false, code: 'invalid-input' });
            expect(service).not.toHaveBeenCalled();
        });
    });

    describe('sandbox chats', () => {
        const SANDBOX_WS = 'sandbox-sb1';
        const TIPTAP_URL = 'https://github.com/plusplusoneplusplus/tiptap-kit.git';
        const DOCS_URL = 'https://github.com/plusplusoneplusplus/docs.git';
        let tmp: string;
        let sandboxRoot: string;
        let hostCheckout: string;
        let record: any;

        function git(cwd: string, ...args: string[]): void {
            execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
        }
        function repoDir(name: string, remoteUrl?: string, parent = sandboxRoot): string {
            const dir = path.join(parent, name);
            fs.mkdirSync(dir, { recursive: true });
            git(dir, 'init', '-q');
            if (remoteUrl) git(dir, 'remote', 'add', 'origin', remoteUrl);
            return dir;
        }
        function saveRecord(): void {
            new DocumentCollection<any>(db, 'sandboxes').put('_server', 'sb1', record);
        }
        function sandboxRepo(name: string, url: string, readOnly = false) {
            return { name, url, readOnly, path: path.join(sandboxRoot, name) };
        }
        function makeTool() {
            const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
            const createTrigger = vi.fn(async () => ({ id: 'monitor', status: 'active', event: { monitor: 'ci-failure', repairScope: 'ci-and-conflicts' } }));
            const { tool } = createCreatePullRequestTool({ workspaceId: SANDBOX_WS, processId: PROCESS_ID,
                workingDirectory: sandboxRoot, dataDir: tmp, store, createPullRequest: service,
                getCreateTrigger: () => createTrigger as any });
            return { tool, service, createTrigger };
        }
        const originOf = (url: string) => resolveCanonicalOriginId({ remoteUrl: url, workspaceId: SANDBOX_WS });

        beforeEach(() => {
            tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pr-sandbox-')));
            sandboxRoot = path.join(tmp, 'sandboxes', 'sb1');
            fs.mkdirSync(sandboxRoot, { recursive: true });
            hostCheckout = repoDir('host-shortcuts', REMOTE_URL, tmp);
            repoDir('shortcuts', REMOTE_URL);
            repoDir('docs', DOCS_URL);
            record = { id: 'sb1', workspaceId: SANDBOX_WS, status: 'ready', rootPath: sandboxRoot, branch: 'coc/fix-1',
                createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
                repos: [sandboxRepo('shortcuts', REMOTE_URL), sandboxRepo('docs', DOCS_URL, true)] };
            saveRecord();
            // The project's own checkout of the same remote is registered too; it must never be the target.
            store.getWorkspaces = async () => [workspace({ rootPath: hostCheckout }),
                { id: SANDBOX_WS, name: 'Sandbox', rootPath: sandboxRoot, virtual: true } as WorkspaceInfo,
                workspace({ id: 'ws-outsider', rootPath: path.join(tmp, 'outsider') })];
        });
        afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

        it('turns auto-fix (CI & conflicts) on by default for a sandbox thread PR, once, and not with autoFix=false', async () => {
            const { tool, createTrigger } = makeTool();
            expect(await invoke(tool, { title: 'Fix', commits: ['base..head'] }))
                .toMatchObject({ success: true, bound: true, autoFix: { requested: false, enabled: true, scope: 'ci-and-conflicts' },
                    nextStep: autoFixWatchNote('ci-and-conflicts', false) });
            expect(createTrigger).toHaveBeenCalledExactlyOnceWith(SANDBOX_WS, { processId: PROCESS_ID, event: { type: 'condition-monitor',
                monitor: 'ci-failure', originId: ORIGIN_ID, prId: '77', repairScope: 'ci-and-conflicts' } }, true);
            // A later call for the same PR (e.g. after the person turned it off) does not re-arm.
            const again = await invoke(tool, { title: 'Fix', commits: ['base..head'] });
            expect(again).toMatchObject({ success: true, autoFix: { enabled: false } });
            expect(again).not.toHaveProperty('nextStep');
            expect(createTrigger).toHaveBeenCalledTimes(1);
        });

        it('leaves auto-fix off for a sandbox thread PR opened with autoFix=false', async () => {
            const { tool, createTrigger } = makeTool();
            const out = await invoke(tool, { title: 'Fix', commits: ['base..head'], autoFix: false });
            expect(out).toMatchObject({ success: true, autoFix: { requested: false, enabled: false } });
            expect(out).not.toHaveProperty('nextStep');
            expect(createTrigger).not.toHaveBeenCalled();
        });

        it.each([true, false])('submits commits from the only writable repo and binds its origin (local sandbox: %s)', async local => {
            record.local = local;
            record.origin = local ? { server: 'local', project: 'group-coc' } : { server: 'other-server', project: 'group-coc' };
            saveRecord();
            const { tool, service, createTrigger } = makeTool();
            expect(await invoke(tool, { title: 'Fix', commits: ['base..head'], autoFix: true }))
                .toMatchObject({ success: true, bound: true, autoFix: { enabled: true } });
            expect(service).toHaveBeenCalledExactlyOnceWith({ repoRoot: path.join(sandboxRoot, 'shortcuts'), title: 'Fix', commits: ['base..head'] });
            expect(rows()).toEqual([{ workspace_id: ORIGIN_ID, pr_id: '77', task_id: BARE_TASK_ID }]);
            expect(createTrigger).toHaveBeenCalledWith(SANDBOX_WS, { processId: PROCESS_ID, event: { type: 'condition-monitor',
                monitor: 'ci-failure', originId: ORIGIN_ID, prId: '77', repairScope: 'ci-and-conflicts' } }, true);
            // The repair monitor's owner check accepts exactly this binding.
            await expect(createPrRepairOwnerValidator({ getDatabase: () => db } as any, async () => SANDBOX_WS)(
                SANDBOX_WS, PROCESS_ID, ORIGIN_ID, '77')).resolves.toBeUndefined();
        });

        it('records the PR on the sandbox repo so the sandbox can close once it merges', async () => {
            const { tool } = makeTool();
            expect(await invoke(tool, { title: 'Fix', draft: true })).toMatchObject({ success: true });
            const saved = new DocumentCollection<any>(db, 'sandboxes').get('_server', 'sb1');
            expect(saved.repos[0].pullRequest).toMatchObject({ url: RESULT.url, id: RESULT.id, state: 'draft' });
            expect(saved.repos[1].pullRequest).toBeUndefined();
        });

        it('requires a repository when the sandbox has several writable repos', async () => {
            repoDir('tiptap-kit', TIPTAP_URL);
            record.repos.push(sandboxRepo('tiptap-kit', TIPTAP_URL));
            saveRecord();
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', commits: ['abc1234'] })).toMatchObject({
                success: false, code: 'repository-selection-required', repositories: ['shortcuts', 'tiptap-kit'] });
            expect(service).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
        });

        it('submits the named repo in a multi-repo sandbox and binds that repo\'s origin', async () => {
            repoDir('tiptap-kit', TIPTAP_URL);
            record.repos.push(sandboxRepo('tiptap-kit', TIPTAP_URL));
            saveRecord();
            const { tool, service, createTrigger } = makeTool();
            expect(await invoke(tool, { title: 'T', repository: 'tiptap-kit', commits: ['abc1234'], autoFix: true }))
                .toMatchObject({ success: true, bound: true });
            expect(service).toHaveBeenCalledWith({ repoRoot: path.join(sandboxRoot, 'tiptap-kit'), title: 'T', commits: ['abc1234'] });
            expect(rows()).toEqual([{ workspace_id: originOf(TIPTAP_URL), pr_id: '77', task_id: BARE_TASK_ID }]);
            expect(createTrigger).toHaveBeenCalledWith(SANDBOX_WS, expect.objectContaining({
                event: expect.objectContaining({ originId: originOf(TIPTAP_URL) }) }), true);
        });

        it.each([WORKSPACE_ID, 'ws-outsider', 'group-coc'])('rejects registered workspace %s instead of using the host checkout', async repositoryWorkspaceId => {
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId, commits: ['abc1234'] })).toMatchObject({
                success: false, code: 'invalid-repository', repositories: ['shortcuts'] });
            expect(service).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
        });

        it('accepts its own sandbox workspace id as the selector', async () => {
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repositoryWorkspaceId: SANDBOX_WS })).toMatchObject({ success: true });
            expect(service).toHaveBeenCalledWith({ repoRoot: path.join(sandboxRoot, 'shortcuts'), title: 'T' });
        });

        it.each(['unknown', 'docs', '../host-shortcuts', 'outside'])('rejects repository %s that is not a writable repo in this sandbox', async repository => {
            if (repository === 'outside') {
                // A record pointing outside the sandbox root (e.g. at the host checkout) is never used.
                record.repos[0] = { ...record.repos[0], name: 'outside', path: hostCheckout };
                saveRecord();
            }
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', repository })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
        });

        it.each(['preparing', 'parked'])('rejects a sandbox that is %s', async status => {
            record.status = status;
            saveRecord();
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T' })).toMatchObject({ success: false, code: 'invalid-repository' });
            expect(service).not.toHaveBeenCalled();
        });

        it('reports a sandbox repo with no origin remote by name, before any push', async () => {
            git(path.join(sandboxRoot, 'shortcuts'), 'remote', 'remove', 'origin');
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T', commits: ['abc1234'] })).toMatchObject({
                success: false, code: 'unknown-remote', repository: 'shortcuts', error: expect.stringContaining('"shortcuts"') });
            expect(service).not.toHaveBeenCalled();
        });

        it('refuses a sandbox repo whose origin was repointed to another repository', async () => {
            git(path.join(sandboxRoot, 'shortcuts'), 'remote', 'set-url', 'origin', 'https://github.com/someone/fork.git');
            const { tool, service } = makeTool();
            expect(await invoke(tool, { title: 'T' })).toMatchObject({ success: false, code: 'invalid-repository', repository: 'shortcuts' });
            expect(service).not.toHaveBeenCalled();
        });

        it('rejects repository outside sandbox chats', async () => {
            const service = vi.fn(async () => RESULT);
            const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store, createPullRequest: service });
            expect(await invoke(tool, { title: 'T', repository: 'shortcuts' })).toMatchObject({ success: false, code: 'invalid-input' });
            expect(service).not.toHaveBeenCalled();
        });

        it('documents the sandbox selector in the schema', () => {
            const { tool } = makeTool();
            expect(tool.parameters?.properties?.repository).toMatchObject({ type: 'string' });
            expect(tool.description).toContain('sandbox chat');
        });
    });

    it('prefers native creation but permits authorized fallback without duplicate PRs', () => {
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store });
        expect(tool.description).toContain('Prefer this tool');
        expect(tool.description).toContain('gh pr create, az repos pr create');
        expect(tool.description).toContain('never create a duplicate after an uncertain result');
        expect(tool.description).toContain('do not bypass permissions, silently switch accounts');
        expect(tool.description).toContain('never on your own initiative');
    });

    it('guides review-focused PR bodies while retaining exact submission evidence', () => {
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store });
        const body = tool.parameters?.properties?.body;
        expect(body?.type).toBe('string');
        expect(body?.description).toMatch(/what changed.*why.*material validation\/limitations/);
        expect(body?.description).toMatch(/omit SHA manifests and internal automation bookkeeping unless requested/);
        expect(body?.description).toMatch(/keep exact SHAs in tool arguments\/job evidence/);
        expect(tool.parameters?.required).not.toContain('body');
    });

    it.each([
        'Fix duplicate submissions; preserve exact selection. Focused contracts pass; live submission not exercised.',
        'Requested manifest: 0123456789abcdef0123456789abcdef01234567; automation: autoMerge enabled.',
    ])('forwards supplied body and exact SHAs unchanged: %s', async body => {
        const commits = ['0123456789abcdef0123456789abcdef01234567', '89abcdef0123456789abcdef0123456789abcdef'];
        const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
        const { tool } = createCreatePullRequestTool({
            workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store, createPullRequest: service,
        });

        await invoke(tool, { title: 'Submit exact commits', body, commits });

        expect(service).toHaveBeenCalledWith({ repoRoot: '/repos/shortcuts', title: 'Submit exact commits', body, commits });
    });

    it('creates the PR through the service and binds it to the calling process', async () => {
        const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
        const { tool } = createCreatePullRequestTool({
            workspaceId: WORKSPACE_ID,
            processId: PROCESS_ID,
            workingDirectory: '/repos/shortcuts-wt',
            store,
            createPullRequest: service,
        });

        const out = await invoke(tool, { title: 'Fix thing', body: 'Body', commits: ['abc1234'], autoMerge: true, mergeMethod: 'squash' });

        expect(out).toMatchObject({ success: true, url: RESULT.url, id: 77, provider: 'github', bound: true });
        expect(service).toHaveBeenCalledWith({
            repoRoot: '/repos/shortcuts-wt',
            title: 'Fix thing',
            body: 'Body',
            autoMerge: true,
            mergeMethod: 'squash',
            commits: ['abc1234'],
        });
        expect(rows()).toEqual([{ workspace_id: ORIGIN_ID, pr_id: '77', task_id: BARE_TASK_ID }]);
    });

    it.each([true, false, undefined])('forwards authorized autoMerge=%s without changing the general default', async autoMerge => {
        const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store, createPullRequest: service });

        await invoke(tool, { title: 'Submit exact commits', body: 'Reviewed change', base: 'develop',
            commits: ['abc1234', 'def5678'], draft: true, mergeMethod: 'rebase',
            ...(autoMerge === undefined ? {} : { autoMerge }) });

        expect(service).toHaveBeenCalledWith({ repoRoot: '/repos/shortcuts', title: 'Submit exact commits',
            body: 'Reviewed change', base: 'develop', commits: ['abc1234', 'def5678'],
            draft: true, mergeMethod: 'rebase', ...(autoMerge === undefined ? {} : { autoMerge }) });
        expect(tool.parameters?.properties?.autoMerge.description).toContain('including invoking a skill');
    });

    it('falls back to the workspace root and current-branch mode when no working dir / commits', async () => {
        const service = vi.fn(async (_input: CreatePullRequestInput) => RESULT);
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store, createPullRequest: service });

        await invoke(tool, { title: 'T', commits: [] });

        expect(service).toHaveBeenCalledWith({ repoRoot: '/repos/shortcuts', title: 'T' });
    });

    it('binds an existing PR returned idempotently', async () => {
        const { tool } = createCreatePullRequestTool({
            workspaceId: WORKSPACE_ID,
            processId: 'chat-plain',
            store,
            createPullRequest: async () => ({ ...RESULT, existing: true }),
        });

        const out = await invoke(tool, { title: 'T' });

        expect(out).toMatchObject({ success: true, existing: true });
        expect(rows()).toEqual([{ workspace_id: ORIGIN_ID, pr_id: '77', task_id: 'chat-plain' }]);
    });

    it('reports service errors with code and conflicting commit, and writes no binding', async () => {
        const { tool } = createCreatePullRequestTool({
            workspaceId: WORKSPACE_ID,
            processId: PROCESS_ID,
            store,
            createPullRequest: async () => { throw new CreatePullRequestError('conflict', 'Cherry-pick of deadbee conflicted', 'deadbee'); },
        });

        const out = await invoke(tool, { title: 'T', commits: ['deadbee'] });

        expect(out).toEqual({ success: false, code: 'conflict', error: 'Cherry-pick of deadbee conflicted', commit: 'deadbee' });
        expect(rows()).toEqual([]);
    });

    it('rejects a missing title and a bad merge method without calling the service', async () => {
        const service = vi.fn(async () => RESULT);
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID, store, createPullRequest: service });

        expect(await invoke(tool, { title: '  ' })).toMatchObject({ success: false, code: 'invalid-input' });
        expect(await invoke(tool, { title: 'T', mergeMethod: 'fast-forward' })).toMatchObject({ success: false, code: 'invalid-input' });
        expect(service).not.toHaveBeenCalled();
    });

    it('still reports success when the binding cannot be written', async () => {
        const { tool } = createCreatePullRequestTool({
            workspaceId: WORKSPACE_ID,
            processId: PROCESS_ID,
            store: { getWorkspaces: async () => [workspace()] },
            createPullRequest: async () => RESULT,
        });

        const out = await invoke(tool, { title: 'T' });

        expect(out).toMatchObject({ success: true, url: RESULT.url, bound: false });
    });
    it('arms CI auto-fix after binding using canonical origin and owning conversation', async () => {
        const createTrigger = vi.fn(async () => ({ id: 'trigger-test', status: 'active',
            event: { monitor: 'ci-failure', repairScope: 'ci-and-conflicts' } } as any));
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: async () => RESULT, getCreateTrigger: () => createTrigger });
        const out = await invoke(tool, { title: 'T', autoFix: true, commits: ['abc1234'] });
        expect(createTrigger).toHaveBeenCalledWith(WORKSPACE_ID, {
            processId: PROCESS_ID,
            event: { type: 'condition-monitor', monitor: 'ci-failure', originId: ORIGIN_ID, prId: '77', repairScope: 'ci-and-conflicts' },
        }, true);
        expect(out).toMatchObject({ success: true, bound: true,
            autoFix: { requested: true, enabled: true, triggerId: 'trigger-test' } });
        expect(rows()).toEqual([{ workspace_id: ORIGIN_ID, pr_id: '77', task_id: BARE_TASK_ID }]);
        expect(tool.parameters?.properties?.autoFix.description).toContain('CI & conflicts');
    });

    it('does not steal the existing PR owner or arm a parallel monitor when auto-fix is requested elsewhere', async () => {
        const bindings = new PullRequestChatBindingStore(db);
        bindings.bind(ORIGIN_ID, '77', 'original-owner');
        const createTrigger = vi.fn();
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: async () => ({ ...RESULT, existing: true }), getCreateTrigger: () => createTrigger });
        expect(await invoke(tool, { title: 'T', autoFix: true })).toMatchObject({ success: true, bound: false,
            autoFix: { requested: true, enabled: false, warning: expect.stringContaining('owner conversation') } });
        expect(bindings.get(ORIGIN_ID, '77')?.taskId).toBe('original-owner');
        expect(createTrigger).not.toHaveBeenCalled();
    });

    it.each([false, undefined])('does not mutate monitors when autoFix=%s', async autoFix => {
        const getter = vi.fn();
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: async () => RESULT, getCreateTrigger: getter });
        expect(await invoke(tool, { title: 'T', autoFix })).toMatchObject({
            success: true, autoFix: { requested: false, enabled: false },
        });
        expect(getter).not.toHaveBeenCalled();
    });

    it('preserves PR success when triggers are unavailable', async () => {
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: async () => RESULT });
        expect(await invoke(tool, { title: 'T', autoFix: true })).toMatchObject({ success: true, url: RESULT.url,
            autoFix: { requested: true, enabled: false, warning: 'Triggers are unavailable.' } });
    });

    it('does not arm a monitor without a successful binding', async () => {
        const createTrigger = vi.fn();
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store: { getWorkspaces: async () => [workspace()] }, createPullRequest: async () => RESULT,
            getCreateTrigger: () => createTrigger });
        expect(await invoke(tool, { title: 'T', autoFix: true })).toMatchObject({ success: true, bound: false,
            autoFix: { requested: true, enabled: false, warning: 'The PR could not be bound to this conversation.' } });
        expect(createTrigger).not.toHaveBeenCalled();
    });

    it('preserves the created PR and binding when arming fails', async () => {
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: async () => RESULT,
            getCreateTrigger: () => async () => { throw new Error('Trigger limit reached'); } });
        expect(await invoke(tool, { title: 'T', autoFix: true })).toMatchObject({ success: true, bound: true,
            autoFix: { requested: true, enabled: false, warning: 'Trigger limit reached' } });
    });

    it('rejects an invalid autoFix value before creating the PR', async () => {
        const service = vi.fn(async () => RESULT);
        const { tool } = createCreatePullRequestTool({ workspaceId: WORKSPACE_ID, processId: PROCESS_ID,
            store, createPullRequest: service });
        expect(await invoke(tool, { title: 'T', autoFix: 'true' })).toMatchObject({ success: false, code: 'invalid-input' });
        expect(service).not.toHaveBeenCalled();
    });

});

describe('autoFixWatchNote', () => {
    it('tells the chat to end its turn and names exactly what wakes it', () => {
        expect(autoFixWatchNote('ci-and-conflicts', true)).toBe(
            'CoC is watching this PR and will wake this chat with a fix request if a CI check fails or the PR gets a merge conflict. '
            + 'It does not wake you when CI passes or the PR merges. Auto-merge merges it once checks pass and reviews allow. '
            + 'End your turn now: do not sleep, loop or poll `gh pr checks` to wait for CI.');
    });

    it('names only CI failures for a CI-only monitor and leaves merging to the reviewer without auto-merge', () => {
        const note = autoFixWatchNote('ci', false);
        expect(note).toContain('wake this chat with a fix request if a CI check fails. ');
        expect(note).not.toContain('merge conflict');
        expect(note).toContain('Merging is up to the reviewer.');
        expect(note).toContain('End your turn now');
    });
});
