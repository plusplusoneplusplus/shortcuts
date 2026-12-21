/**
 * Codex rollout context usage, model and auto-compactions.
 *
 * The Codex SDK's `turn.completed.usage` carries only per-turn token counts.
 * Codex core also persists a `token_count` record after every model request
 * (occupancy plus the real context window) and a `compacted` record whenever
 * it replaces the history, to the session rollout JSONL under
 * `~/.codex/sessions/YYYY/MM/DD/`. coc-native reads those files
 * (`rust/core/src/codex/rollout.rs`); this module keeps the option shapes the
 * Codex service uses and the per-turn compaction watcher. Display metadata
 * only: every failure is `undefined` or an empty scan, never a throw.
 */

import {
    codexRolloutSize,
    locateCodexRollout as nativeLocateCodexRollout,
    readCodexRolloutContextUsage as nativeReadCodexRolloutContextUsage,
    readCodexRolloutTailTokens,
    scanCodexRolloutCompactions,
    type CodexRolloutContextUsage,
} from '@plusplusoneplusplus/coc-native';
import type { ProviderCompactionEvent } from './types';

export { codexRolloutSize, readCodexRolloutModel, scanCodexRolloutCompactions } from '@plusplusoneplusplus/coc-native';
export type { CodexRolloutCompaction, CodexRolloutCompactionScan, CodexRolloutContextUsage } from '@plusplusoneplusplus/coc-native';

export interface ReadCodexRolloutOptions {
    /** `~/.codex/sessions` root to search. */
    sessionsRoot: string;
    /**
     * Previously resolved rollout path for this thread. When it still exists the
     * directory walk is skipped; when it is gone the walk runs again.
     */
    cachedPath?: string;
}

/**
 * Read the latest `token_count` context usage for `threadId` from its rollout
 * file. `undefined` when the root or file is missing, no `token_count` sits in
 * the last 64 KB, or the values are malformed. Never throws.
 */
export async function readCodexRolloutContextUsage(
    threadId: string,
    opts: ReadCodexRolloutOptions,
): Promise<CodexRolloutContextUsage | undefined> {
    return nativeReadCodexRolloutContextUsage(threadId, opts.sessionsRoot, opts.cachedPath);
}

/** Resolve a thread's rollout file, as {@link readCodexRolloutContextUsage} does. */
export function locateCodexRollout(threadId: string, opts: ReadCodexRolloutOptions): Promise<string | undefined> {
    return nativeLocateCodexRollout(threadId, opts.sessionsRoot, opts.cachedPath);
}

export interface CodexCompactionWatcher {
    /** Note where the rollout ends before the turn starts. */
    begin(resumed: boolean): Promise<void>;
    /** Report compactions written since the last scan. Scans never overlap. */
    scan(): Promise<void>;
}

/**
 * Reports one turn's codex auto-compactions through `onCompaction`, from the
 * rollout lines written after {@link CodexCompactionWatcher.begin}. A new
 * thread's rollout only appears during the turn, so it is read from the start;
 * a resumed thread whose rollout cannot be found up front is not watched, so
 * older compactions are never reported as new.
 */
export function createCodexCompactionWatcher(options: {
    locate: () => Promise<string | undefined>;
    emit?: (event: ProviderCompactionEvent) => void;
}): CodexCompactionWatcher {
    const { locate, emit } = options;
    let rolloutPath: string | undefined;
    let offset: number | undefined;
    let disabled = !emit;
    let lastTokens: number | undefined;
    let awaitingAfter: ProviderCompactionEvent | undefined;
    let chain: Promise<void> = Promise.resolve();

    const send = (event: ProviderCompactionEvent): void => {
        try {
            emit?.(event);
        } catch {
            // Observational only.
        }
    };

    const runScan = async (): Promise<void> => {
        if (disabled) return;
        if (!rolloutPath) {
            rolloutPath = await locate();
            if (!rolloutPath) return;
            offset ??= 0;
        }
        const result = await scanCodexRolloutCompactions(rolloutPath, offset ?? 0);
        offset = result.endOffset;
        if (awaitingAfter && result.firstTokens !== undefined) {
            send({ ...awaitingAfter, tokensAfter: result.firstTokens });
            awaitingAfter = undefined;
        }
        for (const compaction of result.compactions) {
            const event: ProviderCompactionEvent = {
                id: `codex-compaction-${compaction.offset}`,
                phase: 'completed',
                trigger: 'threshold',
                execution: 'blocking',
            };
            const before = compaction.tokensBefore ?? lastTokens;
            if (before !== undefined) event.tokensBefore = before;
            if (compaction.tokensAfter !== undefined) event.tokensAfter = compaction.tokensAfter;
            send(event);
            awaitingAfter = compaction.tokensAfter === undefined ? event : undefined;
        }
        if (result.lastTokens !== undefined) lastTokens = result.lastTokens;
    };

    return {
        async begin(resumed) {
            if (disabled) return;
            rolloutPath = await locate().catch(() => undefined);
            if (rolloutPath) {
                offset = await codexRolloutSize(rolloutPath);
                if (offset === undefined) disabled = true;
                // Occupancy before the turn, for a compaction early in it.
                else lastTokens = await readCodexRolloutTailTokens(rolloutPath);
            } else if (resumed) {
                disabled = true;
            }
        },
        scan() {
            chain = chain.then(runScan).catch(() => undefined);
            return chain;
        },
    };
}
