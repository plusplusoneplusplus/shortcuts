/**
 * Copilot extension canvases for the RPC services: discovery (ExtensionService),
 * opening a canvas (FileService.RunCanvas open_extension) and extension slash commands
 * (ChatService.RunCommand). Errors are `CanvasExtensionOpError`s the services
 * map to Connect codes.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { CanvasRecord } from '../canvas/canvas-store';
import { discoverCanvasExtensions } from './discovery';
import { FrontCanvasExtensions } from './front-canvas-extensions';
import { resolveOwnerCanvasExtensions } from './generated-packages';
import {
    canvasExtensionFailure, openCanvasExtensionByKey, reopenCanvasExtension, type CanvasExtensionRuntime,
} from './instance-service';

/** off: canvas extensions are turned off. not-found: no such extension canvas. failed: the extension failed. */
export class CanvasExtensionOpError extends Error {
    constructor(readonly kind: 'off' | 'not-found' | 'failed', message: string) {
        super(message);
    }
}

export interface CanvasExtensionSummary { extensionKey: string; name: string; description?: string }

export interface OpenedCanvasExtension {
    canvas: CanvasRecord;
    instanceId: string;
    title: string;
    url?: string;
    embed: string;
    extensionKey: string;
}

export interface CanvasExtensionOps {
    /** Discovered extensions; empty while canvas extensions are off. Never starts extension code. */
    list(workspaceId: string): Promise<CanvasExtensionSummary[]>;
    /** Reopens a saved extension canvas (restarting the extension when `reload`). */
    reopen(workspaceId: string, canvasId: string, options: { reload: boolean; signal?: AbortSignal }): Promise<OpenedCanvasExtension>;
    /** Opens an extension's first canvas in the chat, reusing the chat's saved instance. */
    openByKey(workspaceId: string, processId: string, extensionKey: string): Promise<OpenedCanvasExtension>;
    /** Runs `/name args` when an extension of the chat registers it; false when none does or extensions are off. */
    runCommand(workspaceId: string, processId: string, name: string, args: string, signal?: AbortSignal): Promise<boolean>;
}

export function createCanvasExtensionOps(deps: {
    dataDir: string;
    processStore: ProcessStore;
    runtime?: CanvasExtensionRuntime;
}): CanvasExtensionOps {
    const enabled = () => deps.runtime?.config().canvasExtensions?.enabled ? deps.runtime : undefined;
    const failed = (error: unknown) => new CanvasExtensionOpError('failed', canvasExtensionFailure(error).error.message);

    const opened = (runtime: CanvasExtensionRuntime, workspaceId: string, result: {
        canvasId: string; instanceId: string; title: string; url?: string; embed: string; extensionKey: string;
    }): OpenedCanvasExtension => {
        const canvas = runtime.canvasStore.getCanvas(workspaceId, result.canvasId);
        if (!canvas) throw new CanvasExtensionOpError('failed', 'Canvas record is missing after opening');
        return { canvas, instanceId: result.instanceId, title: result.title, url: result.url, embed: result.embed, extensionKey: result.extensionKey };
    };

    return {
        async list(workspaceId) {
            const runtime = enabled();
            if (!runtime) return [];
            const extensions = await discoverCanvasExtensions({
                config: runtime.config(), store: deps.processStore, dataDir: deps.dataDir, workspaceId,
            });
            return extensions.map(({ extensionKey, name, description }) => ({ extensionKey, name, ...(description ? { description } : {}) }));
        },

        async reopen(workspaceId, canvasId, options) {
            const runtime = enabled();
            if (!runtime) throw new CanvasExtensionOpError('off', 'Canvas extensions are turned off');
            const canvas = runtime.canvasStore.getCanvas(workspaceId, canvasId);
            if (!canvas || canvas.type !== 'copilot-extension') throw new CanvasExtensionOpError('not-found', 'Canvas not found');
            if (!canvas.processId) throw new CanvasExtensionOpError('failed', 'Canvas has no owning conversation');
            const { hosts } = runtime;
            const owner = { workspaceId, processId: canvas.processId };
            try {
                const result = hosts instanceof FrontCanvasExtensions ? await hosts.reopen(owner, canvasId, options)
                    : await reopenCanvasExtension({ ...runtime, hosts, dataDir: deps.dataDir, processStore: deps.processStore, ...owner }, canvasId, options);
                return opened(runtime, workspaceId, result);
            } catch (error) {
                if (error instanceof CanvasExtensionOpError) throw error;
                throw failed(error);
            }
        },

        async openByKey(workspaceId, processId, extensionKey) {
            const runtime = enabled();
            if (!runtime) throw new CanvasExtensionOpError('off', 'Canvas extensions are turned off');
            const { hosts } = runtime;
            const owner = { workspaceId, processId };
            try {
                const result = hosts instanceof FrontCanvasExtensions ? await hosts.openByKey(owner, extensionKey)
                    : await openCanvasExtensionByKey({ ...runtime, hosts, dataDir: deps.dataDir, processStore: deps.processStore, ...owner }, extensionKey);
                return opened(runtime, workspaceId, result);
            } catch (error) {
                if (error instanceof CanvasExtensionOpError) throw error;
                throw failed(error);
            }
        },

        async runCommand(workspaceId, processId, name, args, signal) {
            const runtime = enabled();
            if (!runtime) return false;
            const { hosts } = runtime;
            const owner = { workspaceId, processId };
            try {
                if (hosts instanceof FrontCanvasExtensions) return await hosts.runNamedCommand(owner, name, args, signal);
                const extensions = await resolveOwnerCanvasExtensions({
                    ...owner, dataDir: deps.dataDir, store: deps.processStore, config: runtime.config(),
                });
                const registrations = await hosts.sessionRegistrations(owner, extensions);
                const target = registrations.find(item => item.commands.some(command => command.name === name));
                if (!target) return false;
                await hosts.runCommand(owner, target.extension, name, args, signal ?? new AbortController().signal);
                return true;
            } catch (error) {
                throw failed(error);
            }
        },
    };
}
