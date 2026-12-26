import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { createCanvasUpdateNotifier } from '../../../src/server/canvas/canvas-update-notifier';
import { notingCounter, startCanvasExtensions, type NotingExtension, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
import { readCanvasExtensionInstance } from '@plusplusoneplusplus/coc-native';
import { createCanvasExtensionOps, type CanvasExtensionOps } from '../../../src/server/canvas-extensions/canvas-extension-ops';
import { parseDocumentId, recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { openExtensionCanvas } from '../../../src/server/rpc/open-extension-canvas';
import { FileService } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';

vi.mock('os', async importOriginal => {
    const actual = await importOriginal<typeof import('os')>();
    return { ...actual, homedir: vi.fn(actual.homedir) };
});

const owner = { workspaceId: 'repo-a', processId: 'chat-a' };

/** Connect error codes as the old route statuses, so the scenarios read as before. */
const STATUS: Record<string, number> = { not_found: 404, invalid_argument: 400, failed_precondition: 422 };

/** A Connect JSON call, answered in the old REST shape: `{ success, canvasId, ... }` or `{ success: false, error }`. */
async function rpc(url: string, body: unknown, signal?: AbortSignal) {
    const response = await fetch(url, {
        method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, ...(signal ? { signal } : {}),
    });
    const json = await response.json() as Record<string, any>;
    if (!response.ok) {
        return { status: STATUS[json.code] ?? response.status, json: async () => ({ success: false, error: { message: json.message } }) };
    }
    return { status: 200, json: async () => json };
}

describe('persisted canvas extension reopening over FileService.RunCanvas', () => {
    let root: string, repo: string, enabled: boolean, baseUrl: string;
    let processStore: SqliteProcessStore, canvasStore: CanvasStore, running: RunningCanvasExtensions, server: Server;
    let counter: NotingExtension;
    let emit: ReturnType<typeof vi.spyOn>;
    const starts = () => counter.noted('start');
    const closeByAgent = () => running.hosts.tools(owner).find(tool => tool.name === 'manage_canvas')!.handler({ action: 'close', instanceId: 'saved-instance' }, {} as never);
    async function addConversation(scope = owner) {
        await running.addChat(scope.processId, scope.workspaceId);
    }
    function saved(scope = owner, extensionKey = 'repo-a:counter') {
        return canvasStore.createCanvas({
            ...scope, type: 'copilot-extension', title: 'Saved counter', content: JSON.stringify({
                extensionKey, canvasId: 'counter', instanceId: 'saved-instance',
                input: { count: 7 }, title: 'Saved counter',
            }),
        });
    }
    const opened = (json: Record<string, any>) => json.file ? {
        success: true, canvasId: (parseDocumentId(json.file.path) as { artifactId: string }).artifactId,
        instanceId: json.instanceId, title: json.file.name, url: json.url, embed: json.embed, extensionKey: json.extensionKey,
    } : json;
    /** Reopens a saved canvas; `action` 'reload' restarts the extension. Extra body fields are ignored, as before. */
    async function post(canvasId: string, workspaceId = owner.workspaceId, _body?: unknown, action = 'open', signal?: AbortSignal) {
        const response = await rpc(`${baseUrl}/rpc/coc.v1.FileService/RunCanvas`, {
            root: { kind: 'ROOT_KIND_ARTIFACTS' }, path: recordDocumentId(workspaceId, canvasId),
            openExtension: action === 'reload' ? { reload: true } : {},
        }, signal);
        return { status: response.status, json: async () => opened(await response.json()) };
    }
    beforeEach(async () => {
        enabled = true;
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-reopen-')));
        repo = path.join(root, 'repo');
        const folder = path.join(repo, '.github', 'extensions', 'counter');
        fs.mkdirSync(folder, { recursive: true });
        counter = notingCounter(root);
        fs.writeFileSync(path.join(folder, 'extension.mjs'), counter.source);
        vi.mocked(os.homedir).mockReturnValue(path.join(root, 'home'));
        running = await startCanvasExtensions({
            dataDir: root, enabled: () => enabled, workspaces: [{ id: owner.workspaceId, rootPath: repo }],
            notifier: { canvasUpdated: (...update) => createCanvasUpdateNotifier({ processStore }).canvasUpdated(...update) },
        });
        processStore = running.store;
        canvasStore = running.runtime.canvasStore;
        await addConversation();
        emit = vi.spyOn(processStore, 'emitProcessEvent');
        const canvasExtensions = {
            reopen: (...args) => createCanvasExtensionOps(running.runtime).reopen(...args),
            openByKey: (...args) => createCanvasExtensionOps(running.runtime).openByKey(...args),
        } satisfies Pick<CanvasExtensionOps, 'reopen' | 'openByKey'>;
        const handler = createRpcHandler(router => {
            const runCanvas = openExtensionCanvas({ store: processStore, canvasExtensions });
            router.service(FileService, { runCanvas: async (req, context) => (await runCanvas(req, context))! });
        });
        server = createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Server did not bind');
        baseUrl = `http://127.0.0.1:${address.port}`;
    }, 60_000);
    afterEach(async () => {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await running.close();
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    it('reopens the stored identity/input, returns a fresh URL and emits a durable update', async () => {
        const canvas = saved();
        const response = await post(canvas.id, owner.workspaceId, {
            processId: 'another-chat', extensionKey: 'global:other', instanceId: 'other', input: { count: 999 },
        });
        expect(response.status).toBe(200);
        const opened = await response.json();
        expect(opened).toMatchObject({
            success: true, canvasId: canvas.id, instanceId: 'saved-instance', extensionKey: 'repo-a:counter', title: 'Counter',
        });
        expect(await (await fetch(opened.url)).json()).toEqual({ count: 7 });
        expect(canvasStore.listCanvases(owner.workspaceId)).toHaveLength(1);
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)).toMatchObject({ revision: 2, processId: owner.processId });
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)!.content).not.toContain('http:');
        expect(emit).toHaveBeenCalledExactlyOnceWith(owner.processId, expect.objectContaining({ type: 'canvas-updated' }));
        const second = await (await post(canvas.id)).json();
        expect(second.url).toBe(opened.url);
        expect(starts()).toHaveLength(1);
    });

    it('reloads imported local code in a fresh runtime while normal reopen reuses it', async () => {
        const folder = path.join(repo, '.github', 'extensions', 'counter');
        const entry = path.join(folder, 'extension.mjs');
        fs.writeFileSync(path.join(folder, 'value.mjs'), 'export const offset = 0;');
        fs.writeFileSync(entry, "import { offset } from './value.mjs';\n" + fs.readFileSync(entry, 'utf8')
            .replace('ctx.input?.count ?? 0', '(ctx.input?.count ?? 0) + offset'));
        const canvas = saved();
        const first = await (await post(canvas.id)).json();
        expect(await (await fetch(first.url)).json()).toEqual({ count: 7 });
        fs.writeFileSync(path.join(folder, 'value.mjs'), 'export const offset = 10;');
        const unchanged = await (await post(canvas.id)).json();
        expect(unchanged.url).toBe(first.url);
        expect(await (await fetch(unchanged.url)).json()).toEqual({ count: 7 });
        const response = await post(canvas.id, owner.workspaceId, { input: { count: 999 } }, 'reload');
        expect(response.status).toBe(200);
        const reloaded = await response.json();
        expect(reloaded).toMatchObject({ canvasId: canvas.id, instanceId: 'saved-instance', success: true });
        expect(await (await fetch(reloaded.url)).json()).toEqual({ count: 17 });
        await expect(fetch(first.url)).rejects.toThrow();
        expect(starts()).toHaveLength(2);
        expect(canvasStore.listCanvases(owner.workspaceId)).toHaveLength(1);
        expect(readCanvasExtensionInstance(canvasStore.getCanvas(owner.workspaceId, canvas.id)!).input).toEqual({ count: 7 });
    });

    it('reports invalid code to saved views and recovers on reload after repair', async () => {
        const canvas = saved();
        const first = await (await post(canvas.id)).json();
        const entry = path.join(repo, '.github', 'extensions', 'counter', 'extension.mjs');
        const source = fs.readFileSync(entry, 'utf8');
        const before = canvasStore.getCanvas(owner.workspaceId, canvas.id);
        emit.mockClear();
        fs.writeFileSync(entry, 'invalid javascript !!!');
        const failed = await post(canvas.id, owner.workspaceId, undefined, 'reload');
        expect(failed.status).toBe(422);
        expect(await failed.json()).toMatchObject({ success: false, error: { message: expect.any(String) } });
        const failedRecord = canvasStore.getCanvas(owner.workspaceId, canvas.id)!;
        expect(failedRecord.revision).toBe(before!.revision + 1);
        expect(readCanvasExtensionInstance(failedRecord)).toMatchObject({ input: { count: 7 },
            runtimeReload: { id: expect.any(String), error: expect.any(String) } });
        expect(emit).toHaveBeenCalledOnce();
        await expect(fetch(first.url)).rejects.toThrow();
        fs.writeFileSync(entry, source.replaceAll("title: 'Counter'", "title: 'Repaired'"));
        const repaired = await (await post(canvas.id, owner.workspaceId, undefined, 'reload')).json();
        expect(repaired).toMatchObject({ success: true, title: 'Repaired', instanceId: 'saved-instance' });
        expect(await (await fetch(repaired.url)).json()).toEqual({ count: 7 });
    });

    it('does not persist a reload result after its view disconnects', async () => {
        const canvas = saved();
        await post(canvas.id);
        const before = canvasStore.getCanvas(owner.workspaceId, canvas.id)!;
        const opened = counter.noted('open').length;
        fs.writeFileSync(counter.hold, '');
        let closed!: () => void;
        const disconnected = new Promise<void>(resolve => { closed = resolve; });
        server.once('request', (_req, res) => res.once('close', closed));
        const controller = new AbortController();
        const outcome = post(canvas.id, owner.workspaceId, undefined, 'reload', controller.signal).catch(error => error);
        await vi.waitFor(() => expect(counter.noted('open')).toHaveLength(opened + 1), 10_000);
        controller.abort();
        await outcome;
        await disconnected;
        fs.rmSync(counter.hold);
        // This next owner operation drains behind the disconnected request.
        expect((await post(canvas.id)).status).toBe(200);
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)!.revision).toBe(before.revision + 1);
    });

    it('reloads only the selected conversation and workspace runtime', async () => {
        const canvas = saved();
        const sibling = { ...owner, processId: 'chat-b' };
        await addConversation(sibling);
        const other = saved(sibling);
        const first = await (await post(canvas.id)).json();
        const second = await (await post(other.id)).json();
        expect((await post(canvas.id, 'repo-b', undefined, 'reload')).status).toBe(404);
        expect((await post(canvas.id, owner.workspaceId, undefined, 'reload')).status).toBe(200);
        await expect(fetch(first.url)).rejects.toThrow();
        expect(await (await fetch(second.url)).json()).toEqual({ count: 7 });
        enabled = false;
        expect((await post(canvas.id, owner.workspaceId, undefined, 'reload')).status).toBe(404);
    });

    it('restores persisted instances through a replacement registry without saving runtime URLs', async () => {
        const canvas = saved();
        const first = await (await post(canvas.id)).json();
        await running.restart();
        await expect(fetch(first.url)).rejects.toThrow();
        const reopened = await (await post(canvas.id)).json();
        expect(reopened).toMatchObject({ success: true, canvasId: canvas.id, instanceId: 'saved-instance' });
        expect(await (await fetch(reopened.url)).json()).toEqual({ count: 7 });
        expect(starts()).toHaveLength(2);
    });

    it('reopens a tool-closed instance with its original input and serializes with agent operations', async () => {
        const canvas = saved();
        await post(canvas.id);
        await closeByAgent();
        expect(readCanvasExtensionInstance(canvasStore.getCanvas(owner.workspaceId, canvas.id)!).closed).toBe(true);
        const responses = await Promise.all([post(canvas.id), post(canvas.id)]);
        expect(responses.map(response => response.status)).toEqual([200, 200]);
        const opened = await responses[0].json();
        expect(await (await fetch(opened.url)).json()).toEqual({ count: 7 });
        expect(readCanvasExtensionInstance(canvasStore.getCanvas(owner.workspaceId, canvas.id)!).closed).toBeUndefined();
        expect(canvasStore.listCanvases(owner.workspaceId)).toHaveLength(1);
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)!.revision).toBe(5);
    });

    it('does no record reads, discovery or startup while disabled, including after live disable', async () => {
        const canvas = saved();
        enabled = false;
        const read = vi.spyOn(canvasStore, 'getCanvas');
        const discover = vi.spyOn(processStore, 'getWorkspaces');
        expect((await post(canvas.id)).status).toBe(404);
        expect(read).not.toHaveBeenCalled();
        expect(discover).not.toHaveBeenCalled();
        expect(starts()).toEqual([]);
        enabled = true;
        expect((await post(canvas.id)).status).toBe(200);
        enabled = false;
        await running.hosts.syncConfig();
        read.mockClear(); discover.mockClear();
        expect((await post(canvas.id)).status).toBe(404);
        expect(read).not.toHaveBeenCalled();
        expect(discover).not.toHaveBeenCalled();
        expect(starts()).toHaveLength(1);
    });

    it.each([0, 1100])('serializes tab reopening with a concurrent agent close after %i ms startup', async startupDelay => {
        const canvas = saved();
        const entry = path.join(repo, '.github', 'extensions', 'counter', 'extension.mjs');
        fs.writeFileSync(entry, `${counter.source}\n`.replace("note('start');", `note('start'); await new Promise(resolve => setTimeout(resolve, ${startupDelay}));`));
        fs.writeFileSync(counter.hold, '');
        const pending = post(canvas.id);
        await vi.waitFor(() => expect(counter.noted('open')).toHaveLength(1), 10_000);
        const closed = closeByAgent();
        fs.rmSync(counter.hold);
        expect((await pending).status).toBe(200);
        expect(await closed).toEqual({ success: true, instanceId: 'saved-instance' });
        expect(readCanvasExtensionInstance(canvasStore.getCanvas(owner.workspaceId, canvas.id)!).closed).toBe(true);
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)!.revision).toBe(3);
    });

    it('revokes an already queued reopen when the flag is disabled', async () => {
        const canvas = saved();
        fs.writeFileSync(counter.hold, '');
        const canvasReads = vi.spyOn(canvasStore, 'getCanvas');
        const first = post(canvas.id);
        await vi.waitFor(() => expect(counter.noted('open')).toHaveLength(1), 10_000);
        const second = post(canvas.id);
        await vi.waitFor(() => expect(canvasReads).toHaveBeenCalledTimes(2));
        enabled = false;
        await running.hosts.syncConfig();
        expect((await first).status).toBe(422);
        expect((await second).status).toBe(422);
        expect(counter.noted('open')).toHaveLength(1);
        expect(emit).not.toHaveBeenCalled();
    });

    it('rejects invalid IDs, unknown/cross-workspace records and non-extension canvases without startup', async () => {
        const canvas = saved();
        const markdown = canvasStore.createCanvas({ ...owner, title: 'Document', content: 'hello' });
        expect((await post('../escape')).status).toBe(400);
        expect((await rpc(`${baseUrl}/rpc/coc.v1.FileService/RunCanvas`, { root: { kind: 'ROOT_KIND_ARTIFACTS' }, path: 'not-an-id', openExtension: {} })).status).toBe(404);
        expect((await post('missing')).status).toBe(404);
        expect((await post(canvas.id, 'repo-b')).status).toBe(404);
        expect((await post(markdown.id)).status).toBe(404);
        expect(starts()).toEqual([]);
    });

    it.each(['missing', 'archived', 'foreign'] as const)('rejects a %s owning conversation without startup', async state => {
        const canvas = saved();
        if (state === 'missing') await processStore.removeProcess(owner.processId);
        if (state === 'archived') processStore.archiveProcess(owner.processId);
        if (state === 'foreign') await processStore.updateProcess(owner.processId, { metadata: { workspaceId: 'repo-b' } });
        const response = await post(canvas.id);
        expect(response.status).toBe(422);
        expect(await response.json()).toMatchObject({ success: false, error: {
            message: expect.stringContaining('conversation'),
        } });
        expect(starts()).toEqual([]);
    });

    it('rejects corrupt records and removed extensions without startup or record mutations', async () => {
        const canvas = saved();
        canvasStore.updateCanvas(owner.workspaceId, canvas.id, { content: '{}', editor: 'user' });
        expect((await post(canvas.id)).status).toBe(422);
        const missing = saved(owner, 'repo-a:removed');
        expect((await post(missing.id)).status).toBe(422);
        expect(starts()).toEqual([]);
        expect(emit).not.toHaveBeenCalled();
    });

    it('rejects records without an owner', async () => {
        const canvas = canvasStore.createCanvas({ workspaceId: owner.workspaceId,
            type: 'copilot-extension', title: 'Unowned', content: '{}' });
        expect((await post(canvas.id)).status).toBe(422);
        expect(starts()).toEqual([]);
    });

    it('uses the group conversation owner and the member repository cwd', async () => {
        const group = await createRepoGroup(root, processStore, { name: 'Group', members: [owner.workspaceId] });
        const groupOwner = { workspaceId: group.id, processId: 'group-chat' };
        await addConversation(groupOwner);
        const canvas = saved(groupOwner);
        const response = await post(canvas.id, group.id);
        expect(response.status).toBe(200);
        const opened = await response.json();
        expect(await (await fetch(opened.url)).json()).toEqual({ count: 7 });
        expect(starts().map(({ cwd }) => cwd)).toEqual([repo]);
        expect(canvasStore.getCanvas(group.id, canvas.id)!.processId).toBe(groupOwner.processId);
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)).toBeNull();
    });

    it('passes a structured CanvasError message through as FailedPrecondition', async () => {
        const canvas = saved();
        fs.writeFileSync(path.join(repo, '.github', 'extensions', 'counter', 'extension.mjs'),
            counter.source.replace("await held('open');", "throw new CanvasError('open_failed', 'Cannot open counter');"));
        const response = await post(canvas.id);
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ success: false, error: { message: 'Cannot open counter' } });
        expect(emit).not.toHaveBeenCalled();
    });

    describe('open-by-key (RunCanvas)', () => {
        const openByKey = async (body: { processId?: string; extensionKey?: string }) => {
            const response = await rpc(`${baseUrl}/rpc/coc.v1.FileService/RunCanvas`, {
                root: { kind: 'ROOT_KIND_ARTIFACTS', ...(body.processId ? { name: body.processId } : {}) },
                openExtension: body.extensionKey ? { extensionKey: body.extensionKey } : {},
            });
            return { status: response.status, json: async () => opened(await response.json()) };
        };

        it('opens the first declared canvas in the chat and reuses its instance on the next pick', async () => {
            const response = await openByKey({ processId: owner.processId, extensionKey: 'repo-a:counter' });
            expect(response.status).toBe(200);
            const opened = await response.json();
            expect(opened).toMatchObject({ success: true, title: 'Counter', extensionKey: 'repo-a:counter' });
            expect(await (await fetch(opened.url)).json()).toEqual({ count: 0 });
            const record = canvasStore.getCanvas(owner.workspaceId, opened.canvasId)!;
            expect(record).toMatchObject({ type: 'copilot-extension', processId: owner.processId });
            expect(readCanvasExtensionInstance(record)).toMatchObject({ extensionKey: 'repo-a:counter', canvasId: 'counter' });

            const again = await (await openByKey({ processId: owner.processId, extensionKey: 'repo-a:counter' })).json();
            expect(again).toMatchObject({ canvasId: opened.canvasId, instanceId: opened.instanceId, url: opened.url });
            expect(canvasStore.listCanvases(owner.workspaceId)).toHaveLength(1);
            expect(starts()).toHaveLength(1);
        });

        it('reopens a closed instance instead of creating another record', async () => {
            const canvas = saved();
            await closeByAgent();
            const opened = await (await openByKey({ processId: owner.processId, extensionKey: 'repo-a:counter' })).json();
            expect(opened).toMatchObject({ canvasId: canvas.id, instanceId: 'saved-instance' });
            expect(await (await fetch(opened.url)).json()).toEqual({ count: 7 });
            expect(readCanvasExtensionInstance(canvasStore.getCanvas(owner.workspaceId, canvas.id)!).closed).toBeUndefined();
        });

        it('rejects bad bodies, unknown extensions and foreign chats without startup', async () => {
            expect((await openByKey({ extensionKey: 'repo-a:counter' })).status).toBe(400);
            expect((await openByKey({ processId: owner.processId })).status).toBe(400);
            const unknown = await openByKey({ processId: owner.processId, extensionKey: 'repo-a:missing' });
            expect(unknown.status).toBe(422);
            expect(await unknown.json()).toMatchObject({ success: false, error: { message: expect.stringContaining('unavailable') } });
            expect((await openByKey({ processId: 'no-such-chat', extensionKey: 'repo-a:counter' })).status).toBe(404);
            expect(starts()).toEqual([]);
            enabled = false;
            expect((await openByKey({ processId: owner.processId, extensionKey: 'repo-a:counter' })).status).toBe(404);
            expect(canvasStore.listCanvases(owner.workspaceId)).toHaveLength(0);
        });
    });
});
