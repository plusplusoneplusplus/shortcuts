/**
 * Freehand's session journal, read natively (`rust/core/src/acp/freehand.rs`):
 * token usage summed from `model_call` records and its own compactions.
 * coc-agent-sdk's Freehand provider resolves the home folder and the model's
 * context window and maps the results onto CoC's usage and compaction events.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type FreehandJournalUsage = Bindings.FreehandJournalUsage;
export type FreehandJournalCompaction = Bindings.FreehandJournalCompaction;

/** The slice of the addon this capability needs. */
export interface NativeFreehandJournalAddon {
    freehandJournalPath: typeof Bindings.freehandJournalPath;
    freehandJournalSize: typeof Bindings.freehandJournalSize;
    parseFreehandJournalUsage: typeof Bindings.parseFreehandJournalUsage;
    parseFreehandJournalCompactions: typeof Bindings.parseFreehandJournalCompactions;
    readFreehandJournalUsage: typeof Bindings.readFreehandJournalUsage;
    readFreehandJournalCompactions: typeof Bindings.readFreehandJournalCompactions;
}

function isFreehandJournalAddon(addon: unknown): addon is NativeFreehandJournalAddon {
    const candidate = addon as Partial<NativeFreehandJournalAddon> | null;
    return typeof candidate?.freehandJournalPath === 'function'
        && typeof candidate.freehandJournalSize === 'function'
        && typeof candidate.parseFreehandJournalUsage === 'function'
        && typeof candidate.parseFreehandJournalCompactions === 'function'
        && typeof candidate.readFreehandJournalUsage === 'function'
        && typeof candidate.readFreehandJournalCompactions === 'function';
}

let cached: NativeFreehandJournalAddon | undefined;

/** Required Freehand journal capability; a missing or stale addon is a hard error. */
export function loadNativeFreehandJournal(): NativeFreehandJournalAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isFreehandJournalAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Freehand journal capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Usage in a journal slice; `undefined` without a model call. Optional fields are `undefined` when unset. */
export function parseFreehandJournalText(text: string, tokenLimit?: number): FreehandJournalUsage | undefined {
    const usage = loadNativeFreehandJournal().parseFreehandJournalUsage(text, tokenLimit);
    return usage ? withoutNulls(usage) : undefined;
}

/** Compactions in a journal slice. */
export function parseFreehandJournalCompactionText(text: string): FreehandJournalCompaction[] {
    return loadNativeFreehandJournal().parseFreehandJournalCompactions(text).map(withoutNulls);
}

/** One session's journal, read from the size it had when the turn started. */
export interface FreehandJournal {
    /** Usage appended since the start; `undefined` when nothing new or no model call. */
    usage(tokenLimit?: number): Promise<FreehandJournalUsage | undefined>;
    /** Compactions appended since the start. */
    compactions(): Promise<FreehandJournalCompaction[]>;
}

/** Opens `sessionId`'s journal under `home`; `undefined` for an id that cannot be a session folder. */
export async function openFreehandJournal(home: string, sessionId: string): Promise<FreehandJournal | undefined> {
    const native = loadNativeFreehandJournal();
    const journal = native.freehandJournalPath(home, sessionId);
    if (journal == null) return undefined;
    const start = await native.freehandJournalSize(journal);
    return {
        async usage(tokenLimit) {
            const usage = await native.readFreehandJournalUsage(journal, start, tokenLimit);
            return usage ? withoutNulls(usage) : undefined;
        },
        async compactions() {
            return (await native.readFreehandJournalCompactions(journal, start)).map(withoutNulls);
        },
    };
}

/** Optional fields napi returns as `null` become `undefined`. */
function withoutNulls<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, v ?? undefined])) as T;
}
