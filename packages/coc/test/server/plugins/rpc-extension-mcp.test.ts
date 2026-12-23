import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService } from '@plusplusoneplusplus/coc-api';
import { setHomeDirectoryOverride } from '../../../src/agents';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createMcpExtensions } from '../../../src/server/rpc/mcp-extensions';
import { createMcpConfigOps } from '../../../src/server/routes/mcp-config-ops';
import { createMockProcessStore } from '../helpers/mock-process-store';

describe('Connect RPC: ExtensionService (MCP servers)', () => {
    let tmp: string;
    let repo: string;
    let rpc: ReturnType<typeof createClient<typeof ExtensionService>>;
    const MCP = [ExtensionKind.MCP_SERVER];

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-ext-mcp-'));
        const home = path.join(tmp, 'home');
        repo = path.join(tmp, 'repo');
        fs.mkdirSync(path.join(home, '.copilot'), { recursive: true });
        fs.writeFileSync(path.join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://example.com/mcp' } } }));
        fs.mkdirSync(path.join(repo, '.vscode'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.vscode', 'mcp.json'), JSON.stringify({ servers: { docs: { command: 'docs-mcp', args: ['--x'], env: { TOKEN: 'secret' } } } }));
        setHomeDirectoryOverride(home);
        const dataDir = path.join(tmp, 'data');
        const store = createMockProcessStore();
        const ws = { id: 'r', name: 'R', rootPath: repo };
        vi.mocked(store.getWorkspaces).mockResolvedValue([ws]);
        vi.mocked(store.updateWorkspace).mockImplementation(async (_id: string, updates: object) => Object.assign(ws, updates));
        const mcp = createMcpExtensions(createMcpConfigOps({ store, dataDir }));
        const transport = createRouterTransport(router => {
            router.service(ExtensionService, createExtensionService({ dataDir, isEnabled: () => false, skills: undefined as never, mcp }));
        });
        rpc = createClient(ExtensionService, transport);
    });

    afterEach(() => {
        setHomeDirectoryOverride(null);
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('needs a repo and lists MCP servers on their own', async () => {
        await expect(rpc.listExtensions({ kinds: MCP })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.listExtensions({ kinds: [...MCP, ExtensionKind.SKILL], repoId: 'r' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(rpc.listExtensions({ kinds: MCP, repoId: 'ghost' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('lists servers with their config files and reads one with its env names', async () => {
        const res = await rpc.listExtensions({ kinds: MCP, repoId: 'r' });
        expect(res.extensions.map(x => [x.id, x.mcp?.transport, x.mcp?.source, x.enabled]).sort()).toEqual([
            ['mcp:docs', 'stdio', 'workspace', true], ['mcp:github', 'http', 'global', true],
        ]);
        expect(res.mcpSources.map(s => [s.scope, s.servers.map(x => x.name)])).toEqual([['global', ['github']], ['workspace', ['docs']]]);
        expect(res.mcpPolicy).toMatchObject({ serversRestricted: false, toolsRestricted: false });
        const { extension } = await rpc.getExtension({ id: 'mcp:docs', repoId: 'r' });
        expect(extension?.mcp).toMatchObject({ args: ['--x'], envKeys: ['TOKEN'], env: {}, source: 'workspace' });
    });

    it('patches the policy field by field, adds, edits and deletes a server', async () => {
        const policy = await rpc.updateExtension({
            repoId: 'r', updateMask: { paths: ['mcp_policy.enabled_servers'] },
            extension: { kind: ExtensionKind.MCP_SERVER, mcpPolicy: { serversRestricted: true, enabledServers: ['docs'] } },
        });
        expect(policy.extension?.mcpPolicy).toMatchObject({ serversRestricted: true, enabledServers: ['docs'], toolsRestricted: false });
        const listed = await rpc.listExtensions({ kinds: MCP, repoId: 'r' });
        expect(listed.extensions.find(x => x.name === 'github')?.mcp?.status).toBe('off');
        await expect(rpc.updateExtension({ repoId: 'r', updateMask: { paths: ['description'] }, extension: { kind: ExtensionKind.MCP_SERVER } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });

        await rpc.installExtension({ kind: ExtensionKind.MCP_SERVER, repoId: 'r', extension: { name: 'lint', mcp: { transport: 'stdio', command: 'lint-mcp', source: 'workspace' } } });
        await expect(rpc.installExtension({ kind: ExtensionKind.MCP_SERVER, repoId: 'r', extension: { name: 'lint', mcp: { transport: 'stdio', command: 'x' } } }))
            .rejects.toMatchObject({ code: Code.AlreadyExists });
        await rpc.updateExtension({ repoId: 'r', updateMask: { paths: ['description', 'mcp.tool_scope'] }, extension: { id: 'mcp:lint', description: 'Lint', mcp: { toolScope: 'readonly' } } });
        expect((await rpc.getExtension({ id: 'mcp:lint', repoId: 'r' })).extension).toMatchObject({ description: 'Lint', mcp: { toolScope: 'readonly' } });
        await expect(rpc.updateExtension({ repoId: 'r', updateMask: { paths: ['mcp.url'] }, extension: { id: 'mcp:lint' } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await rpc.deleteExtension({ id: 'mcp:lint', repoId: 'r' });
        await expect(rpc.getExtension({ id: 'mcp:lint', repoId: 'r' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('never saves over a config file it cannot read, nor loses a server that moves', async () => {
        const [own, global] = [path.join(repo, '.vscode', 'mcp.json'), path.join(tmp, 'home', '.copilot', 'mcp-config.json')];
        const damaged = '{ // mine\n "servers": { "kept": { "command": "x" } } }';
        const add = (source: string) => rpc.installExtension({ kind: ExtensionKind.MCP_SERVER, repoId: 'r', extension: { name: 'lint', mcp: { transport: 'stdio', command: 'lint-mcp', source } } });
        const move = () => rpc.updateExtension({ repoId: 'r', updateMask: { paths: ['mcp.source'] }, extension: { id: 'mcp:docs', mcp: { source: 'global' } } });
        const defined = fs.readFileSync(own, 'utf-8');
        for (const text of [damaged, '[]', '{"mcpServers":[],"servers":[]}']) {
            fs.writeFileSync(own, text);
            await expect(add('workspace')).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect(fs.readFileSync(own, 'utf-8')).toBe(text);
            fs.writeFileSync(own, defined);
            fs.writeFileSync(global, text);
            await expect(move()).rejects.toMatchObject({ code: Code.FailedPrecondition });
            expect([fs.readFileSync(global, 'utf-8'), fs.readFileSync(own, 'utf-8')]).toEqual([text, defined]);
        }
        fs.rmSync(global);
        await move();
        expect(JSON.parse(fs.readFileSync(global, 'utf-8')).mcpServers.docs.command).toBe('docs-mcp');
        expect(JSON.parse(fs.readFileSync(own, 'utf-8')).servers).toEqual({});
    });

    it('switches one server off and on in its own config', async () => {
        const off = async (on: boolean) => rpc.updateExtension({ repoId: 'r', updateMask: { paths: ['enabled'] }, extension: { id: 'mcp:docs', enabled: on } });
        await off(false);
        expect(JSON.parse(fs.readFileSync(path.join(repo, '.vscode', 'mcp.json'), 'utf-8')).servers.docs.enabled).toBe(false);
        let listed = await rpc.listExtensions({ kinds: MCP, repoId: 'r', refresh: true });
        expect(listed.extensions.find(x => x.name === 'docs')).toMatchObject({ enabled: false, mcp: { status: 'off' } });
        await off(true);
        expect(JSON.parse(fs.readFileSync(path.join(repo, '.vscode', 'mcp.json'), 'utf-8')).servers.docs).not.toHaveProperty('enabled');
        listed = await rpc.listExtensions({ kinds: MCP, repoId: 'r', refresh: true });
        expect(listed.extensions.find(x => x.name === 'docs')?.enabled).toBe(true);
    });
});
