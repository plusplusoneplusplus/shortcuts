/**
 * Codex rollout reader, run natively (`rust/core/src/codex/rollout.rs`).
 * coc's agent Codex service reads a thread's context meter, the model
 * codex ran with and its auto-compactions through it.
 *
 * Every function resolves (`undefined` or an empty scan) for a missing or
 * unreadable rollout; none rejects.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeCodexCompactionWatch = Bindings.NativeCodexCompactionWatch;

/** The slice of the addon this capability needs. */
export interface NativeCodexRolloutAddon {
    locateCodexRollout: typeof Bindings.locateCodexRollout;
    readCodexRolloutContextUsage: typeof Bindings.readCodexRolloutContextUsage;
    readCodexRolloutTailTokens: typeof Bindings.readCodexRolloutTailTokens;
    readCodexRolloutModel: typeof Bindings.readCodexRolloutModel;
    scanCodexRolloutCompactions: typeof Bindings.scanCodexRolloutCompactions;
    codexRolloutSize: typeof Bindings.codexRolloutSize;
    NativeCodexCompactionWatch: typeof Bindings.NativeCodexCompactionWatch;
}

function isCodexRolloutAddon(addon: unknown): addon is NativeCodexRolloutAddon {
    const candidate = addon as Partial<NativeCodexRolloutAddon> | null;
    return typeof candidate?.locateCodexRollout === 'function'
        && typeof candidate.readCodexRolloutContextUsage === 'function'
        && typeof candidate.readCodexRolloutTailTokens === 'function'
        && typeof candidate.readCodexRolloutModel === 'function'
        && typeof candidate.scanCodexRolloutCompactions === 'function'
        && typeof candidate.codexRolloutSize === 'function'
        && typeof candidate.NativeCodexCompactionWatch === 'function';
}

let cached: NativeCodexRolloutAddon | undefined;

/** Required Codex rollout capability; a missing or stale addon is a hard error. */
export function loadNativeCodexRollout(): NativeCodexRolloutAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCodexRolloutAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Codex rollout capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Context-window fields from a thread's newest rollout `token_count`. */
export interface CodexRolloutContextUsage {
    /** `last_token_usage.total_tokens`: codex's canonical occupancy. */
    currentTokens: number;
    /** `model_context_window`; omitted when upstream reports null. */
    tokenLimit?: number;
    /** The rollout file the usage was read from (for caching). */
    rolloutPath: string;
}

export interface CodexRolloutCompaction {
    /** Byte offset of the `compacted` line: stable, so it doubles as an id. */
    offset: number;
    tokensBefore?: number;
    tokensAfter?: number;
}

export interface CodexRolloutCompactionScan {
    compactions: CodexRolloutCompaction[];
    /** Byte offset just past the last whole line read. */
    endOffset: number;
    /** Occupancy of the first `token_count` in the scanned range. */
    firstTokens?: number;
    /** Occupancy of the last `token_count` in the scanned range. */
    lastTokens?: number;
}

const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

function withDefined<T extends object>(record: T): T {
    for (const key of Object.keys(record) as Array<keyof T>) {
        if (record[key] === undefined || record[key] === null) delete record[key];
    }
    return record;
}

/** Find `rollout-*-<threadId>.jsonl` under `sessionsRoot`; `cachedPath` wins while it exists. */
export async function locateCodexRollout(threadId: string, sessionsRoot: string, cachedPath?: string): Promise<string | undefined> {
    if (!threadId || !sessionsRoot) return undefined;
    return orUndefined(await loadNativeCodexRollout().locateCodexRollout(threadId, sessionsRoot, cachedPath));
}

/** The latest `token_count` context usage of `threadId`. */
export async function readCodexRolloutContextUsage(
    threadId: string,
    sessionsRoot: string,
    cachedPath?: string,
): Promise<CodexRolloutContextUsage | undefined> {
    if (!threadId || !sessionsRoot) return undefined;
    const usage = await loadNativeCodexRollout().readCodexRolloutContextUsage(threadId, sessionsRoot, cachedPath);
    return usage ? withDefined({ currentTokens: usage.currentTokens, tokenLimit: orUndefined(usage.tokenLimit), rolloutPath: usage.rolloutPath }) : undefined;
}

/** The newest `token_count` occupancy within the last 64 KB of a rollout. */
export async function readCodexRolloutTailTokens(rolloutPath: string): Promise<number | undefined> {
    return orUndefined(await loadNativeCodexRollout().readCodexRolloutTailTokens(rolloutPath));
}

/** The model of the rollout's newest `turn_context` record. */
export async function readCodexRolloutModel(rolloutPath: string): Promise<string | undefined> {
    return orUndefined(await loadNativeCodexRollout().readCodexRolloutModel(rolloutPath));
}

/** `compacted` records in whole lines from `fromOffset` on. */
export async function scanCodexRolloutCompactions(rolloutPath: string, fromOffset: number): Promise<CodexRolloutCompactionScan> {
    const scan = await loadNativeCodexRollout().scanCodexRolloutCompactions(rolloutPath, fromOffset);
    return withDefined({
        compactions: scan.compactions.map(compaction => withDefined({
            offset: compaction.offset,
            tokensBefore: orUndefined(compaction.tokensBefore),
            tokensAfter: orUndefined(compaction.tokensAfter),
        })),
        endOffset: scan.endOffset,
        firstTokens: orUndefined(scan.firstTokens),
        lastTokens: orUndefined(scan.lastTokens),
    });
}

/** A file's size in bytes, or `undefined` when it cannot be read. */
export async function codexRolloutSize(rolloutPath: string): Promise<number | undefined> {
    return orUndefined(await loadNativeCodexRollout().codexRolloutSize(rolloutPath));
}

/** Follows one turn's auto-compactions (`rust/core/src/codex/compaction_watch.rs`). Calls must not overlap. */
export function createNativeCodexCompactionWatch(): NativeCodexCompactionWatch {
    return new (loadNativeCodexRollout().NativeCodexCompactionWatch)();
}
