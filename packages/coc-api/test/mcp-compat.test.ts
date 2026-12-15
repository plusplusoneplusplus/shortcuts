import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExtensionService, createCocClient, createCocTransport, createMcpFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createMcpFacade (REST MCP shapes over ExtensionService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => createMcpFacade(createCocClient(ExtensionService, createCocTransport({ baseUrl: server.url })));
    const ws = 'repo-shortcuts';

    it('reads the config, patches the policy field by field and discovers tools', async () => {
        const m = facade();
        const config = await m.getConfig(ws);
        expect(config.availableServers.map(s => [s.name, s.type, s.source, s.status])).toEqual([
            ['github', 'http', 'global', 'ok'], ['playwright', 'stdio', 'workspace', 'ok'],
        ]);
        expect(config.availableServers[0]).toMatchObject({ url: 'https://api.example.com/mcp', authStatus: 'authenticated', description: 'GitHub issues and PRs' });
        expect(config).toMatchObject({ enabledMcpServers: null, enabledMcpTools: null });
        expect(config.sources.global).toMatchObject({ configPath: '~/.copilot/mcp-config.json', fileExists: true, success: true });
        expect(config.sources.workspace.servers.map(s => s.name)).toEqual(['playwright']);
        expect(config.sources.members).toBeUndefined();

        expect(await m.updateConfig(ws, { enabledMcpTools: { github: ['github_search'] } }))
            .toEqual({ enabledMcpServers: null, enabledMcpTools: { github: ['github_search'] } });
        // Tools stay when only servers are patched.
        expect(await m.updateConfig(ws, { enabledMcpServers: ['github'] }))
            .toEqual({ enabledMcpServers: ['github'], enabledMcpTools: { github: ['github_search'] } });
        expect((await m.getConfig(ws)).availableServers.find(s => s.name === 'playwright')?.status).toBe('off');
        const tools = await m.discoverTools(ws);
        expect(Object.keys(tools.servers)).toEqual(['github']);
        expect(tools.servers.github).toMatchObject({ status: 'ok', tools: [{ name: 'github_search' }] });
        expect(await m.updateConfig(ws, { enabledMcpServers: null, enabledMcpTools: null })).toEqual({ enabledMcpServers: null, enabledMcpTools: null });
        await expect(m.updateConfig(ws, {})).rejects.toThrow(/at least one/);
        // [] means no server on and must not collapse to null; a [] entry turns every tool of that server off.
        expect(await m.updateConfig(ws, { enabledMcpServers: [], enabledMcpTools: { github: [] } }))
            .toEqual({ enabledMcpServers: [], enabledMcpTools: { github: [] } });
        await m.updateConfig(ws, { enabledMcpServers: null, enabledMcpTools: null });
    });

    it('adds, reads, edits, moves and deletes a server', async () => {
        const m = facade();
        expect(await m.add(ws, { name: 'docs', type: 'stdio', command: 'docs-mcp', env: { TOKEN: 'x' }, scope: 'workspace', toolScope: 'readonly' }))
            .toEqual({ name: 'docs', scope: 'workspace' });
        expect(await m.detail(ws, 'docs')).toMatchObject({ envKeys: ['TOKEN'], args: [], toolScope: 'readonly', source: 'workspace' });
        await m.update(ws, 'docs', { description: 'Docs', args: ['--fast'] });
        expect(await m.detail(ws, 'docs')).toMatchObject({ description: 'Docs', args: ['--fast'] });
        expect(await m.migrate(ws, 'docs', 'global')).toEqual({ name: 'docs', scope: 'global' });
        expect((await m.detail(ws, 'docs')).source).toBe('global');
        expect(await m.delete(ws, 'docs')).toEqual({ name: 'docs', deleted: true });
        await expect(m.detail(ws, 'docs')).rejects.toThrow(/not found/);
    });
});
