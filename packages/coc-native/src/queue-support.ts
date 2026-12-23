/**
 * Queue task helpers, in Rust (`rust/core/src/queue_support/`): the
 * implement-plan PR-submit prompt, its `PR_SUBMIT_RESULT` parser and plan
 * reference (was coc's `server/queue/implement-plan-pr-submit.ts`), the
 * resolved-prompt view of a queued task (was `queue-ops`' `resolveTaskPrompt`)
 * and `ImageBlobStore.loadImages` (was `server/queue/image-blob-store.ts`).
 *
 * `JSON.parse` of a result block stays here, so V8 words a malformed block
 * and reads its numbers exactly as before. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/queue_support/golden.json`, recorded
 * from the pre-port TypeScript.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this module requires. */
export interface NativeQueueSupportAddon {
    queueBuildImplementPlanPrSubmitPrompt: typeof Bindings.queueBuildImplementPlanPrSubmitPrompt;
    queueExtractImplementPlanPrSubmitResult: typeof Bindings.queueExtractImplementPlanPrSubmitResult;
    queueValidateImplementPlanPrSubmitResult: typeof Bindings.queueValidateImplementPlanPrSubmitResult;
    queueImplementPlanReference: typeof Bindings.queueImplementPlanReference;
    queueResolveTaskPrompt: typeof Bindings.queueResolveTaskPrompt;
    queueLoadImageBlobs: typeof Bindings.queueLoadImageBlobs;
}

const EXPORTS = [
    'queueBuildImplementPlanPrSubmitPrompt', 'queueExtractImplementPlanPrSubmitResult',
    'queueValidateImplementPlanPrSubmitResult', 'queueImplementPlanReference',
    'queueResolveTaskPrompt', 'queueLoadImageBlobs',
] as const;

let cached: NativeQueueSupportAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeQueueSupport(): NativeQueueSupportAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        cached = addon as unknown as NativeQueueSupportAddon;
        return cached;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the queue support capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export interface BuildImplementPlanPrSubmitPromptInput {
    baselineSha: string;
    endSha: string;
    commitShas: string[];
    planReference: string;
}

export interface ImplementPlanPrSubmitResult {
    status: 'submitted' | 'failed';
    prUrl?: string;
    prNumber?: number;
    commitShas?: string[];
    error?: string;
}

/** The task fields the plan reference and the resolved prompt read. */
export interface QueueSupportTask {
    type?: string;
    payload?: object;
}

/** A value as JSON shows it (`undefined` as null), so it crosses napi as plain data. */
function plain(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value ?? null) ?? 'null');
}

/** Drop the absent keys napi reports as `undefined`/`null`, keeping the key order. */
function compact(entry: Bindings.ImplementPlanPrSubmitResultEntry): ImplementPlanPrSubmitResult {
    return {
        status: entry.status as ImplementPlanPrSubmitResult['status'],
        ...(entry.prUrl != null ? { prUrl: entry.prUrl } : {}),
        ...(entry.prNumber != null ? { prNumber: entry.prNumber } : {}),
        ...(entry.commitShas != null ? { commitShas: entry.commitShas } : {}),
        ...(entry.error != null ? { error: entry.error } : {}),
    };
}

/** The prompt for the turn that submits an implement-plan run's exact commits as a PR. */
export function buildImplementPlanPrSubmitPrompt(input: BuildImplementPlanPrSubmitPromptInput): string {
    return loadNativeQueueSupport().queueBuildImplementPlanPrSubmitPrompt({
        baselineSha: input.baselineSha,
        endSha: input.endSha,
        commitShas: input.commitShas,
        planReference: input.planReference,
    });
}

/** Read the `PR_SUBMIT_RESULT` JSON block a PR-submit turn ended with. */
export function parseImplementPlanPrSubmitResult(response: string): ImplementPlanPrSubmitResult {
    const native = loadNativeQueueSupport();
    const extracted = native.queueExtractImplementPlanPrSubmitResult(response);
    if (extracted.failure) return compact(extracted.failure);
    let parsed: unknown;
    try {
        parsed = JSON.parse(extracted.raw!);
    } catch (error) {
        return { status: 'failed', error: `Malformed JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    // Re-serialize so numbers `JSON.parse` read cross the way JSON shows them (Infinity as null).
    return compact(native.queueValidateImplementPlanPrSubmitResult(plain(parsed)));
}

/** How the PR-submit prompt points at the plan: its file, its instruction, or the commits. */
export function getImplementPlanReference(task: QueueSupportTask): string {
    const payload = (task.payload ?? {}) as Record<string, unknown>;
    return loadNativeQueueSupport().queueImplementPlanReference(plain(payload.context), plain(payload.prompt));
}

const PROMPT_FIELDS = ['planFilePath', 'context', 'promptFilePath', 'additionalContext', 'promptContent', 'prompt', 'promptTemplate'] as const;

/** The resolved-prompt view of a task: plan and prompt files read, then the parts joined. */
export function resolveTaskPrompt(taskId: string, task: QueueSupportTask): Record<string, unknown> {
    const payload = (task.payload ?? {}) as Record<string, unknown>;
    const fields = Object.fromEntries(PROMPT_FIELDS.flatMap(key => payload[key] === undefined ? [] : [[key, payload[key]]]));
    return JSON.parse(loadNativeQueueSupport().queueResolveTaskPrompt(
        taskId,
        task.type,
        plain(fields),
    )) as Record<string, unknown>;
}

/** Images a legacy queue payload externalized into `<dataDir>/blobs/<taskId>.images.json`. */
export class ImageBlobStore {
    /**
     * Read a previously saved images file.
     * Returns the array, or [] on any error (missing file, corrupt JSON, wrong shape).
     */
    static async loadImages(filePath: string): Promise<string[]> {
        return JSON.parse(await loadNativeQueueSupport().queueLoadImageBlobs(filePath)) as string[];
    }
}
