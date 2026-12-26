/**
 * The canvas extensions, which `coc-server` runs
 * (`rust/server/src/canvas_extensions.rs` in coc-native). This side passes on
 * what happens to chats and workspaces, and answers what an extension asks
 * about its conversation.
 */
import { createRequire } from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
    answerCanvasExtensionCall, followConversation, internalChannel, llmToolDefinition,
    type CanvasExtensionRuntime as ExtensionSdk, type ExtensionCommandDeclaration, type ExtensionToolDeclaration, type InternalChannelClient,
} from '@plusplusoneplusplus/coc-native';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { defineTool, servedByCocServer, type Tool } from '../../agents/types';
import type { CanvasStore } from '../canvas/canvas-store';
import type { CanvasUpdateNotifier } from '../canvas/canvas-update-notifier';
import type { FrontRegistration, FrontStream } from '../front-events';
import { generatedSourceContext } from './generated-source';
import { assertCanvasConversation, canvasExtensionCallbacks, type CanvasExtensionCallbackDeps, type CanvasExtensionOwner } from './host-callbacks';

/** Stopping extensions waits for their processes. */
const STOP_TIMEOUT_MS = 120_000;
const TOOLS = ['extension_canvas', 'list_canvas_capabilities', 'manage_canvas', 'invoke_canvas_action'] as const;

const bundledRequire = createRequire(__filename);

/** This internal module is read from the exact installed SDK, keeping its pin authoritative. */
function sdkProtocolVersion(): number {
    const sdkDirectory = path.dirname(bundledRequire.resolve('@github/copilot-sdk'));
    return bundledRequire(path.join(sdkDirectory, 'sdkProtocolVersion.js')).getSdkProtocolVersion();
}

/** Runs extensions with CoC's copy of the Copilot SDK. */
export const canvasExtensionSdk = (): ExtensionSdk => ({
    sdkResolverUrl: pathToFileURL(path.join(__dirname, 'coc-sdk-resolver.mjs')).href,
    protocolVersion: sdkProtocolVersion(),
});

export interface FrontCanvasExtensionDeps extends CanvasExtensionCallbackDeps {
    config: () => Pick<CLIConfig, 'canvasExtensions'>;
    dataDir: string;
    store: ProcessStore;
    canvasStore: CanvasStore;
    notifier: CanvasUpdateNotifier;
}

/** What services and turns need of the extensions. */
export interface CanvasExtensionRuntime extends Pick<FrontCanvasExtensionDeps, 'config' | 'canvasStore' | 'notifier'> {
    hosts: FrontCanvasExtensions;
}

/** What an opened canvas is to the services. */
export interface FrontOpenedCanvas {
    canvasId: string;
    instanceId: string;
    title: string;
    url?: string;
    embed: string;
    extensionKey: string;
}

/** An extension that runs for a chat, with what it registered. */
export interface FrontExtensionSession {
    extension: { extensionKey: string; name: string };
    tools: ExtensionToolDeclaration[];
    commands: ExtensionCommandDeclaration[];
}

export class FrontCanvasExtensions {
    /** The extensions that run, by coc-server's id for the start. */
    private readonly running = new Map<string, ReturnType<typeof canvasExtensionCallbacks>>();
    private configured: Promise<unknown> = Promise.resolve();

    constructor(private readonly deps: FrontCanvasExtensionDeps, private readonly channel: Pick<InternalChannelClient, 'call' | 'stream'> = internalChannel()) {}

    /** Says how extensions run, then cleans up after the chats that went while the server was down. */
    async start(): Promise<void> {
        await this.syncConfig();
        await this.call('sweep', { recover: true });
    }

    /** Turning extensions off stops them all. */
    syncConfig(): Promise<void> {
        const { sdkResolverUrl, protocolVersion } = canvasExtensionSdk();
        const configured = this.configured.catch(() => undefined).then(async () => {
            await this.call('configure', {
                enabled: this.enabled(),
                runtime: {
                    command: process.execPath, args: ['--import', sdkResolverUrl], protocolVersion,
                    env: [
                        ['COPILOT_HOME', path.join(this.deps.dataDir, 'canvas-ext', 'home')],
                        ...(process.versions.electron ? [['ELECTRON_RUN_AS_NODE', '1']] : []),
                    ],
                },
            });
        });
        this.configured = configured;
        return configured;
    }

    onProcessChange(event: Parameters<NonNullable<ProcessStore['onProcessChange']>>[0]): void {
        const workspaceId = event.process?.metadata?.workspaceId;
        let cleanup: Promise<unknown> | undefined;
        if (event.type === 'processes-cleared') {
            cleanup = this.call('sweep', { recover: false });
        } else if (event.process && typeof workspaceId === 'string' && (event.type === 'process-removed' || event.process.archived)) {
            cleanup = this.call('stop-chat', { workspaceId, processId: event.process.id, deleted: event.type === 'process-removed' });
        }
        void cleanup?.catch(error => this.deps.log(`Canvas conversation cleanup failed: ${error}`));
    }

    async removeWorkspace(workspaceId: string, remove: () => Promise<boolean>): Promise<boolean> {
        await this.call('remove-workspace', { workspaceId });
        let removed = false;
        try {
            removed = await remove();
        } finally {
            await this.call('workspace-removed', { workspaceId, removed });
        }
        return removed;
    }

    /** No extension starts until the answer is called and has settled. */
    async prepareDataWipe(): Promise<() => Promise<void>> {
        await this.call('prepare-wipe', null);
        let released = false;
        return async () => {
            if (released) {return;}
            released = true;
            await this.call('wiped', null).catch(error => this.deps.log(`Canvas extensions stay off after the wipe: ${error}`));
        };
    }

    /** `coc-server` ends its extensions when it stops. */
    async dispose(): Promise<void> {}

    reopen(owner: CanvasExtensionOwner, canvasId: string, { reload, signal }: { reload: boolean; signal?: AbortSignal }): Promise<FrontOpenedCanvas> {
        return this.ask('reopen', { ...owner, canvasId, reload }, signal);
    }

    openByKey(owner: CanvasExtensionOwner, extensionKey: string): Promise<FrontOpenedCanvas> {
        return this.ask('open-by-key', { ...owner, extensionKey });
    }

    runNamedCommand(owner: CanvasExtensionOwner, name: string, args: string, signal?: AbortSignal): Promise<boolean> {
        return this.ask('command', { ...owner, name, args }, signal);
    }

    async session(owner: CanvasExtensionOwner): Promise<FrontExtensionSession[]> {
        const session = JSON.parse(await this.call<string>('session', { ...owner })) as (FrontExtensionSession['extension'] & Omit<FrontExtensionSession, 'extension'>)[];
        return session.map(({ extensionKey, name, tools, commands }) => ({ extension: { extensionKey, name }, tools, commands }));
    }

    callTool(owner: CanvasExtensionOwner, { extensionKey }: { extensionKey: string },
        { name, arguments: args }: { name: string; arguments: Record<string, unknown> }, signal?: AbortSignal): Promise<unknown> {
        return this.ask('session-tool', { ...owner, extensionKey, name, args: JSON.stringify(args) }, signal);
    }

    /** Marks a tool that an extension brought as one `coc-server` can run itself. */
    served(owner: CanvasExtensionOwner, extensionKey: string, tool: Tool<any>): Tool<any> {
        return servedByCocServer(tool, { context: () => ({ ...owner, canvasExtension: extensionKey }), host: () => ({}) });
    }

    /** The agent's canvas tools; none while extensions are off. */
    tools({ workspaceId, processId }: CanvasExtensionOwner): Tool<unknown>[] {
        if (!this.enabled()) {return [];}
        return TOOLS.map(name => servedByCocServer(defineTool(name, {
            ...llmToolDefinition(name),
            handler: (args, invocation) =>
                this.ask('tool', { workspaceId, processId, name, args: JSON.stringify(args ?? {}) }, invocation?.signal),
        }), { context: () => ({ workspaceId, processId }), host: () => ({}) }));
    }

    /** What `coc-server` asks and tells while it runs the extensions. */
    registration(): FrontRegistration {
        /** One line, `{result}` as JSON or `{error}`; closing the stream aborts. */
        const answer = (work: (signal: AbortSignal) => Promise<unknown>): ((send: (line: unknown) => void) => () => void) => send => {
            const closed = new AbortController();
            work(closed.signal).then(
                result => send({ result: JSON.stringify(result ?? null) }),
                (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
            );
            return () => closed.abort();
        };
        const streams: Record<string, FrontStream> = {
            'canvas-extension-host': ({ host, workspaceId, chatId, extensionKey }, send) => {
                if (typeof host !== 'string' || typeof workspaceId !== 'string' || typeof chatId !== 'string' || typeof extensionKey !== 'string') {return undefined;}
                const owner = { workspaceId, processId: chatId };
                const callbacks = canvasExtensionCallbacks(this.deps, owner, extensionKey, {
                    assertActive: () => {
                        this.assertEnabled();
                        if (!this.running.has(host)) {throw new Error('Canvas conversation runtime has stopped');}
                    },
                    assertOwner: () => assertCanvasConversation(this.deps.store, owner, () => this.assertEnabled()),
                });
                this.running.set(host, callbacks);
                const unfollow = callbacks.events && followConversation(callbacks.events, (event, snapshot) => send({ event, snapshot }),
                    error => this.deps.log(`[canvas-extension ${extensionKey}] Canvas session event failed: ${error}`));
                return () => {
                    this.running.delete(host);
                    unfollow?.();
                };
            },
            'canvas-extension-call': ({ host, method, params }, send) => {
                if (typeof host !== 'string' || typeof method !== 'string' || typeof params !== 'string') {return undefined;}
                return answer(async signal => {
                    const callbacks = this.running.get(host);
                    if (!callbacks) {throw new Error('Canvas conversation runtime has stopped');}
                    return answerCanvasExtensionCall(callbacks, method, JSON.parse(params) as Record<string, unknown>, signal);
                })(send);
            },
            'canvas-extension-source': ({ workspaceId, chatId }, send) => {
                if (typeof workspaceId !== 'string' || typeof chatId !== 'string') {return undefined;}
                return answer(() => generatedSourceContext(this.deps.dataDir, { workspaceId, processId: chatId }, this.deps.store))(send);
            },
        };
        return {
            streams,
            events: {
                'canvas-extension-saved': {
                    fields: ['repoId', 'artifactId', 'change'],
                    handle: ({ repoId, artifactId, change }) => {
                        const canvas = this.deps.canvasStore.getCanvas(repoId, artifactId);
                        if (canvas) {this.deps.notifier.canvasUpdated(repoId, canvas, 'ai', change === 'refreshed' ? { refreshOnly: true } : undefined);}
                    },
                },
            },
        };
    }

    private enabled(): boolean {
        return this.deps.config().canvasExtensions?.enabled === true;
    }

    private assertEnabled(): void {
        if (!this.enabled()) {throw new Error('Canvas extensions are disabled');}
    }

    private call<T = unknown>(op: string, body: unknown): Promise<T> {
        return this.channel.call<T>('canvas_extensions', op, body, STOP_TIMEOUT_MS);
    }

    /** An operation that `signal` cancels: one line, `{ok}` as JSON, or `{error}` with what the extension said about it. */
    private async ask<T>(op: string, body: object, signal?: AbortSignal): Promise<T> {
        let answer: { ok?: string | null; error?: string; data?: string | null } | undefined;
        await this.channel.stream('canvas_extensions', op, body, line => { answer = line as typeof answer; }, signal);
        if (!answer) {throw new Error('coc-server ended the canvas call without an answer');}
        if (answer.error !== undefined) {
            throw Object.assign(new Error(answer.error), answer.data ? { data: JSON.parse(answer.data) as unknown } : {});
        }
        return (typeof answer.ok === 'string' ? JSON.parse(answer.ok) : undefined) as T;
    }
}
