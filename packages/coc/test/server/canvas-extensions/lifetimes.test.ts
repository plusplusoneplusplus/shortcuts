import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canvasAgent, installExtension, notingCounter, startCanvasExtensions, type NotingExtension, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';

const owner = { workspaceId: 'workspace-1', processId: 'conversation-1' };
const sibling = { ...owner, processId: 'conversation-2' };
const elsewhere = { workspaceId: 'workspace-2', processId: 'conversation-3' };
const instance = { canvasId: 'counter', instanceId: 'instance-1' };
const counterOf = ({ workspaceId }: typeof owner) => `${workspaceId}:counter`;

/** Which extension processes run, for which chat, and what is left of a chat. */
describe('the extensions of the chats', () => {
    let root: string;
    let running: RunningCanvasExtensions;
    let agent: ReturnType<typeof canvasAgent>;
    let counter: NotingExtension;
    const entry = (workspace: string, name = 'counter') => path.join(root, workspace, '.github', 'extensions', name, 'extension.mjs');
    const open = (chat: typeof owner) => agent.open(chat, counterOf(chat), instance);
    const act = (chat: typeof owner, actionName: string, input?: object) => agent.invoke(chat, { instanceId: instance.instanceId, actionName, input });
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    beforeEach(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc canvas lifetimes ')));
        counter = notingCounter(root);
        const workspaces = [owner, elsewhere].map(({ workspaceId: id }) => ({ id, rootPath: path.join(root, id) }));
        for (const { id } of workspaces) {
            fs.mkdirSync(path.dirname(entry(id)), { recursive: true });
            fs.writeFileSync(entry(id), counter.source);
        }
        running = await startCanvasExtensions({ dataDir: path.join(root, 'data'), workspaces });
        for (const { processId, workspaceId } of [owner, sibling, elsewhere]) {await running.addChat(processId, workspaceId);}
        agent = canvasAgent(running);
    }, 60_000);

    afterEach(async () => {
        await running.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, 60_000);

    it('start once for calls at the same time', async () => {
        await Promise.all([open(owner), open(owner), running.hosts.session(owner)]);
        expect(counter.noted('start')).toHaveLength(1);
    });

    it('start again after a failed start', async () => {
        fs.writeFileSync(entry(owner.workspaceId), "throw new Error('startup failed');");
        await expect(open(owner)).rejects.toThrow();
        fs.writeFileSync(entry(owner.workspaceId), counter.source);
        await expect(open(owner)).resolves.toMatchObject({ instanceId: instance.instanceId });
    });

    it('get their canvases back after a crash, also when the first try fails', async () => {
        await agent.open(owner, counterOf(owner), { ...instance, input: { count: 5 } } as never);
        await expect(act(owner, 'crash')).rejects.toThrow();
        // The next process can't open the canvas.
        fs.writeFileSync(entry(owner.workspaceId), counter.source.replace("await held('open');", "throw new Error('reopen failed');"));
        await expect(act(owner, 'increment')).rejects.toThrow('reopen failed');
        fs.writeFileSync(entry(owner.workspaceId), counter.source);
        expect(await act(owner, 'increment')).toBe(6);
    });

    it('end while they start when their chat is deleted', async () => {
        fs.writeFileSync(counter.hold, '');
        const opening = open(owner).then(() => 'opened', () => 'refused');
        await vi.waitFor(() => expect(counter.noted('open')).toHaveLength(1), { timeout: 20_000 });
        await running.store.removeProcess(owner.processId);
        running.hosts.onProcessChange({ type: 'process-removed', process: { id: owner.processId, metadata: { workspaceId: owner.workspaceId } } as never });
        expect(await opening).toBe('refused');
        await expect(open(owner)).rejects.toThrow('missing, archived or owned');
        expect(counter.noted('start')).toHaveLength(1);
    });

    it('keep running in other workspaces when the chats of one are cleared', async () => {
        await open(owner);
        await open(elsewhere);
        const { pid } = await act(owner, 'environment');
        await running.store.removeProcess(owner.processId);
        running.hosts.onProcessChange({ type: 'processes-cleared' });
        await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000 });
        expect(await act(elsewhere, 'increment')).toBe(1);
        expect(counter.noted('start')).toHaveLength(2);
    });

    it('keep a folder per chat, across restarts and extensions, until the chat goes', async () => {
        installExtension(path.join(root, owner.workspaceId), 'second', entry(owner.workspaceId));
        const chats = [owner, sibling, elsewhere];
        const folders: string[] = [];
        for (const [index, chat] of chats.entries()) {
            await open(chat);
            folders.push(await act(chat, 'workspace-path'));
            expect(await act(chat, 'workspace-write', { value: `value-${index}` })).toBe(true);
        }
        expect(new Set(folders).size).toBe(3);
        await agent.open(owner, `${owner.workspaceId}:second`, { ...instance, instanceId: 'second-1' });
        expect(await agent.invoke(owner, { instanceId: 'second-1', actionName: 'workspace-read' })).toBe('value-0');

        await running.restart();
        for (const [index, chat] of chats.entries()) {
            expect(await act(chat, 'workspace-path')).toBe(folders[index]);
            expect(await act(chat, 'workspace-read')).toBe(`value-${index}`);
        }

        await running.store.removeProcess(owner.processId);
        running.hosts.onProcessChange({ type: 'process-removed', process: { id: owner.processId, metadata: { workspaceId: owner.workspaceId } } as never });
        await vi.waitFor(() => expect(fs.existsSync(folders[0])).toBe(false), { timeout: 20_000 });
        expect(await act(sibling, 'workspace-read')).toBe('value-1');
        await running.store.removeProcess(sibling.processId);
        running.hosts.onProcessChange({ type: 'processes-cleared' });
        await vi.waitFor(() => expect(fs.existsSync(folders[1])).toBe(false), { timeout: 20_000 });
        expect(await act(elsewhere, 'workspace-read')).toBe('value-2');
    }, 60_000);
});
