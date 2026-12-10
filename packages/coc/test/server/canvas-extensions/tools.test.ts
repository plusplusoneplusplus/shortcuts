import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { RepoQueueRegistry, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { MultiRepoQueueRouter } from '../../../src/server/queue/multi-repo-queue-router';
import { CanvasExtensionHostRegistry } from '../../../src/server/canvas-extensions/host-registry';
import { listCanvasMcpServers } from '../../../src/server/canvas-extensions/mcp-server-list';
import type { DiscoveredCanvasExtension } from '../../../src/server/canvas-extensions/discovery';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { buildSearchConversationsAddon } from '../../../src/server/executors/prompt-builder';

// Owner tools reach the bundle through an addon that every owner context builds.
vi.mock('../../../src/server/executors/prompt-builder', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/executors/prompt-builder')>(),
    buildSearchConversationsAddon: vi.fn(),
}));
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { safeRm } from '../../helpers/safe-rm';
import { executeCanvasTool, getCanvasTools } from '../../../src/server/canvas-extensions/tools';
import type { OwnerScriptRunner } from '../../../src/server/executors/owner-script-runner';
import type { Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { CONFIG_FILE_NAME } from '../../../src/config';

describe('unmodified standard SDK extensions use owner tools transparently', () => {
    let root: string;
    let store: SqliteProcessStore;
    let router: MultiRepoQueueRouter;
    let hosts: CanvasExtensionHostRegistry;
    const sdk = createMockSDKService();
    const owner = { workspaceId: 'workspace-a', processId: 'chat-a' };
    const instance = { canvasId: 'native-tools', instanceId: 'native-instance' };
    let extension: DiscoveredCanvasExtension;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'native-canvas-'));
        const repo = path.join(root, 'repo');
        await fs.mkdir(path.join(repo, '.vscode'), { recursive: true });
        await fs.writeFile(path.join(repo, '.vscode', 'mcp.json'), JSON.stringify({ servers: {
            alpha: { command: process.execPath, args: [path.resolve('test/server/llm-tools/fixtures/fake-mcp-server.cjs')] },
        } }));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.registerWorkspace({ id: owner.workspaceId, name: 'Workspace', rootPath: repo,
            enabledMcpServers: ['alpha'] });
        await store.addProcess({ id: owner.processId, type: 'chat', status: 'completed', startTime: new Date(),
            workingDirectory: repo, promptPreview: 'Native SDK tools',
            metadata: { ...owner, mode: 'ask', provider: 'copilot' } });
        writeRepoPreferences(root, owner.workspaceId, { disabledLlmTools: [], enabledMcpTools: { alpha: ['echo', 'fail', 'pid'] } });
        const actual = await vi.importActual<typeof import('../../../src/server/executors/prompt-builder')>(
            '../../../src/server/executors/prompt-builder');
        vi.mocked(buildSearchConversationsAddon).mockImplementation(actual.buildSearchConversationsAddon);
        router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, {
            dataDir: root, autoStart: false, aiService: sdk.service,
        });
        extension = {
            extensionKey: 'workspace-a:native-tools', ownerWorkspaceId: owner.workspaceId, name: 'native-tools',
            extensionPath: path.resolve('test/fixtures/canvas-extensions/native-tools/extension.mjs'),
            cwd: repo, contentHash: 'native-fixture',
        };
        hosts = new CanvasExtensionHostRegistry({
            config: () => ({ canvasExtensions: { enabled: true } }), store, dataDir: root, log: vi.fn(),
            getOwnerScriptRunner: () => router.runOwnerScript,
            listMcpServers: owner => listCanvasMcpServers({ store, dataDir: root, workspaceId: owner.workspaceId }),
        });
        await hosts.open(owner, extension, instance);
    });

    afterEach(async () => {
        await hosts.dispose();
        router.dispose();
        store.close();
        sdk.resetAll();
        await safeRm(root);
    });

    const invoke = (actionName: string, input?: Record<string, unknown>) =>
        hosts.invoke(owner, extension, { instanceId: instance.instanceId, actionName, input });

    it('discovers raw MCP names and schemas without a captured provider turn or CoC imports', async () => {
        await expect(invoke('initialize')).resolves.toEqual({});
        const metadata = await invoke('metadata') as { tools: { name: string }[] };
        expect(metadata.tools).toEqual(expect.arrayContaining([
            { name: 'alpha-echo', description: 'Echo the text back', mcpServerName: 'alpha', mcpToolName: 'echo',
                input_schema: { type: 'object', properties: { text: { type: 'string' } } } },
            { name: 'alpha-pid', description: 'Return the server process id', mcpServerName: 'alpha', mcpToolName: 'pid',
                input_schema: { type: 'object' } },
            { name: 'alpha-fail', description: 'Always fails', mcpServerName: 'alpha', mcpToolName: 'fail',
                input_schema: { type: 'object' } },
        ]));
        expect(metadata.tools.map(tool => tool.name)).toContain('get_conversation');
        expect(metadata.tools.map(tool => tool.name)).not.toEqual(expect.arrayContaining(['bash', 'ask_user', 'run_tool_script']));
        const result = await invoke('execute', { name: 'get_conversation',
            arguments: { processId: owner.processId, includeToolCalls: false } });
        expect(result).toMatchObject({ resultType: 'success', textResultForLlm: expect.stringContaining(owner.processId) });
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it('executes SDK tools with complete success and failure envelopes and disposes clients', async () => {
        await expect(invoke('execute', { name: 'alpha-echo', arguments: { text: 'native' } })).resolves.toEqual({
            resultType: 'success', textResultForLlm: 'echo:native',
            content: [{ type: 'text', text: 'echo:native' }],
            structuredContent: { content: [{ type: 'text', text: 'echo:native' }] },
        });
        await expect(invoke('execute', { name: 'alpha-fail', arguments: {} })).resolves.toMatchObject({
            resultType: 'failure', error: 'boom from fail', textResultForLlm: 'boom from fail',
        });
        const result = await invoke('execute', { name: 'alpha-pid', arguments: {} }) as { textResultForLlm: string };
        await vi.waitFor(() => expect(() => process.kill(Number(result.textResultForLlm), 0)).toThrow());
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it('discovers executable CoC tools with schemas before a turn even without enabled MCP servers', async () => {
        await store.updateWorkspace(owner.workspaceId, { enabledMcpServers: [] });
        const metadata = await invoke('metadata') as { tools: { name: string; input_schema?: unknown }[] };
        expect(metadata.tools).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'get_conversation', input_schema: expect.objectContaining({ type: 'object' }) }),
        ]));
        expect(metadata.tools.some(tool => tool.name.startsWith('alpha-'))).toBe(false);
        await expect(invoke('execute', { name: 'get_conversation', arguments: { processId: owner.processId } }))
            .resolves.toMatchObject({ resultType: 'success' });
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it('uses the group owner catalog and live member MCP servers without granting member ownership', async () => {
        const memberRoot = path.join(root, 'member-b');
        await fs.mkdir(path.join(memberRoot, '.vscode'), { recursive: true });
        await fs.writeFile(path.join(memberRoot, '.vscode', 'mcp.json'), JSON.stringify({ servers: {
            beta: { command: process.execPath, args: [path.resolve('test/server/llm-tools/fixtures/fake-mcp-server.cjs')] },
        } }));
        await store.registerWorkspace({ id: 'workspace-b', name: 'Member B', rootPath: memberRoot,
            enabledMcpServers: ['beta'] });
        const group = await createRepoGroup(root, store, { name: 'Test group', members: [owner.workspaceId, 'workspace-b'] });
        await store.updateWorkspace(group.id, { enabledMcpServers: ['alpha', 'beta'] });
        const groupOwner = { workspaceId: group.id, processId: 'group-chat' };
        await store.addProcess({ id: groupOwner.processId, type: 'chat', status: 'completed', startTime: new Date(),
            workingDirectory: group.rootPath, promptPreview: 'Group tools',
            metadata: { ...groupOwner, mode: 'ask', provider: 'copilot' } });
        writeRepoPreferences(root, group.id, { disabledLlmTools: [],
            enabledMcpTools: { alpha: ['echo'], beta: ['echo'] } });
        await hosts.open(groupOwner, extension, instance);
        const groupInvoke = (actionName: string, input?: Record<string, unknown>) =>
            hosts.invoke(groupOwner, extension, { instanceId: instance.instanceId, actionName, input });
        const metadata = await groupInvoke('metadata') as { tools: { name: string }[] };
        expect(metadata.tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
            'get_conversation', 'alpha-echo', 'beta-echo',
        ]));
        await expect(groupInvoke('execute', { name: 'beta-echo', arguments: { text: 'group' } }))
            .resolves.toMatchObject({ resultType: 'success', textResultForLlm: 'echo:group' });
        await expect(groupInvoke('execute', { name: 'get_conversation', arguments: { processId: groupOwner.processId } }))
            .resolves.toMatchObject({ resultType: 'success', textResultForLlm: expect.stringContaining(groupOwner.processId) });
        await expect(hosts.invoke({ ...groupOwner, workspaceId: owner.workspaceId }, extension, {
            instanceId: instance.instanceId, actionName: 'metadata',
        })).rejects.toThrow('another workspace');
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['success', 'failure', 'denied', 'timeout', 'rejected'] as const)(
        'preserves complete CoC %s results through the same SDK execution API', async resultType => {
            const result = { resultType, textResultForLlm: 'complete text', structuredContent: { rows: [{ value: 1 }] },
                ...(resultType === 'success' ? {} : { error: 'visible failure' }),
                toolTelemetry: { properties: { marker: 'retained' } },
                binaryResultsForLlm: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }] };
            vi.mocked(buildSearchConversationsAddon).mockReturnValue({
                tools: [{ name: 'get_conversation', description: 'Owner tool', handler: async () => result }],
                suffix: '',
            });
            await invoke('metadata');
            await expect(invoke('execute', { name: 'get_conversation', arguments: {} })).resolves.toEqual(result);
            expect(sdk.service.sendMessage).not.toHaveBeenCalled();
        });

    it('preserves structured CoC results and propagates failures without success-shaped fallbacks', async () => {
        const handler = vi.fn<NonNullable<Tool<any>['handler']>>().mockResolvedValueOnce({ rows: [{ value: 1 }] })
            .mockRejectedValueOnce(new Error('handler failure'));
        vi.mocked(buildSearchConversationsAddon).mockReturnValue({
            tools: [{ name: 'get_conversation', description: '', handler }],
            suffix: '',
        });
        await invoke('metadata');
        await expect(invoke('execute', { name: 'get_conversation', arguments: {} })).resolves.toEqual({
            resultType: 'success', textResultForLlm: '{"rows":[{"value":1}]}', structuredContent: { rows: [{ value: 1 }] },
        });
        await expect(invoke('execute', { name: 'get_conversation', arguments: {} })).rejects.toThrow('handler failure');
    });

    it('does not advertise declaration-only or non-scriptable tools as executable CoC tools', async () => {
        vi.mocked(buildSearchConversationsAddon).mockReturnValue({
            tools: [
                { name: 'get_conversation', description: 'Declaration only' },
                { name: 'bash', description: 'Provider tool', handler: async () => 'not executable here' },
                { name: 'ask_user', description: 'Interactive tool', handler: async () => 'not executable here' },
            ], suffix: '',
        });
        const metadata = await invoke('metadata') as { tools: { name: string }[] };
        for (const name of ['get_conversation', 'bash', 'ask_user']) {
            expect(metadata.tools.map(tool => tool.name)).not.toContain(name);
            await expect(invoke('execute', { name, arguments: {} })).rejects.toThrow('unavailable');
        }
    });

    it('cancels an owner CoC handler when its instance closes', async () => {
        let started!: (signal: AbortSignal) => void;
        const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
        vi.mocked(buildSearchConversationsAddon).mockReturnValue({
            tools: [{ name: 'get_conversation', description: '', handler: async (_args, invocation) => {
                const signal = invocation.signal!;
                started(signal);
                return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
            } }], suffix: '',
        });
        await invoke('metadata');
        const pending = invoke('execute', { name: 'get_conversation', arguments: {} });
        const rejected = expect(pending).rejects.toThrow();
        const signal = await ready;
        await hosts.close(owner, extension, instance.instanceId);
        await rejected;
        expect(signal.aborted).toBe(true);
    });

    it('does not rediscover or reconnect unrelated servers per execution, but explicit metadata refresh does', async () => {
        const workspace = (await store.getWorkspaces()).find(workspace => workspace.id === owner.workspaceId)!;
        const configPath = path.join(workspace.rootPath, '.vscode', 'mcp.json');
        const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
        const starts = path.join(root, 'unrelated-starts.txt');
        config.servers.unrelated = {
            command: process.execPath,
            args: ['-e', `
                require('node:fs').appendFileSync(process.env.MCP_STARTS, 'start\\n');
                const { createFakeMcpServer } = require(process.env.MCP_FIXTURE);
                const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
                createFakeMcpServer().connect(new StdioServerTransport());`],
            env: { MCP_STARTS: starts, MCP_FIXTURE: path.resolve('test/server/llm-tools/fixtures/fake-mcp-server.cjs') },
        };
        await fs.writeFile(configPath, JSON.stringify(config));
        await store.updateWorkspace(owner.workspaceId, { enabledMcpServers: ['alpha', 'unrelated'] });
        const runner = vi.spyOn(router, 'runOwnerScript');
        await invoke('metadata');
        expect(await fs.readFile(starts, 'utf8')).toBe('start\n');
        runner.mockClear();
        await expect(invoke('execute', { name: 'alpha-echo', arguments: { text: 'focused' } }))
            .resolves.toMatchObject({ resultType: 'success', textResultForLlm: 'echo:focused' });
        await expect(invoke('execute', { name: 'alpha-fail', arguments: {} }))
            .resolves.toMatchObject({ resultType: 'failure', error: 'boom from fail' });
        expect(runner.mock.calls.map(([request]) => request.toolOperation)).toEqual([
            { kind: 'execute', name: 'mcp_call', arguments: { server: 'alpha', tool: 'echo', args: { text: 'focused' } } },
            { kind: 'execute', name: 'mcp_call', arguments: { server: 'alpha', tool: 'fail', args: {} } },
        ]);
        expect(await fs.readFile(starts, 'utf8')).toBe('start\n');
        await invoke('metadata');
        expect(await fs.readFile(starts, 'utf8')).toBe('start\nstart\n');
    });

    it('rechecks server/tool enablement and unattended approval instead of trusting old metadata', async () => {
        await invoke('metadata');
        writeRepoPreferences(root, owner.workspaceId, { disabledLlmTools: ['get_conversation'] });
        await expect(invoke('execute', { name: 'get_conversation', arguments: { processId: owner.processId } }))
            .rejects.toThrow('Unknown tool');
        writeRepoPreferences(root, owner.workspaceId, { disabledLlmTools: [],
            approvalRequiredLlmTools: ['get_conversation'] });
        await expect(invoke('execute', { name: 'get_conversation', arguments: { processId: owner.processId } }))
            .resolves.toMatchObject({ resultType: 'denied' });
        await expect(invoke('execute', { name: 'alpha-secret', arguments: {} })).rejects.toThrow('unavailable');
        writeRepoPreferences(root, owner.workspaceId, {
            disabledLlmTools: [], enabledMcpTools: { alpha: ['pid'] },
        });
        await expect(invoke('execute', { name: 'alpha-echo', arguments: {} })).rejects.toThrow('tool-not-allowed');
        writeRepoPreferences(root, owner.workspaceId, {
            disabledLlmTools: [], enabledMcpTools: { alpha: ['echo'] }, approvalRequiredLlmTools: ['mcp_call'],
        });
        await expect(invoke('execute', { name: 'alpha-echo', arguments: {} }))
            .resolves.toMatchObject({ resultType: 'denied', error: expect.stringContaining('background script') });
        await store.updateWorkspace(owner.workspaceId, { enabledMcpServers: [] });
        await expect(invoke('execute', { name: 'alpha-echo', arguments: {} })).rejects.toThrow('unavailable');
    });

    it('rejects malformed arguments, foreign owners and archived conversations before dispatch', async () => {
        await expect(invoke('execute', { name: 'alpha-echo', arguments: [] })).rejects.toThrow('object arguments');
        await expect(invoke('wrong-session')).rejects.toThrow('sessionId');
        await expect(hosts.invoke({ ...owner, workspaceId: 'workspace-b' }, extension, {
            instanceId: instance.instanceId, actionName: 'metadata',
        })).rejects.toThrow('workspace is unavailable');
        await store.registerWorkspace({ id: 'workspace-b', name: 'Other workspace', rootPath: path.join(root, 'other-repo') });
        await expect(hosts.invoke({ ...owner, workspaceId: 'workspace-b' }, extension, {
            instanceId: instance.instanceId, actionName: 'metadata',
        })).rejects.toThrow('another workspace');
        const archived = { ...(await store.getProcess(owner.processId, owner.workspaceId))!, archived: true };
        vi.spyOn(store, 'getProcess').mockResolvedValue(archived);
        await expect(invoke('execute', { name: 'alpha-echo', arguments: {} })).rejects.toThrow('archived');
    });

    it('rechecks live MCP scripting flags without disabling independent read-only CoC tools', async () => {
        await invoke('metadata');
        await fs.writeFile(path.join(root, CONFIG_FILE_NAME), 'features:\n  toolScriptingMcp: false\n');
        await expect(invoke('execute', { name: 'alpha-echo', arguments: {} })).rejects.toThrow('Unknown tool: mcp_call');
        await expect(invoke('execute', { name: 'get_conversation', arguments: { processId: owner.processId } }))
            .resolves.toMatchObject({ resultType: 'success' });
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps usable tools when another MCP server fails and exposes its failed status', async () => {
        const workspace = (await store.getWorkspaces()).find(workspace => workspace.id === owner.workspaceId)!;
        const configPath = path.join(workspace.rootPath, '.vscode', 'mcp.json');
        const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
        config.servers.broken = { command: process.execPath, args: [path.join(root, 'missing-server.cjs')] };
        await fs.writeFile(configPath, JSON.stringify(config));
        await store.updateWorkspace(owner.workspaceId, { enabledMcpServers: ['alpha', 'broken'] });
        const metadata = await invoke('metadata') as { tools: { name: string }[] };
        expect(metadata.tools.map(tool => tool.name)).toContain('alpha-echo');
        await expect(invoke('servers')).resolves.toMatchObject({ servers: expect.arrayContaining([
            expect.objectContaining({ name: 'alpha', status: 'connected' }),
            expect.objectContaining({ name: 'broken', status: 'failed', error: expect.stringContaining('Tool discovery failed') }),
        ]) });
        await expect(invoke('execute', { name: 'alpha-echo', arguments: { text: 'available' } }))
            .resolves.toMatchObject({ resultType: 'success', textResultForLlm: 'echo:available' });
    });
});

it('resolves only exact, unambiguous host metadata names without parsing server/tool names', async () => {
    const runner = vi.fn<OwnerScriptRunner>(async () => ({
        ok: true, result: { resultType: 'success', textResultForLlm: 'complete' }, logs: [], callCount: 1,
    }));
    const options = {
        workspaceId: 'workspace-a', processId: 'chat-a', runner, signal: new AbortController().signal,
        listMcpServers: async () => ({ servers: [{ name: 'exact-server', status: 'pending' as const, source: 'workspace' as const }] }),
        assertOwner: async () => {}, onServerStatus: () => {},
    };
    const tool = { name: 'opaque-offered-name', description: '', mcpServerName: 'exact-server', mcpToolName: 'raw-tool' };
    await expect(executeCanvasTool(options, { name: tool.name, arguments: {} }, { tools: [tool] }))
        .resolves.toEqual({ resultType: 'success', textResultForLlm: 'complete' });
    expect(runner.mock.calls[0][0].toolOperation).toEqual({
        kind: 'execute', name: 'mcp_call', arguments: { server: 'exact-server', tool: 'raw-tool', args: {} },
    });

    runner.mockClear();
    await expect(executeCanvasTool(options, { name: 'exact-server-raw-tool', arguments: {} }, { tools: [tool] }))
        .rejects.toThrow('unavailable');
    await expect(executeCanvasTool(options, { name: tool.name, arguments: {} }, { tools: [tool, tool] }))
        .rejects.toThrow('Ambiguous');
    expect(runner).not.toHaveBeenCalled();
});

it('rejects discovery collisions between CoC catalog names and MCP dispatch names', async () => {
    const runner: OwnerScriptRunner = async request => ({
        ok: true, logs: [], calls: [], callCount: 0,
        result: request.toolOperation?.kind === 'list'
            ? [{ name: 'alpha-echo', description: 'CoC tool', inputSchema: { type: 'object' } }]
            : JSON.stringify({ tools: [{ name: 'echo', description: 'MCP tool', inputSchema: { type: 'object' } }] }),
    });
    await expect(getCanvasTools({
        workspaceId: 'workspace-a', processId: 'chat-a', runner, signal: new AbortController().signal,
        listMcpServers: async () => ({ servers: [{ name: 'alpha', status: 'pending', source: 'workspace' }] }),
        assertOwner: async () => {}, onServerStatus: () => {},
    })).rejects.toThrow('Ambiguous extension tool names');
});
