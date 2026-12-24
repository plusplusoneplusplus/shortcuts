import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeCompareVersions', 'forgeMessagePreview', 'forgeReplyPreview',
    'forgeFinalReplyText', 'forgeLatestNoteText', 'forgePasteThreshold', 'forgeRewriteLargePrompt',
    'forgeRemovePasteFile', 'forgeCleanupStalePasteFiles',
] as const;

export type NativeForgeUtilsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeUtilsAddon(addon: unknown): addon is NativeForgeUtilsAddon {
    const candidate = addon as NativeForgeUtilsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeUtils(): NativeForgeUtilsAddon {
    const addon = loadNativeAddon();
    if (isForgeUtilsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge utils capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeUtilsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeUtilsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge utils capability' };
}

/** -1, 0 or 1; undefined when either side is not a `major[.minor[.patch]]` version. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
    if (typeof a !== 'string' || typeof b !== 'string') return undefined;
    return (loadNativeForgeUtils().forgeCompareVersions(a, b) ?? undefined) as -1 | 0 | 1 | undefined;
}

/** A one-line, markdown-stripped preview, or undefined when nothing visible is left. */
export function computeMessagePreview(content: string | undefined | null, maxLength: number = 120, attachmentContext?: string): string | undefined {
    return loadNativeForgeUtils().forgeMessagePreview(content, maxLength, attachmentContext) ?? undefined;
}

export function computeReplyPreview(content: string | undefined | null): string | undefined {
    return loadNativeForgeUtils().forgeReplyPreview(content) ?? undefined;
}

type TurnRecord = Record<string, unknown>;

/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call, or its successful task_complete summary; '' when its last response has
 * none (still streaming, interrupted, or it ended on a tool). Undefined when
 * `turns` holds no response to the latest request. A message steered into a
 * running response does not start a new request.
 */
export function finalReplyText(turns: readonly object[]): string | undefined {
    return loadNativeForgeUtils().forgeFinalReplyText(turns as TurnRecord[]) ?? undefined;
}

/**
 * What a running chat last said: the newest finished note of its latest
 * response, else the previous request's final answer (or newest note); ''
 * when there is none.
 */
export function latestNoteText(turns: readonly object[]): string {
    return loadNativeForgeUtils().forgeLatestNoteText(turns as TurnRecord[]);
}

/** Minimum prompt length (UTF-16 units) before its pasted part moves to a file. */
export function pasteThreshold(): number {
    return loadNativeForgeUtils().forgePasteThreshold();
}

/**
 * A prompt over {@link pasteThreshold}: its pasted part (after a short leading
 * question, else all of it) is saved under `<dataDir>/repos/<workspaceId>/paste-context/`
 * and the prompt rewritten to reference that file. `cleanup` deletes the file
 * (best effort). Undefined when the prompt is small enough.
 */
export async function rewriteLargePrompt(
    prompt: string,
    dataDir: string,
    workspaceId: string,
): Promise<{ rewrittenPrompt: string; filePath: string; cleanup: () => void } | undefined> {
    const native = loadNativeForgeUtils();
    const rewritten = await native.forgeRewriteLargePrompt(prompt, dataDir, workspaceId);
    if (!rewritten) return undefined;
    const { rewrittenPrompt, filePath } = rewritten;
    return { rewrittenPrompt, filePath, cleanup: () => native.forgeRemovePasteFile(filePath) };
}

/**
 * Delete files older than `maxAgeMs` (default 1 hour) from every
 * workspace's paste-context directory; run once at server start. Resolves to how many went.
 */
export function cleanupAllStalePasteFiles(dataDir: string, maxAgeMs?: number): Promise<number> {
    return loadNativeForgeUtils().forgeCleanupStalePasteFiles(dataDir, maxAgeMs);
}
