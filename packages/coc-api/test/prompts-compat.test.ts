import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExtensionKind, ExtensionService, createCocClient, createCocTransport, createPromptsFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createPromptsFacade (Admin > Prompts REST shape over ExtensionService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const rpc = () => createCocClient(ExtensionService, createCocTransport({ baseUrl: server.url }));

    it('lists prompts by id', async () => {
        const all = await createPromptsFacade(rpc()).getPrompts();
        expect(Object.keys(all)).toEqual(['read-only-mode', 'task-creation', 'follow-up-suggestions']);
        expect(all['task-creation']).toEqual({
            id: 'task-creation', title: 'Task Creation', group: 'Pipeline', source: 'mock', description: 'Task Creation (mock)',
            text: "Can you draft a plan given user's ask: ${description}",
        });
    });

    it('is read-only and listed on its own', async () => {
        expect((await rpc().getExtension({ id: 'prompt:read-only-mode' })).extension?.prompt?.text).toBe('Do not edit files in this turn.');
        await expect(rpc().getExtension({ id: 'prompt:nope' })).rejects.toThrow(/not found/);
        await expect(rpc().updateExtension({ extension: { id: 'prompt:task-creation' }, updateMask: { paths: ['description'] } })).rejects.toThrow(/read-only/);
        await expect(rpc().deleteExtension({ id: 'prompt:task-creation' })).rejects.toThrow(/read-only/);
        await expect(rpc().installExtension({ kind: ExtensionKind.PROMPT, source: 'x' })).rejects.toThrow(/not installed/);
        await expect(rpc().listExtensions({ kinds: [ExtensionKind.PROMPT, ExtensionKind.PLUGIN] })).rejects.toThrow(/on their own/);
    });
});
