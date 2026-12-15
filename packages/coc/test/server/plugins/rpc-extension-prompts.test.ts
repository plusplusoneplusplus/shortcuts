import { describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService } from '@plusplusoneplusplus/coc-api';
import { createExtensionService } from '../../../src/server/rpc/extension-service';

describe('Connect RPC: ExtensionService (built-in prompts)', () => {
    const rpc = createClient(ExtensionService, createRouterTransport(router => {
        router.service(ExtensionService, createExtensionService({ dataDir: '/unused', isEnabled: () => false, skills: undefined as never }));
    }));
    const PROMPT = [ExtensionKind.PROMPT];
    const codeOf = async (p: Promise<unknown>) => { try { await p; return undefined; } catch (e) { return ConnectError.from(e).code; } };

    it('lists the built-in prompts on their own', async () => {
        const { extensions } = await rpc.listExtensions({ kinds: PROMPT });
        expect(extensions.map(e => e.id).sort()).toEqual([
            'prompt:follow-up-suggestions', 'prompt:plan-generation', 'prompt:read-only-mode', 'prompt:skill-prompt-wrapper', 'prompt:task-creation',
        ]);
        const readOnly = extensions.find(e => e.id === 'prompt:read-only-mode')!;
        expect(readOnly).toMatchObject({ kind: ExtensionKind.PROMPT, name: 'Read-only Mode', installed: true });
        expect(readOnly.prompt).toMatchObject({ group: 'Pipeline' });
        expect(readOnly.prompt!.text.length).toBeGreaterThan(0);
        expect(await codeOf(rpc.listExtensions({ kinds: [ExtensionKind.PROMPT, ExtensionKind.PLUGIN] }))).toBe(Code.InvalidArgument);
    });

    it('gets one prompt and refuses changes', async () => {
        expect((await rpc.getExtension({ id: 'prompt:task-creation' })).extension?.name).toBe('Task Creation');
        expect(await codeOf(rpc.getExtension({ id: 'prompt:nope' }))).toBe(Code.NotFound);
        expect(await codeOf(rpc.updateExtension({ extension: { id: 'prompt:task-creation' }, updateMask: { paths: ['description'] } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.deleteExtension({ id: 'prompt:task-creation' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.installExtension({ kind: ExtensionKind.PROMPT, source: 'x' }))).toBe(Code.InvalidArgument);
    });
});
