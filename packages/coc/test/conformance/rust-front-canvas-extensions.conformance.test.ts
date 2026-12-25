/**
 * Canvas extensions run by coc-server (COC_STORE_OWNER_CANVAS_EXTENSIONS=server)
 * must do what they do when Node runs them: each test runs with either owner
 * on extensions that use the real SDK, then a whole server opens a saved
 * canvas. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatService, FileService, RootKind, createCocClient, createCocTransport, recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    deleteGeneratedCanvasRecords, generatedOwnerRoot, listGeneratedPackages, loadCanvasExtensionInstances, sessionWorkspacePath,
} from '@plusplusoneplusplus/coc-native';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { createCanvasExtensionOps } from '../../src/server/canvas-extensions/canvas-extension-ops';
import { FrontCanvasExtensions } from '../../src/server/canvas-extensions/front-canvas-extensions';
import { canvasExtensionsFrontRegistration } from '../../src/server/canvas-extensions/front-registration';
import { resolveOwnerCanvasExtensions } from '../../src/server/canvas-extensions/generated-packages';
import { CanvasExtensionHostRegistry } from '../../src/server/canvas-extensions/host-registry';
import { createCanvasExtensionTools } from '../../src/server/llm-tools/canvas-extension-tools';
import { createExtensionSessionTools } from '../../src/server/llm-tools/extension-session-tools';
import { rpcAddRepo, rustFrontUnavailable, startFrontBesideStandIn, startRustFront, type RustFront, type StandInFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const COUNTER = path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs');
const SESSION = path.resolve('test/fixtures/canvas-extensions/session-tools/extension.mjs');

const ws = 'ws-canvas';
const owner = { workspaceId: ws, processId: 'chat/one' };
const COUNTER_ID = `${ws}:counter/counter`;

describe.skipIf(why !== undefined)(`Rust front canvas extensions${why ? ` [skipped: ${why}]` : ''}`, () => {
    describe.each(['node', 'server'])('run by %s', runs => {
        let front: StandInFront | undefined;
        let root: string, data: string, repo: string, source: string;
        let enabled: boolean;
        let store: SqliteProcessStore, canvasStore: CanvasStore;
        let hosts: CanvasExtensionHostRegistry | FrontCanvasExtensions;
        const config = () => ({ canvasExtensions: { enabled } });
        const updated = vi.fn(), send = vi.fn(), ephemeralQuery = vi.fn(), runScript = vi.fn();
        const runtime = () => ({ config, hosts, canvasStore, notifier: { canvasUpdated: updated } });
        const ops = () => createCanvasExtensionOps({ dataDir: data, processStore: store, runtime: runtime() });
        const tools = (scope = owner) => createCanvasExtensionTools({ ...scope, ...runtime(), dataDir: data, processStore: store });
        const call = async (name: string, args: unknown = {}, signal?: AbortSignal, scope = owner) => {
            const result = await tools(scope).find(tool => tool.name === name)!.handler(args, { signal } as never) as any;
            return result?.resultType === 'failure' ? JSON.parse(result.textResultForLlm) : result;
        };
        const open = async (args: object = {}, scope = owner) => call('manage_canvas', { action: 'open', canvasId: COUNTER_ID, ...args }, undefined, scope);
        const act = (instanceId: string, actionName: string, input?: object) => call('invoke_canvas_action', { instanceId, actionName, ...(input ? { input } : {}) });
        const publish = (args: object = {}, signal?: AbortSignal) => call('extension_canvas', { sourcePath: source, declaredCanvasId: 'counter', input: { count: 4 }, ...args }, signal);
        const instance = (id: string) => JSON.parse(canvasStore.getCanvas(ws, id)!.content);
        const shown = async (url: string) => (await fetch(url)).json();
        const addChat = (id: string) => store.addProcess({ id, type: 'chat', status: 'completed', promptPreview: 'Canvas', fullPrompt: 'Canvas',
            startTime: new Date(), workingDirectory: repo, metadata: { type: 'chat', workspaceId: ws, mode: 'autopilot' } } as never);

        beforeAll(() => {
            vi.stubEnv('COC_CANVAS_EXT_IDLE_TTL_MS', '1500');
        });
        beforeEach(async () => {
            root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc canvas ext ')));
            [data, repo] = [path.join(root, 'data'), path.join(root, 'repo')];
            fs.mkdirSync(data);
            const folder = path.join(repo, '.github', 'extensions', 'counter');
            fs.mkdirSync(folder, { recursive: true });
            fs.copyFileSync(COUNTER, path.join(folder, 'extension.mjs'));
            source = path.join(repo, 'generated.mjs');
            fs.copyFileSync(COUNTER, source);
            enabled = true;
            for (const mock of [updated, send, ephemeralQuery, runScript]) {mock.mockReset();}
            send.mockResolvedValue({ messageId: 'sent-1', turnIndex: 0, content: 'hi' });
            ephemeralQuery.mockResolvedValue({ answer: 'Three' });
            runScript.mockResolvedValue({ ok: true, result: 7, logs: [] });
            if (runs === 'server') {
                // What an extension says goes to `send` here; `gets a turn` below has coc-server send it.
                front = await startFrontBesideStandIn({ COC_STORE_OWNER_CANVAS_EXTENSIONS: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'node' });
                await front.channel.call('sqlite', 'open', { dataDir: data });
            }
            store = new SqliteProcessStore({ dbPath: path.join(data, 'processes.db') });
            await store.registerWorkspace({ id: ws, name: 'canvas', rootPath: repo });
            await addChat(owner.processId);
            await addChat('chat/two');
            canvasStore = new CanvasStore(data);
            const deps = {
                config, dataDir: data, store, log: vi.fn(), send, ephemeralQuery,
                getOwnerScriptRunner: () => runScript as never, listMcpServers: async () => ({ servers: [] }),
            };
            if (front) {
                const served = new FrontCanvasExtensions({ ...deps, canvasStore, notifier: { canvasUpdated: updated } }, front.channel);
                await front.serveEvents([served.registration(), canvasExtensionsFrontRegistration({ dataDir: data, store, config: config as never, canvasExtensions: { runCommand: vi.fn() } })]);
                await served.start();
                hosts = served;
            } else {
                hosts = new CanvasExtensionHostRegistry({
                    ...deps,
                    deleteGeneratedRecords: scope => { deleteGeneratedCanvasRecords(canvasStore, scope); },
                    loadInstances: (scope, key) => loadCanvasExtensionInstances(canvasStore, scope, key),
                    listExtensions: scope => resolveOwnerCanvasExtensions({ ...scope, dataDir: data, store, config: config() }),
                });
            }
        }, 60_000);
        afterEach(async () => {
            await hosts?.dispose();
            await front?.close();
            front = undefined;
            store?.close();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }, 60_000);
        afterAll(() => { vi.unstubAllEnvs(); });

        it('lists, opens, uses, closes and reopens a canvas of the repo', async () => {
            const { canvases } = await call('list_canvas_capabilities');
            expect(canvases).toEqual([expect.objectContaining({ id: COUNTER_ID, extensionKey: `${ws}:counter`, displayName: 'Counter' })]);
            const opened = await open({ instanceId: 'one', input: { zebra: 1, count: 5 } });
            expect(opened).toEqual({ success: true, canvasId: expect.any(String), instanceId: 'one', reused: false, title: 'Counter',
                url: expect.stringContaining('http://127.0.0.1:'), embed: `canvas://${opened.canvasId}` });
            expect(updated.mock.calls.map(([workspace, canvas, by, how]) => [workspace, canvas.id, canvas.processId, by, how]))
                .toEqual([[ws, opened.canvasId, owner.processId, 'ai', undefined]]);
            expect(canvasStore.getCanvas(ws, opened.canvasId)!.content)
                .toBe(JSON.stringify({ extensionKey: `${ws}:counter`, canvasId: 'counter', instanceId: 'one', input: { zebra: 1, count: 5 }, title: 'Counter' }));
            expect(await shown(opened.url)).toEqual({ count: 5 });
            expect(await act('one', 'increment')).toEqual({ success: true, result: 6 });
            expect(await act('one', 'error')).toEqual({ success: false, error: { code: 'counter_error', message: 'Counter failed' } });

            // The chat has one counter, whatever the id.
            expect(await open()).toMatchObject({ canvasId: opened.canvasId, instanceId: 'one', reused: true });
            expect(await open({ instanceId: 'other' })).toMatchObject({ canvasId: opened.canvasId, instanceId: 'one', reused: true });
            expect((await open({}, { ...owner, processId: 'chat/two' })).canvasId).not.toBe(opened.canvasId);

            expect(await call('manage_canvas', { action: 'close', instanceId: 'one' })).toEqual({ success: true, instanceId: 'one' });
            expect(await call('manage_canvas', { action: 'close', instanceId: 'one' })).toEqual({ success: true, instanceId: 'one' });
            expect(instance(opened.canvasId).closed).toBe(true);
            await expect(fetch(opened.url)).rejects.toThrow();
            const { canvas, ...again } = await ops().reopen(ws, opened.canvasId, { reload: false });
            expect(again).toEqual({ instanceId: 'one', title: 'Counter', url: expect.any(String), embed: `canvas://${opened.canvasId}`, extensionKey: `${ws}:counter` });
            expect(JSON.parse(canvas.content).closed).toBeUndefined();
            expect(await shown(again.url!)).toEqual({ count: 5 });
            expect(updated.mock.lastCall![3]).toEqual({ refreshOnly: true });
            expect(await ops().openByKey(ws, owner.processId, `${ws}:counter`)).toMatchObject({ instanceId: 'one', extensionKey: `${ws}:counter` });
        }, 60_000);

        it('says what is wrong with a call', async () => {
            const opened = await open({ instanceId: 'one' });
            expect(opened).toMatchObject({ success: true, instanceId: 'one' });
            const { instanceId } = opened;
            const message = async (name: string, args: unknown) => (await call(name, args)).error;
            const failed = (text: string) => ({ code: 'canvas-extension-error', message: text });
            expect(await message('manage_canvas', { action: 'open', canvasId: 'ws:none/x' })).toEqual(failed('Unknown canvas: ws:none/x'));
            expect(await message('manage_canvas', { action: 'open', canvasId: `${ws}:counter/none` })).toEqual(failed(`Unknown canvas: ${ws}:counter/none`));
            expect(await message('manage_canvas', { action: 'open' })).toEqual(failed('canvasId must be a non-empty string'));
            expect(await message('manage_canvas', { action: 'open', canvasId: COUNTER_ID, input: [] })).toEqual(failed('input must be an object'));
            expect(await message('manage_canvas', { action: 'open', canvasId: COUNTER_ID, instanceId: ' ' })).toEqual(failed('instanceId must be a non-empty string'));
            expect(await message('manage_canvas', {})).toEqual(failed('action must be "open", "close" or "reload"'));
            expect(await message('manage_canvas', { action: 'close' })).toEqual(failed('instanceId must be a non-empty string'));
            expect(await message('manage_canvas', { action: 'close', instanceId, input: {} })).toEqual(failed('input is not supported for action "close"'));
            expect(await message('manage_canvas', { action: 'reload', instanceId: 'none' })).toEqual(failed('Unknown canvas instance: none'));
            expect((await message('manage_canvas', { action: 'delete', instanceId })).message).toBeTruthy();
            expect(await message('invoke_canvas_action', { instanceId })).toEqual(failed('actionName must be a non-empty string'));
            expect(await message('invoke_canvas_action', { instanceId, actionName: 'x', input: 1 })).toEqual(failed('input must be an object'));
            await call('manage_canvas', { action: 'close', instanceId });
            expect(await message('invoke_canvas_action', { instanceId, actionName: 'increment' })).toEqual(failed('Canvas instance is closed; reopen it with manage_canvas action "open"'));
            expect(await message('manage_canvas', { action: 'reload', instanceId })).toEqual(failed('Canvas instance is closed; reopen it before reloading'));
            expect(await call('list_canvas_capabilities', {}, undefined, { ...owner, processId: 'gone' })).toMatchObject({ success: false });
            await expect(ops().openByKey(ws, owner.processId, 'none')).rejects.toMatchObject({ kind: 'failed', message: 'Canvas extension is unavailable: none' });
        }, 60_000);

        it('answers what an extension asks about its conversation', async () => {
            await open({ instanceId: 'one' });
            expect(await act('one', 'callbacks')).toMatchObject({ success: true, result: { messageId: 'sent-1', answer: 'Three' } });
            expect(send).toHaveBeenCalledExactlyOnceWith(owner, `${ws}:counter`, 'hi');
            expect(ephemeralQuery).toHaveBeenCalledExactlyOnceWith(owner, `${ws}:counter`, 'How many?');
            expect(await act('one', 'tool-script')).toMatchObject({ success: true });
            expect(runScript).toHaveBeenCalledTimes(1);
            send.mockRejectedValueOnce(new Error('the chat is busy'));
            expect((await act('one', 'callbacks')).error.message).toContain('the chat is busy');
            const environment = (await act('one', 'environment')).result;
            expect(environment).toMatchObject({ sessionId: owner.processId, home: path.join(data, 'canvas-ext', 'home'), cwd: repo });
        }, 60_000);

        it('reloads changed files, and says in the open views when that fails', async () => {
            const { canvasId, url } = await open({ instanceId: 'one', input: { count: 2 } });
            const file = path.join(repo, '.github', 'extensions', 'counter', 'extension.mjs');
            fs.writeFileSync(file, fs.readFileSync(COUNTER, 'utf8').replace("title: 'Counter', url", "title: 'Renamed', url"));
            expect(await call('manage_canvas', { action: 'reload', instanceId: 'one' })).toEqual({
                success: true, canvasId, instanceId: 'one', reused: true, title: 'Renamed', url: expect.any(String), embed: `canvas://${canvasId}`,
                extensionKey: `${ws}:counter`, refreshedCanvasIds: [canvasId],
            });
            expect(instance(canvasId)).toMatchObject({ title: 'Renamed', input: { count: 2 }, runtimeReload: { id: expect.any(String) } });
            await expect(fetch(url)).rejects.toThrow();
            fs.writeFileSync(file, 'process.exit(3);');
            await expect(ops().reopen(ws, canvasId, { reload: true })).rejects.toMatchObject({ kind: 'failed' });
            expect(instance(canvasId).runtimeReload).toEqual({ id: expect.any(String), error: expect.any(String) });
            fs.copyFileSync(COUNTER, file);
            expect(await shown((await ops().reopen(ws, canvasId, { reload: true })).url!)).toEqual({ count: 2 });
        }, 60_000);

        it('starts a crashed or idle extension again with its open canvases', async () => {
            await open({ instanceId: 'one', input: { count: 7 } });
            const pid = async () => (await act('one', 'environment')).result.pid as number;
            const first = await pid();
            expect(await act('one', 'crash')).toMatchObject({ success: false });
            expect(await act('one', 'increment')).toEqual({ success: true, result: 8 });
            const second = await pid();
            expect(second).not.toBe(first);
            // It stays while a canvas is open, and goes some time after the last one closed.
            await new Promise(resolve => setTimeout(resolve, 2_000));
            expect(await pid()).toBe(second);
            await call('manage_canvas', { action: 'close', instanceId: 'one' });
            await vi.waitFor(() => expect(() => process.kill(second, 0)).toThrow(), 10_000);
            expect(await open()).toMatchObject({ instanceId: 'one', reused: true });
        }, 60_000);

        it('publishes a canvas an agent wrote, replaces and deletes it', async () => {
            const created = await publish();
            expect(created).toEqual({ success: true, canvasId: expect.stringMatching(/^generated-/), instanceId: expect.any(String),
                extensionKey: expect.stringMatching(`^generated/${ws}/`), declaredCanvasId: 'counter', revision: 1, embed: `canvas://${created.canvasId}` });
            expect(updated.mock.lastCall!.slice(2)).toEqual(['ai', undefined]);
            expect(await act(created.instanceId, 'increment')).toEqual({ success: true, result: 5 });
            await act(created.instanceId, 'workspace-write', { value: 'durable' });

            expect((await publish({ canvasId: created.canvasId, expectedRevision: 9 })).error)
                .toEqual({ code: 'revision-conflict', message: 'Read the canvas and retry with its current revision' });
            fs.writeFileSync(source, 'not JavaScript @');
            expect((await publish({ canvasId: created.canvasId, expectedRevision: 1 })).error).toMatchObject({ code: 'invalid-input' });
            fs.writeFileSync(source, fs.readFileSync(COUNTER, 'utf8').replace("id: 'counter'", "id: 'different'"));
            expect((await publish({ canvasId: created.canvasId, expectedRevision: 1 })).error)
                .toEqual({ code: 'invalid-input', message: 'Requested or retained declaration is missing' });
            // The published one ran on through all that.
            expect(await act(created.instanceId, 'increment')).toEqual({ success: true, result: 6 });

            fs.writeFileSync(source, fs.readFileSync(COUNTER, 'utf8').replace("title: 'Counter', url", "title: 'Second', url"));
            const replaced = await publish({ canvasId: created.canvasId, expectedRevision: 1, input: { count: 1 } });
            expect(replaced).toMatchObject({ success: true, canvasId: created.canvasId, instanceId: created.instanceId, revision: 2 });
            expect(updated.mock.lastCall!.slice(2)).toEqual(['ai', { refreshOnly: true }]);
            expect(instance(created.canvasId)).toMatchObject({ title: 'Second', input: { count: 1 } });
            expect(await act(created.instanceId, 'workspace-read')).toEqual({ success: true, result: 'durable' });
            expect(listGeneratedPackages(data, owner)).toHaveLength(1);

            expect(await call('manage_canvas', { action: 'delete', instanceId: created.instanceId })).toEqual({ success: true, removedCanvasIds: [created.canvasId] });
            expect(listGeneratedPackages(data, owner)).toEqual([]);
            expect(canvasStore.listCanvases(ws)).toEqual([]);
        }, 60_000);

        it('a new version that fails once it runs leaves the old one, to reload first', async () => {
            const created = await publish();
            fs.writeFileSync(source, fs.readFileSync(COUNTER, 'utf8').replace('async open(ctx) {', "async open(ctx) { throw new Error('no window');"));
            expect((await publish({ canvasId: created.canvasId, expectedRevision: 1 })).error.message).toContain('no window');
            expect(listGeneratedPackages(data, owner)[0].status).toBe('failed');
            expect(instance(created.canvasId).runtimeReload.error).toBe('Replacement failed. Reload to retry committed source.');
            expect((await act(created.instanceId, 'increment')).error.message).toBe('Publication failed; explicitly reload the canvas before invoking an action');
            expect(await call('manage_canvas', { action: 'reload', instanceId: created.instanceId })).toMatchObject({ success: true });
            expect(await act(created.instanceId, 'increment')).toEqual({ success: true, result: 5 });
        }, 60_000);

        it('a cancelled publication ends the candidate and leaves nothing', async () => {
            const started = path.join(repo, 'started');
            fs.writeFileSync(source, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000); await new Promise(() => {});`);
            const cancel = new AbortController();
            const pending = publish({}, cancel.signal).catch((error: unknown) => error);
            await vi.waitFor(() => expect(fs.readFileSync(started, 'utf8')).toMatch(/\d/), 10_000);
            const pid = Number(fs.readFileSync(started, 'utf8'));
            cancel.abort();
            await pending;
            await vi.waitFor(() => {
                expect(() => process.kill(pid, 0)).toThrow();
                expect(listGeneratedPackages(data, owner)).toEqual([]);
            }, 10_000);
            expect(canvasStore.listCanvases(ws)).toEqual([]);
            fs.copyFileSync(COUNTER, source);
            expect(await publish()).toMatchObject({ success: true });
        }, 60_000);

        it('offers the tools and commands that extensions bring', async () => {
            fs.mkdirSync(path.join(repo, '.github', 'extensions', 'tools'));
            fs.copyFileSync(SESSION, path.join(repo, '.github', 'extensions', 'tools', 'extension.mjs'));
            const session = await createExtensionSessionTools({ ...owner, config, hosts, dataDir: data, processStore: store }, new Set(['view']), vi.fn());
            expect(session.map(({ name, description, parameters }) => ({ name, description, parameters }))).toEqual([
                { name: 'echo_tool', description: 'Echo.', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
                { name: 'fail_tool', description: 'Fails.', parameters: { type: 'object', properties: {} } },
            ]);
            const invocation = { sessionId: 's', toolCallId: 'c1', toolName: 'echo_tool', arguments: {} };
            expect(await session[0].handler({ text: 'hi' }, invocation)).toEqual({ textResultForLlm: 'echo:hi', resultType: 'success' });
            expect(await session[1].handler({}, invocation)).toEqual({ resultType: 'failure', textResultForLlm: 'tool broke' });
            expect(await ops().runCommand(ws, owner.processId, 'ok', '')).toBe(true);
            expect(await ops().runCommand(ws, owner.processId, 'none', '')).toBe(false);
            await expect(ops().runCommand(ws, owner.processId, 'boom', '')).rejects.toMatchObject({ kind: 'failed', message: expect.stringContaining('command broke') });
        }, 60_000);

        it('turning extensions off stops them, and on again brings the canvases back', async () => {
            const opened = await open({ instanceId: 'one' });
            expect(opened).toMatchObject({ success: true });
            const { url, canvasId } = opened;
            const kept = tools();
            enabled = false;
            await hosts.syncConfig();
            await expect(fetch(url)).rejects.toThrow();
            const refused = await kept.find(tool => tool.name === 'list_canvas_capabilities')!.handler({}, {} as never) as any;
            expect(JSON.parse(refused.textResultForLlm).error.message).toBe('Canvas extensions are disabled');
            expect(createCanvasExtensionTools({ ...owner, ...runtime(), dataDir: data, processStore: store })).toEqual([]);
            enabled = true;
            await hosts.syncConfig();
            expect(await act('one', 'increment')).toEqual({ success: true, result: 1 });
            expect(canvasStore.getCanvas(ws, canvasId)).toBeTruthy();
        }, 60_000);

        it('archived, deleted and wiped chats lose their extensions and files', async () => {
            const [first, second] = [await publish(), await open({ instanceId: 'two' }, { ...owner, processId: 'chat/two' })];
            await act(first.instanceId, 'workspace-write', { value: 'mine' });
            const state = sessionWorkspacePath(data, owner);
            expect(fs.existsSync(state)).toBe(true);
            await store.removeProcess(owner.processId);
            hosts.onProcessChange({ type: 'process-removed', process: { id: owner.processId, metadata: { workspaceId: ws } } } as never);
            await vi.waitFor(() => {
                expect(fs.existsSync(state)).toBe(false);
                expect(fs.existsSync(generatedOwnerRoot(data, owner))).toBe(false);
                expect(canvasStore.getCanvas(ws, first.canvasId)).toBeNull();
            }, 10_000);
            expect((await publish()).error.code).toBe('owner-unavailable');
            expect(await shown(second.url)).toEqual({ count: 0 });

            await store.updateProcess('chat/two', { archived: true } as never);
            hosts.onProcessChange({ type: 'process-updated', process: { id: 'chat/two', archived: true, metadata: { workspaceId: ws } } } as never);
            await vi.waitFor(() => expect(fetch(second.url)).rejects.toThrow(), 10_000);
            expect(canvasStore.getCanvas(ws, second.canvasId)).toBeTruthy();

            await addChat('chat/three');
            const third = { ...owner, processId: 'chat/three' };
            const other = await open({}, third);
            const release = await hosts.prepareDataWipe();
            await expect(fetch(other.url)).rejects.toThrow();
            expect(fs.existsSync(sessionWorkspacePath(data, third))).toBe(false);
            expect((await open({}, third)).error.message).toBe('Canvas extension data is being wiped');
            release();
            await vi.waitFor(async () => expect(await open({}, third)).toMatchObject({ success: true }), 10_000);

            await store.removeProcess('chat/three');
            hosts.onProcessChange({ type: 'processes-cleared' } as never);
            await vi.waitFor(() => expect(fs.existsSync(sessionWorkspacePath(data, third))).toBe(false), 10_000);
        }, 60_000);

        it('a workspace being removed starts nothing, and keeps its files when it stays', async () => {
            const { url, instanceId } = await publish().then(async created => ({ ...created, url: (await ops().reopen(ws, created.canvasId, { reload: false })).url! }));
            expect(await hosts.removeWorkspace(ws, async () => {
                await expect(fetch(url)).rejects.toThrow();
                expect((await act(instanceId, 'increment')).error.message).toBe('Canvas workspace is being removed');
                return false;
            })).toBe(false);
            expect(await act(instanceId, 'increment')).toEqual({ success: true, result: 5 });
            expect(await hosts.removeWorkspace(ws, async () => { await store.removeWorkspace(ws); return true; })).toBe(true);
            expect(listGeneratedPackages(data, owner)).toEqual([]);
        }, 60_000);
    });

    /** Runs `use` on a whole server; `open` adds a repo with a chat, opens its saved canvas and answers its address. */
    async function withSavedCanvas(owners: Record<string, string>, use: (front: RustFront, open: () => Promise<string>) => Promise<void>) {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-repo-')));
        const front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', ...owners }, false, undefined, ['canvasExtensions:', '  enabled: true']);
        try {
            const folder = path.join(root, '.github', 'extensions', 'counter');
            fs.mkdirSync(folder, { recursive: true });
            fs.copyFileSync(COUNTER, path.join(folder, 'extension.mjs'));
            await use(front, async () => {
                const { id: workspaceId } = await rpcAddRepo(front.url)(root, 'Canvas');
                const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
                try {
                    await store.addProcess({ id: 'canvas-chat', type: 'chat', status: 'completed', promptPreview: 'Canvas',
                        fullPrompt: 'Canvas', startTime: new Date(), metadata: { type: 'chat', workspaceId } });
                } finally {
                    store.close();
                }
                const saved = new CanvasStore(front.dataDir).createCanvas({
                    workspaceId, processId: 'canvas-chat', type: 'copilot-extension', title: 'Counter', editor: 'ai',
                    content: JSON.stringify({ extensionKey: `${workspaceId}:counter`, canvasId: 'counter', instanceId: 'one', input: { count: 41 }, title: 'Counter' }),
                });
                const files = createCocClient(FileService, createCocTransport({ baseUrl: front.url }));
                const opened = await files.runCanvas({
                    root: { kind: RootKind.ARTIFACTS }, path: recordDocumentId(workspaceId, saved.id), op: { case: 'openExtension', value: {} },
                });
                expect(opened).toMatchObject({ instanceId: 'one', extensionKey: `${workspaceId}:counter` });
                expect(await (await fetch(opened.url!)).json()).toEqual({ count: 41 });
                return opened.url!;
            });
        } finally {
            await front.close();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    }

    it.each(['node', 'server'])('a whole server opens a saved canvas and ends it when it stops (%s runs it)', async runs => {
        await withSavedCanvas({ COC_STORE_OWNER_CANVAS_EXTENSIONS: runs }, async (front, open) => {
            const url = await open();
            await front.close();
            await expect(fetch(url)).rejects.toThrow();
        });
    }, 90_000);

    it.each(['node', 'server'])('a saved canvas ends when the server is killed (%s runs it)', async runs => {
        await withSavedCanvas({ COC_STORE_OWNER_CANVAS_EXTENSIONS: runs }, async (front, open) => {
            const url = await open();
            await front.kill();
            await vi.waitFor(() => expect(fetch(url)).rejects.toThrow(), { timeout: 20_000, interval: 100 });
        });
    }, 90_000);

    // A call with `?node` is left to Node.
    it.each([['node', ''], ['server', ''], ['server', '?node']])('a wipe closes the canvases and lets new ones open (%s runs them, WipeData%s)', async (runs, query) => {
        const owned = ['SERVICE_OWNER_SERVER_SERVICE', 'STORE_OWNER_SETTINGS', 'STORE_OWNER_SCHEDULES'];
        const owners = { ...Object.fromEntries(owned.map(name => [`COC_${name}`, 'server'])), COC_STORE_OWNER_CANVAS_EXTENSIONS: runs };
        await withSavedCanvas(owners, async (front, open) => {
            const url = await open();
            const wiped = await fetch(`${front.url}/rpc/coc.v1.ServerService/WipeData${query}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
            });
            expect(wiped.status, await wiped.text()).toBe(200);
            expect(front.log().includes('first answer here: coc.v1.ServerService/WipeData')).toBe(query === '');
            await expect(fetch(url)).rejects.toThrow();
            await open();
        });
    }, 90_000);

    describe('what an extension says to its chat', () => {
        const NODE = { COC_STORE_OWNER_CANVAS_EXTENSIONS: 'server', COC_STORE_OWNER_SQLITE: 'server' };
        const SERVER = { ...NODE, COC_STORE_OWNER_QUEUE: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'server' };
        const cleanups: (() => Promise<void> | void)[] = [];
        afterEach(async () => {
            for (const cleanup of cleanups.splice(0).reverse()) {await cleanup();}
        }, 60_000);

        /** A server with a finished chat, whose repo has an extension with `/say` and `/ask`. */
        async function setUp(owners: Record<string, string>) {
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-says-')));
            cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
            const folder = path.join(root, '.github', 'extensions', 'says');
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(path.join(folder, 'extension.mjs'), `
                import { joinSession } from '@github/copilot-sdk/extension';
                const session = await joinSession({ commands: [
                    { name: 'say', description: 'Says it.', handler: async ({ args }) => { await session.send({ prompt: args }); } },
                    { name: 'ask', description: 'Says it and waits.', handler: async ({ args }) => { await session.sendAndWait({ prompt: args }); } },
                ] });`);
            const serve = (dataDir?: string) => startRustFront('127.0.0.1', owners, false, dataDir, ['canvasExtensions:', '  enabled: true']);
            let front = await serve();
            cleanups.push(() => front.close());
            const { id: workspaceId } = await rpcAddRepo(front.url)(root, 'Canvas');
            const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            cleanups.push(() => store.close());
            await store.addProcess({ id: 'chat', type: 'chat', status: 'completed', promptPreview: 'x', fullPrompt: 'x', startTime: new Date(),
                metadata: { type: 'chat', workspaceId, provider: 'claude', mode: 'autopilot' }, conversationTurns: [] } as never);
            const db = store.getDatabase();
            return {
                store,
                row: (sql: string) => db.prepare(sql).get(),
                /** Why the command failed, or nothing. */
                run: (name: string, args: string) => createCocClient(ChatService, createCocTransport({ baseUrl: front.url })).runCommand({ chatId: 'chat', name, args })
                    .then(({ handled }) => { expect(handled).toBe(true); }, (error: Error) => error.message),
                async restart() {
                    await front.kill();
                    front = await serve(front.dataDir);
                },
                /** The messages of the chat once none waits and nothing runs. */
                async said(count: number) {
                    const turns = async () => ((await store.getProcess('chat'))!.conversationTurns ?? []).filter(turn => turn.role === 'user').map(({ content }) => content.replaceAll(workspaceId, 'WS'));
                    await vi.waitFor(async () => {
                        expect((await turns()).length).toBeGreaterThanOrEqual(count);
                        expect((await store.getProcess('chat'))!.pendingMessages ?? []).toEqual([]);
                        expect(db.prepare("SELECT count(*) AS n FROM queue_tasks WHERE status IN ('queued', 'running')").get()).toEqual({ n: 0 });
                    }, { timeout: 60_000, interval: 50 });
                    return turns();
                },
            };
        }
        const message = (text: string) => `[Canvas extension WS:says]\n\n${text}`;

        it('gets a turn, or the extension hears why not, whoever delivers it', async () => {
            const run = async (owners: Record<string, string>) => {
                const host = await setUp(owners);
                const first = await host.run('say', 'look');
                await host.said(1);
                // No agent is signed in here: the failed turn is an end too.
                const waited = await host.run('ask', 'look');
                const said = await host.said(2);
                const empty = await host.run('say', ' ');
                await host.store.updateProcess('chat', { status: 'cancelled' });
                const stopped = await host.run('say', 'still there?');
                return { first, waited, said, empty, stopped, after: await host.said(2) };
            };
            const [node, server] = await Promise.all([NODE, SERVER].map(run));
            expect(server).toEqual(node);
            expect(server).toMatchObject({ first: undefined, waited: undefined, said: [message('look'), message('look')], after: [message('look'), message('look')] });
            expect(server.empty).toContain('non-empty prompt');
            expect(server.stopped).toContain('has been stopped');
        }, 120_000);

        it.each([
            { cutOff: 'once it waits', kill: "SELECT 1 FROM documents WHERE collection = 'chat-message-receipts'" },
            { cutOff: 'once it has its task', kill: "SELECT 1 FROM queue_tasks WHERE id LIKE 'pending-chat-%'" },
        ])('arrives once when the servers are killed $cutOff', async ({ kill }) => {
            const host = await setUp(SERVER);
            const asked = host.run('say', 'look');
            await vi.waitFor(() => expect(host.row(kill)).toBeDefined(), { timeout: 60_000, interval: 1 });
            await host.restart();
            await asked;
            const said = await host.said(1);
            expect(said.filter(text => !text.startsWith('Continue where you left off'))).toEqual([message('look')]);
        }, 120_000);
    });
});
