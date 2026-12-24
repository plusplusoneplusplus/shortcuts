import { llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import { defineTool, type Tool, type ToolInvocation } from '../../agents';
import { resolveOwnerCanvasExtensions, listGeneratedPackages } from '../canvas-extensions/generated-packages';
import { FrontCanvasExtensions } from '../canvas-extensions/front-canvas-extensions';
import { publishGeneratedCanvas, deleteGeneratedCanvas, type PublishGeneratedCanvasArgs } from '../canvas-extensions/generated-publication';
import { listCanvasExtensionInstances } from '../canvas-extensions/instance-records';
import {
    canvasExtensionFailure, openCanvasExtension, persistCanvasExtensionInstance, reloadCanvasExtensionInstances, runCanvasExtensionOperation,
    type CanvasExtensionInstanceDeps, type CanvasExtensionRuntime, type OpenCanvasExtensionArgs,
} from '../canvas-extensions/instance-service';

export type CanvasExtensionToolsDeps = Omit<CanvasExtensionInstanceDeps, 'hosts'> & Pick<CanvasExtensionRuntime, 'hosts'>;

export type { CanvasExtensionRuntime } from '../canvas-extensions/instance-service';

interface InvokeArgs { instanceId: string; actionName: string; input?: Record<string, unknown> }
type ManageArgs = { action: 'open' | 'close' | 'reload' | 'delete' } & Partial<OpenCanvasExtensionArgs>;

function requiredString(value: unknown, name: string): asserts value is string {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string`);
}

function validateInput(input: unknown): void {
    if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
        throw new Error('input must be an object');
    }
}

/** Fixed tools for every provider; the live gate also revokes already-created handlers. */
export function createCanvasExtensionTools({ hosts, ...rest }: CanvasExtensionToolsDeps): Tool<unknown>[] {
    if (!rest.config().canvasExtensions?.enabled) return [];
    const owner = { workspaceId: rest.workspaceId, processId: rest.processId };
    if (hosts instanceof FrontCanvasExtensions) return hosts.tools(owner);
    const deps: CanvasExtensionInstanceDeps = { ...rest, hosts };
    const discover = () => resolveOwnerCanvasExtensions({
        config: deps.config(), store: deps.processStore, dataDir: deps.dataDir, workspaceId: owner.workspaceId, processId: owner.processId,
    });
    const records = () => listCanvasExtensionInstances(deps.canvasStore, owner);
    const findInstance = (instanceId: string) => {
        requiredString(instanceId, 'instanceId');
        const found = records().find(record => record.instance.instanceId === instanceId);
        if (!found) throw new Error(`Unknown canvas instance: ${instanceId}`);
        return found;
    };
    const extensionFor = async (extensionKey: string) => {
        const extension = (await discover()).find(item => item.extensionKey === extensionKey);
        if (!extension) throw new Error(`Canvas extension is unavailable: ${extensionKey}`);
        return extension;
    };
    const toolResult = <T>(action: (args: T, signal?: AbortSignal) => Promise<unknown>) => async (args: T, invocation?: ToolInvocation) => {
        try {
            return await action(args, invocation?.signal);
        } catch (error) {
            const failure = canvasExtensionFailure(error);
            return { resultType: 'failure', textResultForLlm: JSON.stringify(failure) };
        }
    };
    const guarded = <T>(action: (args: T) => Promise<unknown>) =>
        toolResult((args: T) => runCanvasExtensionOperation(deps, () => action(args)));

    return [
        defineTool<PublishGeneratedCanvasArgs>('extension_canvas', {
            ...llmToolDefinition('extension_canvas'),
            handler: toolResult(async (args, signal) => {
                try { return await publishGeneratedCanvas(deps, args, signal); }
                catch (error) {
                    if ((error as { data?: unknown })?.data) throw error;
                    const message = error instanceof Error ? error.message : String(error);
                    const code = signal?.aborted ? 'cancelled'
                        : /disabled/i.test(message) ? 'disabled'
                        : /owner|conversation|revoked/i.test(message) ? 'owner-unavailable'
                        : /invalid|required|must be|exceeds|at most|authorized|declaration|write-capable/i.test(message) ? 'invalid-input'
                        : 'startup-failure';
                    throw Object.assign(new Error(message), { data: { code, message } });
                }
            }),
        }),
        defineTool('list_canvas_capabilities', {
            ...llmToolDefinition('list_canvas_capabilities'),
            handler: guarded(async () => {
                const canvases = [];
                const failed = new Set(listGeneratedPackages(deps.dataDir, deps).filter(item => item.status !== 'committed').map(item => item.extension.extensionKey));
                for (const extension of await discover()) {
                    if (failed.has(extension.extensionKey)) continue;
                    for (const declaration of await deps.hosts.declarations(owner, extension)) {
                        canvases.push({ ...declaration, id: `${extension.extensionKey}/${declaration.id}`, extensionKey: extension.extensionKey });
                    }
                }
                return { success: true, canvases };
            }),
        }),
        defineTool<ManageArgs>('manage_canvas', {
            ...llmToolDefinition('manage_canvas'),
            handler: toolResult(async (args, signal) => args?.action === 'open'
                ? openCanvasExtension(deps, args as OpenCanvasExtensionArgs)
                : runCanvasExtensionOperation(deps, async () => {
                    if (args?.action !== 'close' && args?.action !== 'reload' && args?.action !== 'delete') throw new Error('action must be "open", "close" or "reload"');
                    for (const name of ['canvasId', 'input'] as const) {
                        if (args[name] !== undefined) throw new Error(`${name} is not supported for action "${args.action}"`);
                    }
                    const { canvas, instance } = findInstance(args.instanceId as string);
                    if (args.action === 'delete') return deleteGeneratedCanvas(deps, instance.extensionKey);
                    if (args.action === 'reload') {
                        signal?.throwIfAborted();
                        if (instance.closed) throw new Error('Canvas instance is closed; reopen it before reloading');
                        return reloadCanvasExtensionInstances(deps, { canvas, instance }, signal);
                    }
                    if (!instance.closed) {
                        await deps.hosts.close(owner, await extensionFor(instance.extensionKey), instance.instanceId);
                        persistCanvasExtensionInstance(deps, { ...instance, closed: true }, canvas);
                    }
                    return { success: true, instanceId: instance.instanceId };
                })),
        }),
        defineTool<InvokeArgs>('invoke_canvas_action', {
            ...llmToolDefinition('invoke_canvas_action'),
            handler: toolResult((args, signal) => runCanvasExtensionOperation(deps, async () => {
                signal?.throwIfAborted();
                requiredString(args?.actionName, 'actionName');
                validateInput(args.input);
                const { instance } = findInstance(args.instanceId);
                if (instance.closed) throw new Error('Canvas instance is closed; reopen it with manage_canvas action "open"');
                if (listGeneratedPackages(deps.dataDir, deps).some(item => item.extension.extensionKey === instance.extensionKey && item.status !== 'committed')) {
                    throw new Error('Publication failed; explicitly reload the canvas before invoking an action');
                }
                const result = await deps.hosts.invoke(owner, await extensionFor(instance.extensionKey), args);
                signal?.throwIfAborted();
                return { success: true, result };
            })),
        }),
    ] as Tool<unknown>[];
}
