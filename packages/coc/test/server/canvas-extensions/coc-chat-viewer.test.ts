import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { RepoQueueRegistry, type SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { canvasAgent, installExtension, startCanvasExtensions, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
import { MultiRepoQueueRouter } from '../../../src/server/queue/multi-repo-queue-router';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { safeRm } from '../../helpers/safe-rm';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { behindCocServer } from '../../helpers/coc-server-channel';

behindCocServer();

// The repository's own .github/extensions/coc-chat-viewer, run through the real host and owner runtime.
const repoRoot = path.resolve(__dirname, '../../../../..');
const viewer = path.join(repoRoot, '.github', 'extensions', 'coc-chat-viewer');

const owner = { workspaceId: 'workspace-a', processId: 'viewer-chat' };
const target = 'target-chat';
const instance = { canvasId: 'chat-viewer', instanceId: 'instance-1' };

describe('coc-chat-viewer canvas extension', () => {
    let root: string;
    let store: SqliteProcessStore;
    let router: MultiRepoQueueRouter;
    let running: RunningCanvasExtensions;
    let agent: ReturnType<typeof canvasAgent>;
    const sdk = createMockSDKService();
    beforeEach(async () => {
        sdk.resetAll();
        root = await mkdtemp(path.join(tmpdir(), 'coc-chat-viewer-'));
        running = await startCanvasExtensions({ dataDir: root, getOwnerScriptRunner: () => router.runOwnerScript });
        ({ store } = running);
        agent = canvasAgent(running);
        const repo = path.join(root, owner.workspaceId);
        await mkdir(repo);
        installExtension(repo, 'coc-chat-viewer', viewer);
        await store.registerWorkspace({ id: owner.workspaceId, name: owner.workspaceId, rootPath: repo });
        writeRepoPreferences(root, owner.workspaceId, { disabledLlmTools: [] });
        const metadata = { workspaceId: owner.workspaceId, mode: 'ask', provider: 'copilot' };
        await store.addProcess({ id: owner.processId, type: 'chat', status: 'completed', startTime: new Date(),
            promptPreview: 'Viewer', workingDirectory: repo, metadata });
        await store.addProcess({ id: target, type: 'chat', status: 'completed', startTime: new Date(),
            promptPreview: 'Target chat', workingDirectory: repo, metadata,
            conversationTurns: [
                { role: 'user', content: 'What is the capital of France?', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'Paris.', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ] } as never);
        router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, { dataDir: root, autoStart: false, aiService: sdk.service });
    });

    afterEach(async () => {
        router.dispose();
        await running.close();
        await safeRm(root);
    });

    it('loads a transcript through get_conversation from the action and the page', async () => {
        const opened = await agent.open(owner, 'workspace-a:coc-chat-viewer', instance);
        expect(new URL(opened.url).hostname).toBe('127.0.0.1');
        const html = await (await fetch(opened.url)).text();
        expect(() => new vm.Script(/<script>([\s\S]*)<\/script>/.exec(html)![1])).not.toThrow();

        const result = await agent.invoke(owner, { instanceId: instance.instanceId, actionName: 'get_conversation',
            input: { processId: target } }) as { processId: string; totalTurns: number; transcript: string };
        expect(result).toMatchObject({ processId: target, totalTurns: 2 });
        expect(result.transcript).toContain('capital of France');
        expect(result.transcript).toContain('Paris.');

        const response = await fetch(`${opened.url}conversation?id=${target}`);
        expect(response.status).toBe(200);
        expect((await response.json()).transcript).toContain('Paris.');
        expect(sdk.service.sendMessage).not.toHaveBeenCalled();
    });

    it('reports a missing process ID as an error', async () => {
        const opened = await agent.open(owner, 'workspace-a:coc-chat-viewer', instance);
        const response = await fetch(`${opened.url}conversation?id=`);
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain('processId is required');
    });
});
