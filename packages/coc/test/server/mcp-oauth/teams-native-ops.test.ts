import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '@plusplusoneplusplus/coc-native';
import { createMcpOauthOps } from '../../../src/server/mcp-oauth/mcp-oauth-ops';
import { McpOauthManager } from '@plusplusoneplusplus/coc-native';
import { callMcpOauthOp } from '../helpers/mcp-oauth-ops-request';

const fixture = vi.hoisted(() => ({
    serverUrl: 'https://resource.example/tenants/11111111-1111-4111-8111-111111111111/mcp',
    getToken: vi.fn().mockResolvedValue('fixture-token'),
    legacyRead: vi.fn(),
    legacyClear: vi.fn(),
}));
vi.mock('../../../src/agents', async original => ({
    ...await original<typeof import('../../../src/agents')>(),
    loadDefaultMcpConfig: vi.fn(() => ({ mcpServers: {
        'Microsoft Teams': { type: 'http', url: fixture.serverUrl, tools: ['*'] },
    } })),
}));
vi.mock('../../../src/server/messaging/teams-native-auth', async original => ({
    ...await original<typeof import('../../../src/server/messaging/teams-native-auth')>(),
    getTeamsOAuthCredential: vi.fn(() => ({ getToken: fixture.getToken })),
}));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    readMcpServerAuthInfo: fixture.legacyRead,
    clearMcpServerAuth: fixture.legacyClear,
}));

afterEach(() => {
    vi.clearAllMocks();
});

async function setup() {
    const manager = new McpOauthManager();
    const startTeamsOAuth = vi.fn().mockResolvedValue({
        requestId: 'native-request', authorizationUrl: 'https://login.example/authorize',
    });
    const cancelTeamsOAuth = vi.fn();
    const isTeamsOAuthPending = vi.fn(() => false);
    const ops = createMcpOauthOps({
        manager, dataDir: path.join(os.tmpdir(), 'teams-native-routes-fixture'),
        startTeamsOAuth, cancelTeamsOAuth, isTeamsOAuthPending,
        resolveWorkspaceRoot: async id => id === 'workspace-fixture' ? os.tmpdir() : undefined,
    });
    const post = (endpoint: string, body?: Record<string, unknown>) => callMcpOauthOp(ops, 'POST', endpoint, body);
    const remove = (endpoint: string) => callMcpOauthOp(ops, 'DELETE', endpoint);
    return { manager, startTeamsOAuth, cancelTeamsOAuth, isTeamsOAuthPending, post, remove };
}

describe('Teams native authentication through MCP sign-in ops', () => {
    it('keeps messaging completion server-owned and never requests an MCP token', async () => {
        const f = await setup();
        f.manager.addPending({ requestId: 'messaging', serverName: 'Teams messaging', serverUrl: 'teams-messaging' });
        expect((await f.post('/api/mcp-oauth/pending/messaging/resolve', { status: 'completed' })).status).toBe(409);
        expect((await f.post('/api/mcp-oauth/pending/messaging/complete-and-retry')).status).toBe(409);
        expect(f.manager.getPending('messaging')?.status).toBe('pending');
        expect(fixture.getToken).not.toHaveBeenCalled();
        f.manager.resolve('messaging', 'completed');
        expect((await f.post('/api/mcp-oauth/pending/messaging/resolve', { status: 'completed' })).status).toBe(200);
        expect(fixture.getToken).not.toHaveBeenCalled();
    });

    it('uses native credentials without starting a Copilot session or reading legacy cache', async () => {
        const f = await setup();
        const response = await f.post('/api/mcp-oauth/start', { serverName: 'Microsoft Teams' });
        expect(await response.json()).toMatchObject({ alreadyAuthenticated: true });
        expect(f.startTeamsOAuth).not.toHaveBeenCalled();
        expect(fixture.legacyRead).not.toHaveBeenCalled();
    });

    it.each(['InteractionRequired', 'LoginRequired'] as const)('starts native sign-in for missing credentials (%s) and preserves workspace ownership', async code => {
        const f = await setup();
        fixture.getToken.mockRejectedValueOnce(new AuthError(code));
        const response = await f.post('/api/mcp-oauth/start', { serverName: 'Microsoft Teams', workspaceId: 'workspace-fixture' });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ requestId: 'native-request', alreadyAuthenticated: false });
        expect(f.startTeamsOAuth).toHaveBeenCalledWith(fixture.serverUrl, { workspaceId: 'workspace-fixture' });
    });

    it('reauthenticates without deleting another owner cache', async () => {
        const f = await setup();
        const response = await f.post('/api/mcp-oauth/start', { serverName: 'Microsoft Teams', force: true });
        expect(response.status).toBe(200);
        expect(f.startTeamsOAuth).toHaveBeenCalled();
        expect(fixture.getToken).not.toHaveBeenCalled();
        expect(fixture.legacyClear).not.toHaveBeenCalled();
    });

    it('does not authenticate a global resource for an unknown workspace', async () => {
        const f = await setup();
        const response = await f.post('/api/mcp-oauth/start', {
            serverName: 'Microsoft Teams', workspaceId: 'missing-workspace',
        });
        expect(response.status).toBe(404);
        expect(f.startTeamsOAuth).not.toHaveBeenCalled();
        expect(fixture.getToken).not.toHaveBeenCalled();
    });

    it('surfaces native storage errors without starting interactive fallback', async () => {
        const f = await setup();
        fixture.getToken.mockRejectedValueOnce(new AuthError('StorageDenied'));
        const response = await f.post('/api/mcp-oauth/start', { serverName: 'Microsoft Teams' });
        expect(response.status).toBe(500);
        expect(f.startTeamsOAuth).not.toHaveBeenCalled();
    });

    it('rejects completion while native credentials require sign-in', async () => {
        const f = await setup();
        f.manager.addPending({ requestId: 'pending-native', serverName: 'Microsoft Teams', serverUrl: fixture.serverUrl });
        fixture.getToken.mockRejectedValueOnce(new AuthError('InteractionRequired'));
        const response = await f.post('/api/mcp-oauth/pending/pending-native/complete-and-retry');
        expect(response.status).toBe(409);
        expect(f.manager.getPending('pending-native')?.status).toBe('pending');
    });

    it('cancels the native handle when removing a pending request', async () => {
        const f = await setup();
        f.manager.addPending({ requestId: 'pending-native', serverName: 'Microsoft Teams', serverUrl: fixture.serverUrl });
        const response = await f.remove('/api/mcp-oauth/pending/pending-native');
        expect(response.status).toBe(200);
        expect(f.cancelTeamsOAuth).toHaveBeenCalledWith('pending-native');
        expect(f.manager.getPending('pending-native')).toBeUndefined();
    });

    it('rejects late native verification after the exact chat request is dismissed', async () => {
        const f = await setup();
        f.manager.addPending({ requestId: 'pending-native', serverName: 'Microsoft Teams', serverUrl: fixture.serverUrl,
            workspaceId: 'workspace-fixture', processId: 'chat-fixture', originalMessage: 'hello' });
        let completeToken!: (token: string) => void;
        fixture.getToken.mockImplementationOnce(() => new Promise<string>(resolve => { completeToken = resolve; }));
        const path = '/api/mcp-oauth/pending/pending-native';
        const query = '?workspaceId=workspace-fixture&processId=chat-fixture';
        const completing = f.post(`${path}/complete-and-retry${query}`);
        await vi.waitFor(() => expect(completeToken).toBeTypeOf('function'));
        const dismissed = await f.remove(`${path}${query}`);
        expect(dismissed.status).toBe(200);
        completeToken('fixture-token');
        expect((await completing).status).toBe(404);
        expect(f.manager.getPending('pending-native')).toBeUndefined();
        expect(f.cancelTeamsOAuth).toHaveBeenCalledWith('pending-native');
        expect(fixture.legacyRead).not.toHaveBeenCalled();
        expect(fixture.legacyClear).not.toHaveBeenCalled();
    });

    it('does not let old credentials complete a still-running reauthentication', async () => {
        const f = await setup();
        f.isTeamsOAuthPending.mockReturnValue(true);
        f.manager.addPending({ requestId: 'native-reauth', serverName: 'Microsoft Teams', serverUrl: fixture.serverUrl });
        const response = await f.post('/api/mcp-oauth/pending/native-reauth/resolve', { status: 'completed' });
        expect(response.status).toBe(409);
        expect(fixture.getToken).not.toHaveBeenCalled();
        expect(f.manager.getPending('native-reauth')?.status).toBe('pending');
    });
});
