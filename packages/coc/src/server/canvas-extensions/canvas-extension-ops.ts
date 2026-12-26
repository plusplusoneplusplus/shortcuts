/**
 * Copilot extension canvases for the RPC services: discovery (ExtensionService),
 * opening a canvas (FileService.RunCanvas open_extension) and extension slash commands
 * (ChatService.RunCommand). Errors are `CanvasExtensionOpError`s the services
 * map to Connect codes.
 */

import type { CanvasRecord } from '../canvas/canvas-store';
import type { CanvasExtensionRuntime, FrontOpenedCanvas } from './front-canvas-extensions';

/** off: canvas extensions are turned off. not-found: no such extension canvas. failed: the extension failed. */
export class CanvasExtensionOpError extends Error {
    constructor(readonly kind: 'off' | 'not-found' | 'failed', message: string) {
        super(message);
    }
}

export interface OpenedCanvasExtension {
    canvas: CanvasRecord;
    instanceId: string;
    title: string;
    url?: string;
    embed: string;
    extensionKey: string;
}

export interface CanvasExtensionOps {
    /** Reopens a saved extension canvas (restarting the extension when `reload`). */
    reopen(workspaceId: string, canvasId: string, options: { reload: boolean; signal?: AbortSignal }): Promise<OpenedCanvasExtension>;
    /** Opens an extension's first canvas in the chat, reusing the chat's saved instance. */
    openByKey(workspaceId: string, processId: string, extensionKey: string): Promise<OpenedCanvasExtension>;
    /** Runs `/name args` when an extension of the chat registers it; false when none does or extensions are off. */
    runCommand(workspaceId: string, processId: string, name: string, args: string, signal?: AbortSignal): Promise<boolean>;
}

export function createCanvasExtensionOps(runtime: CanvasExtensionRuntime): CanvasExtensionOps {
    const { canvasStore, hosts } = runtime;
    const enabled = () => runtime.config().canvasExtensions?.enabled === true;
    /** The canvas that `open` opened; what the extension says about a failure comes first. */
    const opened = async (workspaceId: string, open: () => Promise<FrontOpenedCanvas>): Promise<OpenedCanvasExtension> => {
        const { canvasId, instanceId, title, url, embed, extensionKey } = await open().catch((error: unknown) => { throw failed(error); });
        const canvas = canvasStore.getCanvas(workspaceId, canvasId);
        if (!canvas) throw new CanvasExtensionOpError('failed', 'Canvas record is missing after opening');
        return { canvas, instanceId, title, url, embed, extensionKey };
    };

    return {
        async reopen(workspaceId, canvasId, options) {
            if (!enabled()) throw new CanvasExtensionOpError('off', 'Canvas extensions are turned off');
            const canvas = canvasStore.getCanvas(workspaceId, canvasId);
            if (!canvas || canvas.type !== 'copilot-extension') throw new CanvasExtensionOpError('not-found', 'Canvas not found');
            const { processId } = canvas;
            if (!processId) throw new CanvasExtensionOpError('failed', 'Canvas has no owning conversation');
            return opened(workspaceId, () => hosts.reopen({ workspaceId, processId }, canvasId, options));
        },

        async openByKey(workspaceId, processId, extensionKey) {
            if (!enabled()) throw new CanvasExtensionOpError('off', 'Canvas extensions are turned off');
            return opened(workspaceId, () => hosts.openByKey({ workspaceId, processId }, extensionKey));
        },

        async runCommand(workspaceId, processId, name, args, signal) {
            if (!enabled()) return false;
            try {
                return await hosts.runNamedCommand({ workspaceId, processId }, name, args, signal);
            } catch (error) {
                throw failed(error);
            }
        },
    };
}

function failed(error: unknown): CanvasExtensionOpError {
    const data = (error as { data?: { message?: unknown } } | null)?.data;
    return new CanvasExtensionOpError('failed', typeof data?.message === 'string' ? data.message : error instanceof Error ? error.message : String(error));
}
