/**
 * A push or pull request the host refused (`not-authorized`) puts the chat in
 * the needs-you state until a later one works or the chat is resolved.
 * Uses an in-memory process store so it needs no native SQLite.
 */
import { describe, it, expect } from 'vitest';
import { createCreatePullRequestTool } from '../../../src/server/llm-tools/create-pull-request-tool';
import { authRefusalReason, clearAuthRefusal } from '../../../src/server/llm-tools/decision-tools';
import { CreatePullRequestError, type CreatePullRequestResult } from '../../../src/server/git/create-pull-request-service';

const RESULT: CreatePullRequestResult = {
    url: 'https://github.com/acme/app/pull/1', id: 1, provider: 'github', branch: 'pr/x', base: 'main', existing: false,
    autoMerge: { requested: false, enabled: false },
};

function fakeStore() {
    const proc: { id: string; decisions?: any[] } = { id: 'chat-1' };
    return {
        proc,
        getWorkspaces: async () => [{ id: 'ws', name: 'app', rootPath: '/repos/app', remoteUrl: 'https://github.com/acme/app.git' }],
        getProcess: async () => proc,
        updateProcess: async (_id: string, patch: { decisions?: any[] }) => { Object.assign(proc, patch); },
    };
}

const invoke = (tool: { handler: (...a: any[]) => unknown }, args: unknown): Promise<any> =>
    tool.handler(args, { sessionId: 's', toolCallId: 't', toolName: 'create_pull_request', arguments: args } as any) as Promise<any>;
const open = (s: ReturnType<typeof fakeStore>) => (s.proc.decisions ?? []).filter(d => d.state === 'open');

describe('create_pull_request not-authorized mark', () => {
    it('opens one needs-you card on a refusal and clears it when a later PR works', async () => {
        const store = fakeStore();
        let refuse = true;
        const { tool } = createCreatePullRequestTool({
            workspaceId: 'ws', processId: 'chat-1', workingDirectory: '/repos/app', store: store as any,
            createPullRequest: async () => {
                if (refuse) throw new CreatePullRequestError('not-authorized', 'refused', undefined, { provider: 'github', step: 'push' });
                return RESULT;
            },
        });

        expect((await invoke(tool, { title: 'T' })).code).toBe('not-authorized');
        expect((await invoke(tool, { title: 'T' })).code).toBe('not-authorized');
        expect(open(store)).toEqual([expect.objectContaining({
            kind: 'not-authorized', question: 'GitHub refused the push: the connected account has no write access', options: [],
        })]);

        refuse = false;
        expect((await invoke(tool, { title: 'T' })).success).toBe(true);
        expect(open(store)).toEqual([]);
        expect(store.proc.decisions).toEqual([expect.objectContaining({ kind: 'not-authorized', state: 'closed' })]);
    });

    it('says pull request when the PR call was refused after a good push', () => {
        expect(authRefusalReason('github', 'pull-request')).toBe('GitHub refused the pull request: the connected account has no write access');
        expect(authRefusalReason('ado', 'push')).toBe('Azure DevOps refused the push: the connected account has no write access');
    });

    it('leaves the chat alone for other failures and keeps cards the chat asked itself', async () => {
        const store = fakeStore();
        store.proc.decisions = [{ id: 'dec_1', question: 'Q?', options: [], recommended: 0, state: 'open', createdAt: '' }];
        const { tool } = createCreatePullRequestTool({
            workspaceId: 'ws', processId: 'chat-1', workingDirectory: '/repos/app', store: store as any,
            createPullRequest: async () => { throw new CreatePullRequestError('command-failed', 'boom'); },
        });
        expect((await invoke(tool, { title: 'T' })).code).toBe('command-failed');
        await clearAuthRefusal(store as any, 'chat-1');
        expect(store.proc.decisions).toHaveLength(1);
        expect(open(store)).toHaveLength(1);
    });

    it('clears when the thread is resolved', async () => {
        const store = fakeStore();
        const { tool } = createCreatePullRequestTool({
            workspaceId: 'ws', processId: 'chat-1', workingDirectory: '/repos/app', store: store as any,
            createPullRequest: async () => { throw new CreatePullRequestError('not-authorized', 'x'); },
        });
        await invoke(tool, { title: 'T' });
        expect(open(store)).toHaveLength(1);
        await clearAuthRefusal(store as any, 'chat-1');
        expect(open(store)).toEqual([]);
    });
});
