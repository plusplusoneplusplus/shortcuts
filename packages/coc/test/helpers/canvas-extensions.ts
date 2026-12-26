/**
 * Canvas extensions as a server runs them: coc-server keeps them, and this
 * process answers what they ask of their chats, on the chat database in
 * `dataDir`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { SqliteProcessStore, type ProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { startFrontBesideStandIn, type StandInFront } from '../conformance/targets';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { FrontCanvasExtensions, type CanvasExtensionRuntime, type FrontCanvasExtensionDeps } from '../../src/server/canvas-extensions/front-canvas-extensions';
import type { CanvasExtensionOwner } from '../../src/server/canvas-extensions/host-callbacks';
import { canvasExtensionsFrontRegistration } from '../../src/server/canvas-extensions/front-registration';

/** An extension that notes what it does, and waits when told to. */
export interface NotingExtension {
    /** The source to write as `extension.mjs`. */
    source: string;
    /** While this file is there, an opening or an `increment` waits once it is noted. */
    hold: string;
    noted(what: 'start' | 'open' | 'close' | 'increment'): { chat: string; cwd: string }[];
}

/** The counter of `fixtures/canvas-extensions/minimal`, with its notes in `folder`. */
export function notingCounter(folder: string): NotingExtension {
    const [notes, hold] = ['notes', 'hold'].map(name => path.join(folder, name));
    const counter = fs.readFileSync(path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs'), 'utf8')
        .replace('async open(ctx) {', "async open(ctx) { await held('open');")
        .replace('async onClose(ctx) {', "async onClose(ctx) { note('close');")
        .replace('handler: ctx => ++instances.get(ctx.instanceId).state.count }', "handler: async ctx => { await held('increment'); return ++instances.get(ctx.instanceId).state.count; } }");
    return {
        hold,
        source: `import { appendFileSync as append, existsSync as exists } from 'node:fs';
const note = what => append(${JSON.stringify(notes)}, JSON.stringify({ what, chat: process.env.SESSION_ID, cwd: process.cwd() }) + '\\n');
const held = async what => { note(what); while (exists(${JSON.stringify(hold)})) await new Promise(resolve => setTimeout(resolve, 10)); };
note('start');
${counter}`,
        noted: what => (fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8').split('\n').filter(Boolean) : [])
            .map(line => JSON.parse(line) as { what: string; chat: string; cwd: string }).filter(note => note.what === what),
    };
}

export interface CanvasExtensionsOptions extends Partial<Omit<FrontCanvasExtensionDeps, 'dataDir' | 'store' | 'canvasStore'>> {
    dataDir: string;
    /** Turns extensions on and off; call `hosts.syncConfig()` after a change. */
    enabled?: () => boolean;
    workspaces?: Pick<WorkspaceInfo, 'id' | 'rootPath'>[];
}

export interface RunningCanvasExtensions {
    store: SqliteProcessStore;
    /** What the services and turns get. */
    runtime: CanvasExtensionRuntime;
    readonly hosts: FrontCanvasExtensions;
    /** A chat that may have canvases. */
    addChat(id: string, workspaceId: string, chat?: Partial<Parameters<ProcessStore['addProcess']>[0]>): Promise<void>;
    /** Ends coc-server with its extensions and starts another on the same data. */
    restart(): Promise<void>;
    close(): Promise<void>;
}

export async function startCanvasExtensions({ dataDir, enabled = () => true, workspaces = [], ...deps }: CanvasExtensionsOptions): Promise<RunningCanvasExtensions> {
    fs.mkdirSync(dataDir, { recursive: true });
    const config = deps.config ?? (() => ({ canvasExtensions: { enabled: enabled() } }));
    const canvasStore = new CanvasStore(dataDir);
    const notifier = deps.notifier ?? { canvasUpdated: () => {} };
    let front: StandInFront;
    let hosts: FrontCanvasExtensions;
    let store: SqliteProcessStore | undefined;
    const start = async () => {
        // What an extension says goes to `send` here.
        front = await startFrontBesideStandIn({ COC_STORE_OWNER_CANVAS_EXTENSIONS: 'server', COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_CHAT_DELIVERY: 'node' });
        await front.channel.call('sqlite', 'open', { dataDir });
        store ??= new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const serving = hosts = new FrontCanvasExtensions({ log: () => {}, ...deps, config, store, dataDir, canvasStore, notifier }, front.channel);
        await front.serveEvents([
            serving.registration(),
            canvasExtensionsFrontRegistration({ dataDir, store, config: config as never, canvasExtensions: { runCommand: async () => false } }),
        ]);
        await serving.start();
    };
    await start();
    for (const workspace of workspaces) {await store!.registerWorkspace({ name: workspace.id, ...workspace });}
    return {
        store: store!,
        runtime: { config, get hosts() { return hosts; }, canvasStore, notifier },
        get hosts() { return hosts; },
        addChat: (id, workspaceId, chat) => store!.addProcess({
            id, type: 'chat', status: 'completed', promptPreview: 'Canvas', fullPrompt: 'Canvas', startTime: new Date(), ...chat,
            metadata: { type: 'chat', workspaceId, mode: 'autopilot', ...chat?.metadata },
        } as Parameters<ProcessStore['addProcess']>[0]),
        async restart() {
            await front.close();
            await start();
        },
        async close() {
            await front.close();
            store?.close();
        },
    };
}

/** Puts an extension's folder or its `extension.mjs` (`from`) into a repo. */
export function installExtension(repo: string, name: string, from: string): void {
    const folder = path.join(repo, '.github', 'extensions', name);
    fs.mkdirSync(folder, { recursive: true });
    if (fs.statSync(from).isDirectory()) {fs.cpSync(from, folder, { recursive: true });}
    else {fs.copyFileSync(from, path.join(folder, 'extension.mjs'));}
}

/** Opens, uses and closes canvases as an agent does; a failure throws what the agent reads. */
export function canvasAgent(running: Pick<RunningCanvasExtensions, 'hosts'>) {
    async function call(owner: CanvasExtensionOwner, name: string, args: object): Promise<any> {
        const result = await running.hosts.tools(owner).find(tool => tool.name === name)!.handler(args, {} as never) as any;
        if (result?.resultType !== 'failure') {return result;}
        throw new Error(JSON.parse(result.textResultForLlm).error.message);
    }
    return {
        open: (owner: CanvasExtensionOwner, extensionKey: string, { canvasId, ...instance }: { canvasId: string; instanceId: string; input?: object }): Promise<{ url: string }> =>
            call(owner, 'manage_canvas', { action: 'open', canvasId: `${extensionKey}/${canvasId}`, ...instance }),
        close: (owner: CanvasExtensionOwner, instanceId: string) => call(owner, 'manage_canvas', { action: 'close', instanceId }),
        invoke: async (owner: CanvasExtensionOwner, action: { instanceId: string; actionName: string; input?: object }): Promise<any> =>
            (await call(owner, 'invoke_canvas_action', action)).result,
    };
}
