/** The state of a repo's MCP servers and their tools, as coc-server asks this process for them. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpConfigOps, type McpConfigOpsOptions } from '../../src/server/routes/mcp-config-ops';
import { createMockProcessStore } from './helpers/mock-process-store';

const loadGlobal = vi.hoisted(() => vi.fn());
const loadWorkspace = vi.hoisted(() => vi.fn());
const readAuth = vi.hoisted(() => vi.fn());
vi.mock('../../src/server/mcp-oauth', () => ({ readMcpServerAuthInfo: readAuth }));
vi.mock('../../src/agents', async importOriginal => ({
    ...await importOriginal<Record<string, unknown>>(), loadDefaultMcpConfig: loadGlobal, loadWorkspaceMcpConfig: loadWorkspace,
}));

const REPO = 'ws-1';
const store = createMockProcessStore();
const createClient = vi.fn();
let enabledMcpServers: string[] | null;
const ops = (options: Partial<McpConfigOpsOptions> = {}) => createMcpConfigOps({ store, createCopilotMcpClient: createClient, ...options });
const globalServers = (mcpServers: object) => loadGlobal.mockReturnValue({ mcpServers, configPath: 'mcp-config.json', fileExists: true });

describe('the state of MCP servers', () => {
    beforeEach(() => {
        createClient.mockReset();
        readAuth.mockReset().mockImplementation((_: unknown, type: string) => ({ status: ['http', 'sse'].includes(type) ? 'unknown' : 'not-required' }));
        loadWorkspace.mockReset().mockReturnValue({ mcpServers: {}, configPath: 'mcp.json', fileExists: false });
        globalServers({});
        enabledMcpServers = null;
        store.getWorkspaces = vi.fn(async () => [{ id: REPO, name: 'My repo', rootPath: '/projects/my', enabledMcpServers } as never]);
    });

    it('is on or off for a local one, and does not take a remote one for signed in', async () => {
        globalServers({ local: { command: 'npx', type: 'stdio' }, remote: { type: 'http', url: 'http://localhost:8080' } });
        expect(await ops().states(REPO)).toEqual({ local: { status: 'ok', authStatus: 'not-required' }, remote: { status: 'unknown', authStatus: 'unknown' } });
        enabledMcpServers = [];
        expect(await ops().states(REPO)).toMatchObject({ local: { status: 'off' }, remote: { status: 'off' } });
        // The files are read again each time.
        expect(loadGlobal).toHaveBeenLastCalledWith(true);
    });

    it('needs a repo that is known', async () => {
        await expect(ops().states('')).rejects.toThrow('repo_id is required');
        await expect(ops().states('nobody')).rejects.toThrow('Workspace not found');
        await expect(ops().discoverTools('nobody')).rejects.toThrow('Workspace not found');
    });

    it('is that of a provider other than Copilot, by the server\'s name and headers', async () => {
        const headers = { 'X-Repo': 'one' };
        globalServers({ myapi: { type: 'http', url: 'https://api.example/mcp', headers } });
        const getAuthInfo = vi.fn().mockReturnValue({ status: 'authenticated', expiresAt: 123 });
        const claude = ops({ createCopilotMcpClient: undefined, mcpTokenStore: { provider: 'claude', location: 'file', getAuthInfo, getAccessToken: vi.fn(), clear: vi.fn() } as never });
        expect(await claude.states(REPO)).toEqual({ myapi: { status: 'ok', authStatus: 'authenticated', authExpiresAt: 123 } });
        expect(getAuthInfo).toHaveBeenCalledWith('https://api.example/mcp', 'http', { name: 'myapi', headers });
        expect(readAuth).not.toHaveBeenCalled();
        // One without a store of tokens is not known, whatever Copilot has.
        readAuth.mockReturnValue({ status: 'authenticated' });
        expect(await ops({ createCopilotMcpClient: undefined }).states(REPO)).toMatchObject({ myapi: { authStatus: 'unknown' } });
    });

    it('follows the last connection to exactly that server, not an earlier refusal', async () => {
        const config = { type: 'http', url: 'https://resource.example/mcp', headers: { 'X-Repository': 'one' }, tools: ['read'] };
        loadWorkspace.mockReturnValue({ mcpServers: { remote: config, disabled: { ...config, enabled: false } } });
        const list = vi.fn().mockResolvedValueOnce({ servers: [{ name: 'remote', status: 'needs-auth' }] })
            .mockResolvedValue({ servers: [{ name: 'remote', status: 'connected' }] });
        const listTools = vi.fn().mockResolvedValue({ tools: [{ name: 'read' }] });
        const schema = { type: 'object' };
        const getCurrentMetadata = vi.fn().mockResolvedValue({ tools: [{ mcpServerName: 'remote', mcpToolName: 'read', input_schema: schema }] });
        const disconnect = vi.fn(), stop = vi.fn(), login = vi.fn();
        const createSession = vi.fn().mockResolvedValue({ disconnect, rpc: { mcp: { list, listTools, oauth: { login } }, tools: { getCurrentMetadata } } });
        createClient.mockResolvedValue({ createSession, stop });
        const { states, discoverTools } = ops();

        expect(await discoverTools(REPO)).toMatchObject({ remote: { status: 'error', errorKind: 'auth', error: expect.stringMatching(/Authenticate/) } });
        expect((await states(REPO)).remote).toMatchObject({ status: 'auth', authStatus: 'required' });
        expect(await discoverTools(REPO)).toMatchObject({ remote: { status: 'ok', tools: [{ name: 'read', inputSchema: schema }] } });
        expect(await states(REPO)).toMatchObject({ remote: { status: 'ok', authStatus: 'unknown' }, disabled: { status: 'off' } });
        expect(listTools).toHaveBeenCalledWith({ serverName: 'remote' });
        expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: { remote: config }, disabledMcpServers: ['disabled'] }));
        expect(login).not.toHaveBeenCalled();
        expect(disconnect).toHaveBeenCalledTimes(2);
        expect(stop).toHaveBeenCalledTimes(2);
        config.headers['X-Repository'] = 'two';
        expect((await states(REPO)).remote).toMatchObject({ status: 'unknown' });
    });
});
