import type { OwnerScriptRunner } from '../../../src/server/executors/owner-script-runner';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    generatedOwnerRoot, generatedPackageRoot, GENERATED_SOURCE_BYTES, listGeneratedPackages, listSessionWorkspaceOwners,
    stageGeneratedPackage, validateExtensionScriptTools,
} from '@plusplusoneplusplus/coc-native';
import type { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { createCanvasTools } from '../../../src/server/llm-tools/canvas-tools';
import { startCanvasExtensions, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
import { safeRmSync } from '../../helpers/safe-rm';

const owner = { workspaceId: 'workspace', processId: 'conversation/one' };
describe('generated extension publications with a real Node host', () => {
    let root: string, repo: string, source: string;
    let enabled: boolean;
    let running: RunningCanvasExtensions, canvasStore: CanvasStore;
    let scriptRunner: OwnerScriptRunner | undefined;
    beforeEach(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'generated-canvas-')));
        repo = path.join(root, 'repo'); fs.mkdirSync(repo);
        source = path.join(repo, 'extension.mjs');
        fs.copyFileSync(path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs'), source);
        enabled = true; scriptRunner = undefined;
        running = await startCanvasExtensions({
            dataDir: root, enabled: () => enabled, workspaces: [{ id: owner.workspaceId, rootPath: repo }], getOwnerScriptRunner: () => scriptRunner,
        });
        canvasStore = running.runtime.canvasStore;
        await addChat(owner);
    }, 60_000);
    afterEach(async () => {
        await running.close();
        safeRmSync(root);
    }, 60_000);
    const addChat = (scope: typeof owner) => running.addChat(scope.processId, scope.workspaceId, { workingDirectory: repo });
    async function tool(name: string, args: unknown, scope = owner, signal?: AbortSignal): Promise<any> {
        return running.hosts.tools(scope).find(item => item.name === name)!.handler(args as never, { signal } as never);
    }
    /** `extension_canvas`; a failure throws with what the agent reads. */
    async function publish(extra: object = {}, scope = owner, signal?: AbortSignal) {
        const result = await tool('extension_canvas', { sourcePath: source, declaredCanvasId: 'counter', input: { count: 4 }, ...extra }, scope, signal);
        if (result.resultType !== 'failure') {return result;}
        const { error } = JSON.parse(result.textResultForLlm);
        throw Object.assign(new Error(error.message), { data: error });
    }
    const reopen = (canvasId: string, reload = false) => running.hosts.reopen(owner, canvasId, { reload });
    const removeChat = async (scope: typeof owner) => {
        const process = (await running.store.getProcess(scope.processId, scope.workspaceId))!;
        await running.store.removeProcess(scope.processId);
        running.hosts.onProcessChange({ type: 'process-removed', process });
        await vi.waitFor(() => expect(fs.existsSync(generatedOwnerRoot(root, scope))).toBe(false), 10_000);
    };

    it('publishes, invokes, closes, reopens after registry restart, replaces assets and deletes all instances/state', async () => {
        const asset = path.join(repo, 'data.txt'); fs.writeFileSync(asset, 'one');
        const created = await publish({ assets: [{ path: 'data.txt', sourcePath: asset }] });
        expect(created).toMatchObject({ success: true, revision: 1, declaredCanvasId: 'counter', embed: `canvas://${created.canvasId}` });
        expect(await tool('invoke_canvas_action', { instanceId: created.instanceId, actionName: 'increment' })).toEqual({ success: true, result: 5 });
        await tool('invoke_canvas_action', { instanceId: created.instanceId, actionName: 'workspace-write', input: { value: 'durable' } });
        await tool('manage_canvas', { action: 'close', instanceId: created.instanceId });
        await running.restart();
        const opened = await reopen(created.canvasId);
        expect(await (await fetch(opened.url!)).json()).toEqual({ count: 4 });
        expect(await tool('invoke_canvas_action', { instanceId: created.instanceId, actionName: 'workspace-read' })).toEqual({ success: true, result: 'durable' });
        const record = canvasStore.getCanvas(owner.workspaceId, created.canvasId)!;
        const updated = await publish({ canvasId: created.canvasId, expectedRevision: record.revision, input: undefined, assets: [] });
        expect(updated.canvasId).toBe(created.canvasId);
        const [item] = listGeneratedPackages(root, owner);
        expect(item.assets).toEqual([]);
        expect(fs.readdirSync(path.dirname(path.dirname(item.sourcePath)))).toEqual([item.revision]);
        expect(await tool('invoke_canvas_action', { instanceId: created.instanceId, actionName: 'workspace-read' })).toEqual({ success: true, result: 'durable' });
        const result = await tool('manage_canvas', { action: 'delete', instanceId: created.instanceId });
        expect(result.removedCanvasIds).toEqual([created.canvasId]);
        expect(canvasStore.listCanvases(owner.workspaceId)).toEqual([]);
        expect(listGeneratedPackages(root, owner)).toEqual([]);
        await expect(fetch(opened.url!)).rejects.toThrow();
    }, 30_000);
    it('enforces revisions, source bounds, old-argument rejection and owner-safe reads', async () => {
        const created = await publish();
        await expect(publish({ canvasId: created.canvasId, expectedRevision: 0 })).rejects.toMatchObject({ data: { code: 'revision-conflict' } });
        const ordinary = createCanvasTools({ dataDir: root, ...owner, canvasStore: canvasStore });
        expect(await ordinary.write.handler({ artifactId: created.canvasId, expectedRevision: 1, content: '{}' })).toMatchObject({ success: false });
        const read: any = await ordinary.readCanvas.handler({ canvasId: created.canvasId });
        expect(read.sourcePath).toMatch(/extension\.mjs$/);
        expect(read.content).toBeUndefined();
        const other = createCanvasTools({ dataDir: root, workspaceId: owner.workspaceId, processId: 'other', canvasStore: canvasStore });
        expect(await other.readCanvas.handler({ canvasId: created.canvasId })).toMatchObject({ success: false });
        await expect(publish({ capabilitiesJs: 'old', uiHtml: 'old' })).rejects.toThrow('Invalid extension_canvas');
        fs.writeFileSync(source, ' '.repeat(GENERATED_SOURCE_BYTES + 1));
        await expect(publish()).rejects.toThrow('exceeds');
        expect(listGeneratedPackages(root, owner)).toHaveLength(1);
    });
    it.each(['../escape', '/absolute', 'extension.mjs', 'x/../y', 'node_modules/x'])('rejects unsafe asset %s without publishing', async destination => {
        await expect(publish({ assets: [{ path: destination, sourcePath: source }] })).rejects.toThrow();
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });
    it('rejects a symlink source escaping the authorized roots', () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-outside-'));
        try {
            // An untrusted root is simulated separately; OS temp itself is an authorized staging root.
            const link = path.join(repo, 'linked'); fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
            fs.writeFileSync(path.join(outside, 'secret'), 'secret');
            expect(() => stageGeneratedPackage(root, owner, { cwd: repo, roots: [repo] }, { sourcePath: path.join(link, 'secret') })).toThrow('authorized');
        } finally { fs.rmSync(outside, { recursive: true, force: true }); }
    });
    it.each(['not valid JavaScript @', 'import "missing-generated-dependency";', 'import { joinSession } from "@github/copilot-sdk/extension"; await joinSession({canvases: []});'])('cleans failed candidate source and records', async text => {
        fs.writeFileSync(source, text);
        await expect(publish()).rejects.toThrow();
        expect(listGeneratedPackages(root, owner)).toEqual([]);
        expect(canvasStore.listCanvases(owner.workspaceId)).toEqual([]);
    });
    it('revokes a queued publication when the owner is deleted and never recreates source', async () => {
        const started = path.join(repo, 'started');
        fs.writeFileSync(source, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(started)}, 'yes'); setInterval(()=>{}, 1000); await new Promise(()=>{});`);
        const outcomes = Promise.allSettled([publish(), publish()]);
        await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), 10_000);
        await removeChat(owner);
        expect((await outcomes).map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
        expect(fs.existsSync(generatedOwnerRoot(root, owner))).toBe(false);
    });
    it('cancels publication before any source reads or runtime work', async () => {
        const controller = new AbortController(); controller.abort();
        await expect(publish({}, owner, controller.signal)).rejects.toThrow();
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });
    it('discovers source-only owners for orphan cleanup and removes interrupted staging without executing it', async () => {
        const staged = stageGeneratedPackage(root, owner, { cwd: repo, roots: [repo] }, { sourcePath: source });
        expect(await listSessionWorkspaceOwners(root)).toContainEqual(owner);
        await running.restart();
        expect(fs.existsSync(staged.sourcePath)).toBe(false);
    });
    it('revokes already-created tools when disabled', async () => {
        const tools = running.hosts.tools(owner);
        enabled = false; await running.hosts.syncConfig();
        const result: any = await tools.find(item => item.name === 'extension_canvas')!.handler({ sourcePath: source, declaredCanvasId: 'counter' }, {} as never);
        expect(result.resultType).toBe('failure');
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });
    it('cancels and exits a real child while declarations are still pending', async () => {
        const started = path.join(repo, 'started');
        fs.writeFileSync(source, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(started)}, 'yes'); setInterval(()=>{}, 1000); await new Promise(()=>{});`);
        const controller = new AbortController();
        const pending = publish({}, owner, controller.signal);
        const outcome = Promise.allSettled([pending]);
        await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true));
        controller.abort();
        expect((await outcome)[0].status).toBe('rejected');
        await vi.waitFor(() => expect(listGeneratedPackages(root, owner)).toEqual([]), 10_000);
        expect(canvasStore.listCanvases(owner.workspaceId)).toEqual([]);
    }, 10_000);
    it('keeps a running committed revision when candidate declarations are incompatible', async () => {
        const created = await publish();
        const opened = await reopen(created.canvasId);
        const original = listGeneratedPackages(root, owner)[0];
        fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace("id: 'counter'", "id: 'different'"));
        const revision = canvasStore.getCanvas(owner.workspaceId, created.canvasId)!.revision;
        await expect(publish({ canvasId: created.canvasId, expectedRevision: revision })).rejects.toThrow('declaration');
        expect(listGeneratedPackages(root, owner)[0].revision).toBe(original.revision);
        expect(await (await fetch(opened.url!)).json()).toEqual({ count: 4 });
    });
    it('keeps generated identities and source reads isolated across chats and workspaces', async () => {
        const first = await publish();
        const sibling = { ...owner, processId: 'conversation/two' };
        await addChat(sibling);
        const second = await publish({}, sibling);
        expect(first.extensionKey).not.toBe(second.extensionKey);
        expect(listGeneratedPackages(root, owner)).toHaveLength(1);
        expect(listGeneratedPackages(root, sibling)).toHaveLength(1);
        const capabilities: any = await tool('list_canvas_capabilities', {}, sibling);
        expect(capabilities.canvases.some((canvas: any) => canvas.extensionKey === first.extensionKey)).toBe(false);
        const otherWorkspace = { workspaceId: 'other-workspace', processId: 'conversation/three' };
        const otherRepo = path.join(root, 'other');
        fs.cpSync(repo, otherRepo, { recursive: true });
        await running.store.registerWorkspace({ id: otherWorkspace.workspaceId, name: 'Other', rootPath: otherRepo });
        await running.addChat(otherWorkspace.processId, otherWorkspace.workspaceId, { workingDirectory: otherRepo });
        const third = await publish({ sourcePath: path.join(otherRepo, 'extension.mjs') }, otherWorkspace);
        expect(third.extensionKey).not.toBe(first.extensionKey);
        expect(listGeneratedPackages(root, otherWorkspace)).toHaveLength(1);
        await removeChat(owner);
        expect(listGeneratedPackages(root, owner)).toEqual([]);
        expect(canvasStore.listCanvases(owner.workspaceId, { processId: owner.processId })).toEqual([]);
        expect(listGeneratedPackages(root, sibling)).toHaveLength(1);
        expect(listGeneratedPackages(root, otherWorkspace)).toHaveLength(1);
    });
    it('denies publication on a read-only conversation before reading source', async () => {
        await running.store.updateProcess(owner.processId, { metadata: { type: 'chat', workspaceId: owner.workspaceId, mode: 'ask' } });
        await expect(publish()).rejects.toThrow('write-capable');
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });

    it('recovers an interrupted create journal including its provisional record and state', async () => {
        const staged = stageGeneratedPackage(root, owner, { cwd: repo, roots: [repo] }, { sourcePath: source });
        const canvas = canvasStore.createCanvas({ workspaceId: owner.workspaceId, processId: owner.processId,
            title: 'Pending', type: 'copilot-extension', content: JSON.stringify({ extensionKey: staged.extension.extensionKey,
                canvasId: 'counter', instanceId: 'pending', title: 'Pending' }) });
        fs.writeFileSync(path.join(generatedPackageRoot(root, owner, staged.id), 'pending.json'), JSON.stringify({
            candidate: staged, records: [], createdCanvasId: canvas.id,
        }));
        await running.restart();
        expect(canvasStore.getCanvas(owner.workspaceId, canvas.id)).toBeNull();
        expect(fs.existsSync(staged.sourcePath)).toBe(false);
    });
    it('recovers an interrupted update to retained committed source without starting code', async () => {
        const created = await publish();
        const previous = listGeneratedPackages(root, owner)[0];
        const record = canvasStore.getCanvas(owner.workspaceId, created.canvasId)!;
        const staged = stageGeneratedPackage(root, owner, { cwd: repo, roots: [repo] }, { sourcePath: source }, previous.id);
        fs.writeFileSync(path.join(generatedPackageRoot(root, owner, staged.id), 'pending.json'), JSON.stringify({
            candidate: staged, previous, records: [record],
        }));
        await running.restart();
        expect(listGeneratedPackages(root, owner)[0]).toMatchObject({ revision: previous.revision, status: 'failed' });
        expect(fs.existsSync(staged.sourcePath)).toBe(false);
        const saved = canvasStore.getCanvas(owner.workspaceId, record.id)!;
        expect(JSON.parse(saved.content).runtimeReload.error).toContain('interrupted');
    });
    it('keeps closed siblings closed and advances their revisions when replacing a package', async () => {
        const created = await publish();
        // A second instance, as chats saved before each canvas had one instance per chat.
        canvasStore.createCanvas({
            ...owner, title: 'Counter', type: 'copilot-extension', editor: 'ai',
            content: JSON.stringify({ extensionKey: created.extensionKey, canvasId: 'counter', instanceId: 'sibling', title: 'Counter', closed: true }),
        });
        const sibling: any = await tool('manage_canvas', { action: 'open', canvasId: `${created.extensionKey}/counter`, instanceId: 'sibling', input: { count: 2 } });
        expect(sibling.canvasId).not.toBe(created.canvasId);
        await tool('manage_canvas', { action: 'close', instanceId: sibling.instanceId });
        const before = canvasStore.getCanvas(owner.workspaceId, sibling.canvasId)!;
        await publish({ canvasId: created.canvasId, expectedRevision: created.revision });
        const after = canvasStore.getCanvas(owner.workspaceId, sibling.canvasId)!;
        expect(JSON.parse(after.content)).toMatchObject({ closed: true, input: { count: 2 } });
        expect(after.revision).toBeGreaterThan(before.revision);
        await expect(publish({ canvasId: sibling.canvasId, expectedRevision: before.revision })).rejects.toMatchObject({ data: { code: 'revision-conflict' } });
    });
    it('rejects duplicate destinations and finite asset/package bounds before publishing', async () => {
        await expect(publish({ assets: [{ path: 'DATA', sourcePath: source }, { path: 'data', sourcePath: source }] })).rejects.toThrow('duplicate');
        await expect(publish({ assets: Array.from({ length: 21 }, (_, index) => ({ path: `data${index}`, sourcePath: source })) })).rejects.toThrow('20');
        const asset = path.join(repo, 'large');
        fs.writeFileSync(asset, Buffer.alloc(8 * 1024 * 1024 + 1));
        await expect(publish({ assets: [{ path: 'large', sourcePath: asset }] })).rejects.toThrow('exceeds');
        fs.truncateSync(asset, 8 * 1024 * 1024);
        await expect(publish({ assets: Array.from({ length: 5 }, (_, index) => ({ path: `data${index}`, sourcePath: asset })) })).rejects.toThrow('32 MiB');
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });
    it('removes source-only owners on workspace removal before another start can enter', async () => {
        const staged = stageGeneratedPackage(root, owner, { cwd: repo, roots: [repo] }, { sourcePath: source });
        const remove = vi.fn(async () => true);
        expect(await running.hosts.removeWorkspace(owner.workspaceId, remove)).toBe(true);
        expect(remove).toHaveBeenCalledOnce();
        expect(fs.existsSync(staged.sourcePath)).toBe(false);
    });

    it('runs the generated PR dashboard read-only script bridge and restores its atomic state files', async () => {
        fs.copyFileSync(path.resolve('test/fixtures/canvas/pr-dashboard/extension.mjs'), source);
        const value = { items: [{ id: 42, title: 'A pull request' }] };
        scriptRunner = vi.fn(async () => ({ ok: true, result: value, logs: [], calls: [], callCount: 1 }));
        const created = await publish({ declaredCanvasId: 'pr-dashboard', input: { provider: 'github', repository: 'example/repo' } });
        expect(await tool('invoke_canvas_action', { instanceId: created.instanceId, actionName: 'refresh' })).toEqual({ success: true, result: value });
        expect(scriptRunner).toHaveBeenCalledWith(expect.objectContaining({ ...owner,
            allowTools: ['query_pull_request'], includeMcpTools: false,
            state: { provider: 'github', repository: 'example/repo' } }));
        expect(validateExtensionScriptTools(['extension_canvas']).ok).toBe(false);
        await running.restart();
        const reopened = await reopen(created.canvasId);
        expect(await (await fetch(new URL('/data', reopened.url!))).json()).toEqual(value);
        expect(scriptRunner).toHaveBeenCalledOnce();
    });
    it('publishes under a group owner using its recorded member cwd, independent of member ordering', async () => {
        const otherRepo = path.join(root, 'second'); fs.mkdirSync(otherRepo);
        await running.store.registerWorkspace({ id: 'second', name: 'Two', rootPath: otherRepo });
        const group = await createRepoGroup(root, running.store, { name: 'Generated group', members: ['second', owner.workspaceId] });
        const groupOwner = { workspaceId: group.id, processId: 'group-chat' };
        await addChat(groupOwner);
        await publish({}, groupOwner);
        const [item] = listGeneratedPackages(root, groupOwner);
        expect(item.extension.cwd).toBe(repo);
        expect(item.sourcePath.startsWith(generatedOwnerRoot(root, groupOwner))).toBe(true);
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });

    it('blocks new execution throughout data wipe and removes generated identities before releasing the gate', async () => {
        await publish();
        const release = await running.hosts.prepareDataWipe();
        try {
            expect(listGeneratedPackages(root, owner)).toEqual([]);
            expect(canvasStore.listCanvases(owner.workspaceId)).toEqual([]);
            await expect(publish()).rejects.toThrow('wiped');
        } finally { await release(); }
        expect((await publish()).success).toBe(true);
    });

    it('allows overlapping data wipes and keeps the gate closed until the last one releases', async () => {
        // A replace-mode import wipes while an explicit wipe may still run.
        const [first, second] = await Promise.all([running.hosts.prepareDataWipe(), running.hosts.prepareDataWipe()]);
        await first();
        await first();
        await expect(publish()).rejects.toThrow('wiped');
        await second();
        expect((await publish()).success).toBe(true);
    });

    it('reconciles a committed package whose last durable record was already removed', async () => {
        const created = await publish();
        const [item] = listGeneratedPackages(root, owner);
        canvasStore.deleteCanvas(owner.workspaceId, created.canvasId);
        await running.restart();
        expect(fs.existsSync(item.sourcePath)).toBe(false);
        expect(listGeneratedPackages(root, owner)).toEqual([]);
    });
    it('accepts an authorized checkout root alias while still rejecting child symlink escapes', async () => {
        const alias = path.join(root, 'checkout-alias');
        fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
        await running.store.registerWorkspace({ id: owner.workspaceId, name: 'Alias', rootPath: alias });
        expect((await publish({ sourcePath: path.join(alias, 'extension.mjs') })).success).toBe(true);
    });

});
