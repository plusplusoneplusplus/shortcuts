import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startCanvasExtensions, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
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
    let running: RunningCanvasExtensions;
    const extension = { extensionKey: 'ws:tools' };
    const owner = { workspaceId: 'ws', processId: 'conversation' };
    const logs: string[] = [];

    beforeAll(async () => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-ext-tools-')));
        const repo = path.join(root, 'repo');
        fs.mkdirSync(path.join(repo, '.github', 'extensions', 'tools'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.github', 'extensions', 'tools', 'extension.mjs'), source);
        running = await startCanvasExtensions({ dataDir: path.join(root, 'data'), workspaces: [{ id: 'ws', rootPath: repo }] });
        await running.addChat(owner.processId, owner.workspaceId);
    }, 30_000);

    afterAll(async () => {
        await running?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('offers extension tools to a turn, skipping names CoC already uses', async () => {
        const tools = await createExtensionSessionTools({ ...running.runtime, hosts: running.hosts, ...owner }, new Set(['view']), message => logs.push(message));
        expect(tools.map(tool => tool.name)).toEqual(['echo_tool', 'fail_tool', 'wait_tool']);
        expect(logs.some(line => line.includes('tool view conflicts'))).toBe(true);
        const invocation = { sessionId: 's', toolCallId: 'c1', toolName: 'echo_tool', arguments: {} };
        expect(await tools[0].handler({ text: 'hi' }, invocation)).toEqual({ textResultForLlm: 'echo:hi', resultType: 'success' });
        expect(await tools[1].handler({}, { ...invocation, toolName: 'fail_tool' })).toEqual({ resultType: 'failure', textResultForLlm: 'tool broke' });
    }, 30_000);

    it('cancels a running extension tool when the turn cancels it', async () => {
        const controller = new AbortController();
        const call = running.hosts.callTool(owner, extension, { name: 'wait_tool', arguments: {} }, controller.signal);
        setTimeout(() => controller.abort(new Error('turn cancelled')), 50);
        await expect(call).rejects.toThrow('cancelled');
    });

    it('rejects tools and commands the extension did not register', async () => {
        await expect(running.hosts.callTool(owner, extension, { name: 'nope', arguments: {} }))
            .resolves.toMatchObject({ resultType: 'failure', textResultForLlm: expect.stringContaining('Unknown extension tool') });
        await expect(running.hosts.runNamedCommand(owner, 'nope', '')).resolves.toBe(false);
    });

    it('runs commands and reports a failing handler', async () => {
        await expect(running.hosts.runNamedCommand(owner, 'ok', 'a b')).resolves.toBe(true);
        await expect(running.hosts.runNamedCommand(owner, 'boom', '')).rejects.toThrow('command broke');
    });
});
