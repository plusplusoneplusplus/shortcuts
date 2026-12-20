import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeQueueBuildFollowPrompt', 'forgeQueueIsValidPauseHours', 'forgeQueueIsValidTaskDelay',
    'forgeQueueToProcessId', 'forgeQueueToTaskId', 'forgeQueueIsProcessId', 'forgeQueueEnsureProcessId',
] as const;

export type NativeForgeQueueAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeQueueAddon(addon: unknown): addon is NativeForgeQueueAddon {
    const candidate = addon as NativeForgeQueueAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeQueue(): NativeForgeQueueAddon {
    const addon = loadNativeAddon();
    if (isForgeQueueAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge queue capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeQueueStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeQueueAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge queue capability' };
}

export function forgeQueueBuildFollowPrompt(payload: {
    promptContent?: string; promptFilePath?: string; planFilePath?: string; additionalContext?: string;
}): string {
    return loadNativeForgeQueue().forgeQueueBuildFollowPrompt(
        payload.promptContent, payload.promptFilePath, payload.planFilePath, payload.additionalContext,
    );
}

export function forgeQueueIsValidPauseHours(value: unknown): boolean {
    return typeof value === 'number' && loadNativeForgeQueue().forgeQueueIsValidPauseHours(value);
}

export function forgeQueueIsValidTaskDelay(value: unknown): boolean {
    return typeof value === 'number' && loadNativeForgeQueue().forgeQueueIsValidTaskDelay(value);
}

export function forgeQueueToProcessId(taskId: string): string {
    return loadNativeForgeQueue().forgeQueueToProcessId(taskId);
}

/** Throws when the `queue_` prefix is missing. */
export function forgeQueueToTaskId(processId: string): string {
    const id = loadNativeForgeQueue().forgeQueueToTaskId(processId);
    if (id === null || id === undefined) {
        throw new Error(`Expected process ID to start with "queue_", got "${processId}"`);
    }
    return id;
}

export function forgeQueueIsProcessId(id: string): boolean {
    return loadNativeForgeQueue().forgeQueueIsProcessId(id);
}

export function forgeQueueEnsureProcessId(id: string): string {
    return loadNativeForgeQueue().forgeQueueEnsureProcessId(id);
}
