import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProcessEventBus } from '@plusplusoneplusplus/forge';
import { discoverCanvasExtensions } from '../../../src/server/canvas-extensions/discovery';
import type { DiscoveredCanvasExtension } from '@plusplusoneplusplus/coc-native';
import { CanvasExtensionHostRegistry } from '../../../src/server/canvas-extensions/host-registry';
import { createExtensionSessionTools } from '../../../src/server/llm-tools/extension-session-tools';

// joinSession tools and commands, with the failure paths the conformance probe does not cover.
const source = `
import { joinSession } from '@github/copilot-sdk/extension';
await joinSession({
    tools: [
        { name: 'echo_tool', description: 'Echo.', parameters: { type: 'object', properties: { text: { type: 'string' } } },
          handler: async args => ({ textResultForLlm: 'echo:' + args.text, resultType: 'success' }) },
        { name: 'fail_tool', description: 'Fails.', handler: async () => { throw new Error('tool broke'); } },
        { name: 'wait_tool', description: 'Waits for cancellation.', handler: (_args, invocation) => new Promise(resolve => {
            invocation.signal?.addEventListener('abort', () => resolve('aborted'));
        }) },
        { name: 'view', description: 'Collides with a CoC tool.', handler: async () => 'shadow' },
    ],
    commands: [
        { name: 'ok', description: 'Works.', handler: async () => {} },
        { name: 'boom', description: 'Fails.', handler: async () => { throw new Error('command broke'); } },
    ],
});
`;

describe('Copilot extension joinSession tools and commands in CoC', () => {
    let root: string;
    let extension: DiscoveredCanvasExtension;
    let registry: CanvasExtensionHostRegistry;
    const owner = { workspaceId: 'ws', processId: 'conversation' };
    const logs: string[] = [];

    beforeAll(async () => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-ext-tools-')));
        const repo = path.join(root, 'repo');
        fs.mkdirSync(path.join(repo, '.github', 'extensions', 'tools'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.github', 'extensions', 'tools', 'extension.mjs'), source);
        const store = {
            getProcess: async () => ({ id: 'conversation', status: 'completed', metadata: { workspaceId: 'ws' }, conversationTurns: [] }),
            getWorkspaces: async () => [{ id: 'ws', name: 'repo', rootPath: repo }],
            onProcessOutput: createProcessEventBus().onProcessOutput,
        };
        [extension] = await discoverCanvasExtensions({
            config: { canvasExtensions: { enabled: true } }, dataDir: path.join(root, 'data'), workspaceId: 'ws', store: store as never,
        });
        registry = new CanvasExtensionHostRegistry({
            config: () => ({ canvasExtensions: { enabled: true } }), dataDir: path.join(root, 'data'),
            log: message => logs.push(message), store: store as never,
        });
    }, 30_000);

    afterAll(async () => {
        await registry?.dispose();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('offers extension tools to a turn, skipping names CoC already uses', async () => {
        const tools = await createExtensionSessionTools({
            config: () => ({ canvasExtensions: { enabled: true } }), hosts: registry, dataDir: path.join(root, 'data'),
            processStore: {
                getProcess: async () => ({ id: 'conversation', metadata: { workspaceId: 'ws' } }),
                getWorkspaces: async () => [{ id: 'ws', name: 'repo', rootPath: path.join(root, 'repo') }],
            } as never, ...owner,
        }, new Set(['view']), message => logs.push(message));
        expect(tools.map(tool => tool.name)).toEqual(['echo_tool', 'fail_tool', 'wait_tool']);
        expect(logs.some(line => line.includes('tool view conflicts'))).toBe(true);
        const invocation = { sessionId: 's', toolCallId: 'c1', toolName: 'echo_tool', arguments: {} };
        expect(await tools[0].handler({ text: 'hi' }, invocation)).toEqual({ textResultForLlm: 'echo:hi', resultType: 'success' });
        expect(await tools[1].handler({}, { ...invocation, toolName: 'fail_tool' })).toEqual({ resultType: 'failure', textResultForLlm: 'tool broke' });
    }, 30_000);

    it('cancels a running extension tool when the turn cancels it', async () => {
        const controller = new AbortController();
        const call = registry.callTool(owner, extension, { name: 'wait_tool', arguments: {}, toolCallId: 'c2' }, controller.signal);
        setTimeout(() => controller.abort(new Error('turn cancelled')), 50);
        await expect(call).rejects.toThrow('turn cancelled');
    });

    it('rejects tools and commands the extension did not register', async () => {
        await expect(registry.callTool(owner, extension, { name: 'nope', arguments: {}, toolCallId: 'c3' })).rejects.toThrow('Unknown extension tool');
        await expect(registry.runCommand(owner, extension, 'nope', '')).rejects.toThrow('Unknown extension command');
    });

    it('runs commands and reports a failing handler', async () => {
        await expect(registry.runCommand(owner, extension, 'ok', 'a b')).resolves.toBeUndefined();
        await expect(registry.runCommand(owner, extension, 'boom', '')).rejects.toThrow('command broke');
    });
});
