import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService } from '@plusplusoneplusplus/coc-api';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createLlmToolExtensions } from '../../../src/server/rpc/llm-tool-extensions';
import { createLlmToolsConfigOps } from '../../../src/server/llm-tools/llm-tools-config-ops';
import { readRepoPreferences } from '../../../src/server/preferences-handler';
import { createMockProcessStore } from '../helpers/mock-process-store';

describe('Connect RPC: ExtensionService (LLM tools)', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-llm-tools-'));
    afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const store = createMockProcessStore({ initialWorkspaces: [{ id: 'repo', name: 'Repo', rootPath: dataDir }] });
    const llmTools = createLlmToolExtensions(createLlmToolsConfigOps({ store, dataDir }));
    const rpc = createClient(ExtensionService, createRouterTransport(router => {
        router.service(ExtensionService, createExtensionService({ dataDir, isEnabled: () => false, skills: undefined as never, llmTools }));
    }));
    const TOOL = [ExtensionKind.LLM_TOOL];
    const codeOf = async (p: Promise<unknown>) => { try { await p; return undefined; } catch (e) { return ConnectError.from(e).code; } };

    it('lists the built-in tools with the repo policy, on their own', async () => {
        const res = await rpc.listExtensions({ kinds: TOOL, repoId: 'repo' });
        const askUser = res.extensions.find(e => e.id === 'tool:ask_user')!;
        expect(askUser).toMatchObject({ kind: ExtensionKind.LLM_TOOL, name: 'ask_user', installed: true });
        expect(askUser.llmTool).toMatchObject({ approvalGateable: false, approvalRequired: false });
        expect(res.llmToolPolicy?.disabled).toEqual(res.extensions.filter(e => !e.enabled).map(e => e.name));
        expect(await codeOf(rpc.listExtensions({ kinds: [ExtensionKind.LLM_TOOL, ExtensionKind.PLUGIN], repoId: 'repo' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.listExtensions({ kinds: TOOL, repoId: 'nope' }))).toBe(Code.NotFound);
        expect(await codeOf(rpc.listExtensions({ kinds: TOOL }))).toBe(Code.InvalidArgument);
    });

    it('updates the lists by mask, leaving the other list alone', async () => {
        await rpc.updateExtension({
            repoId: 'repo',
            extension: { kind: ExtensionKind.LLM_TOOL, llmToolPolicy: { disabled: ['ask_user'], approvalRequired: ['ignored'] } },
            updateMask: { paths: ['llm_tool_policy.disabled'] },
        });
        expect(readRepoPreferences(dataDir, 'repo').disabledLlmTools).toEqual(['ask_user']);
        const tool = (await rpc.getExtension({ id: 'tool:ask_user', repoId: 'repo' })).extension!;
        expect(tool.enabled).toBe(false);
        expect((await rpc.listExtensions({ kinds: TOOL, repoId: 'repo' })).llmToolPolicy?.approvalRequired).toEqual([]);
    });

    it('refuses per-tool ids, other masks, install and delete', async () => {
        expect(await codeOf(rpc.getExtension({ id: 'tool:nope', repoId: 'repo' }))).toBe(Code.NotFound);
        expect(await codeOf(rpc.updateExtension({ repoId: 'repo', extension: { id: 'tool:ask_user' }, updateMask: { paths: ['enabled'] } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.updateExtension({ repoId: 'repo', extension: { kind: ExtensionKind.LLM_TOOL }, updateMask: { paths: ['description'] } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.updateExtension({ repoId: 'repo', extension: { kind: ExtensionKind.LLM_TOOL }, updateMask: { paths: [] } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.installExtension({ kind: ExtensionKind.LLM_TOOL, source: 'x' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.deleteExtension({ id: 'tool:ask_user' }))).toBe(Code.InvalidArgument);
    });
});
