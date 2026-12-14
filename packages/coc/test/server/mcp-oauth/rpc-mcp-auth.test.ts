import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    CreateMcpAuthRequestRequestSchema, DeleteMcpAuthRequestRequestSchema, GetMcpAuthRequestRequestSchema,
    ListMcpAuthRequestsRequestSchema, McpAuthStatus, UpdateMcpAuthRequestRequestSchema,
} from '@plusplusoneplusplus/coc-api';
import { McpOauthManager } from '@plusplusoneplusplus/coc-mcp-oauth';
import { registerMcpOauthRoutes } from '../../../src/server/mcp-oauth/mcp-oauth-routes';
import { createMcpAuthRpcs } from '../../../src/server/rpc/mcp-auth';
import type { Route } from '../../../src/server/types';

const ctx = {} as never;
const code = (p: Promise<unknown>) => p.then(() => Code.Ok, e => ConnectError.from(e).code);

function setup(extra: Partial<Parameters<typeof registerMcpOauthRoutes>[1]> = {}) {
    const manager = new McpOauthManager();
    const routes: Route[] = [];
    registerMcpOauthRoutes(routes, { manager, ...extra });
    return { manager, rpcs: createMcpAuthRpcs(routes) };
}

describe('ExtensionService MCP sign-in RPCs', () => {
    it('lists, filters and reads requests', async () => {
        const { manager, rpcs } = setup();
        manager.addPending({ requestId: 'a', serverName: 's', serverUrl: 'https://u.test', workspaceId: 'w1', processId: 'c1', authorizationUrl: 'https://login.test' });
        manager.addPending({ requestId: 'b', serverName: 's', serverUrl: 'https://u.test', workspaceId: 'w2' });
        manager.resolve('b', 'completed');
        const all = await rpcs.listMcpAuthRequests(create(ListMcpAuthRequestsRequestSchema, {}), ctx);
        expect(all.requests.map(r => r.id).sort()).toEqual(['a', 'b']);
        const pending = await rpcs.listMcpAuthRequests(create(ListMcpAuthRequestsRequestSchema, { status: McpAuthStatus.PENDING }), ctx);
        expect(pending.requests.map(r => r.id)).toEqual(['a']);
        const byRepo = await rpcs.listMcpAuthRequests(create(ListMcpAuthRequestsRequestSchema, { repoId: 'w2' }), ctx);
        expect(byRepo.requests.map(r => [r.id, r.status])).toEqual([['b', McpAuthStatus.COMPLETED]]);
        const one = await rpcs.getMcpAuthRequest(create(GetMcpAuthRequestRequestSchema, { id: 'a' }), ctx);
        expect(one.request).toMatchObject({ id: 'a', repoId: 'w1', chatId: 'c1', authorizationUrl: 'https://login.test', status: McpAuthStatus.PENDING });
        expect(await code(rpcs.getMcpAuthRequest(create(GetMcpAuthRequestRequestSchema, { id: 'a', repoId: 'w1', chatId: 'other' }), ctx))).toBe(Code.NotFound);
    });

    it('resolves, retries for the owning chat only, and deletes', async () => {
        const executeFollowUp = vi.fn(async () => undefined);
        const { manager, rpcs } = setup({ executeFollowUp });
        manager.addPending({ requestId: 'r', serverName: 's', serverUrl: 'u', workspaceId: 'w', processId: 'c', originalMessage: 'hello' });
        expect(await code(rpcs.updateMcpAuthRequest(create(UpdateMcpAuthRequestRequestSchema, { id: 'r', retry: true, repoId: 'w', chatId: 'x' }), ctx))).toBe(Code.NotFound);
        const retried = await rpcs.updateMcpAuthRequest(create(UpdateMcpAuthRequestRequestSchema, { id: 'r', retry: true, repoId: 'w', chatId: 'c' }), ctx);
        expect(retried).toMatchObject({ retryEnqueued: true, request: { status: McpAuthStatus.COMPLETED } });
        expect(executeFollowUp).toHaveBeenCalledWith('c', 'hello');

        manager.addPending({ requestId: 'f', serverName: 's', serverUrl: 'u' });
        expect(await code(rpcs.updateMcpAuthRequest(create(UpdateMcpAuthRequestRequestSchema, { id: 'f' }), ctx))).toBe(Code.InvalidArgument);
        const failed = await rpcs.updateMcpAuthRequest(create(UpdateMcpAuthRequestRequestSchema, { id: 'f', status: McpAuthStatus.FAILED, error: 'denied' }), ctx);
        expect(failed.request).toMatchObject({ status: McpAuthStatus.FAILED, error: 'denied' });
        await rpcs.deleteMcpAuthRequest(create(DeleteMcpAuthRequestRequestSchema, { id: 'f' }), ctx);
        expect(manager.getPending('f')).toBeUndefined();
        expect(await code(rpcs.deleteMcpAuthRequest(create(DeleteMcpAuthRequestRequestSchema, { id: 'f' }), ctx))).toBe(Code.NotFound);
    });

    it('reports a sign-in that has no provider as unavailable, and a missing name as invalid', async () => {
        const { rpcs } = setup({ startTeamsOAuth: async () => ({ requestId: 't', authorizationUrl: 'https://t.test' }) });
        expect(await code(rpcs.createMcpAuthRequest(create(CreateMcpAuthRequestRequestSchema, {}), ctx))).toBe(Code.InvalidArgument);
        expect(await code(rpcs.createMcpAuthRequest(create(CreateMcpAuthRequestRequestSchema, { serverName: 'nope-not-configured' }), ctx))).toBe(Code.NotFound);
    });

    it('fails every call when MCP OAuth is off', async () => {
        const rpcs = createMcpAuthRpcs(undefined);
        expect(await code(rpcs.listMcpAuthRequests(create(ListMcpAuthRequestsRequestSchema, {}), ctx))).toBe(Code.FailedPrecondition);
    });
});
