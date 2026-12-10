/**
 * The native agent CLI transcript capability: read-only reconstruction of
 * GitHub Copilot `events.jsonl` logs and Claude Code / Codex JSONL stores.
 *
 * Every read, parse and walk resolves on a libuv worker, so a large transcript
 * never blocks the event loop. Conversations cross the boundary as JSON text
 * (tool arguments are arbitrary JSON) and are parsed here once. There is no
 * JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/transcripts.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** List metadata for one transcript file that carries a usable session. */
export type NativeTranscriptMetadata = Bindings.TranscriptMetadataEntry;

/** Cache counters, for tests and diagnostics. */
export type NativeTranscriptStoreStats = Bindings.TranscriptStoreStats;

/** Which CLI store a {@link NativeTranscriptStore} reads. */
export type NativeTranscriptFormat = 'claude' | 'codex';

/** The exact addon slice the transcript capability requires. */
export interface NativeTranscriptsAddon {
    TranscriptStore: typeof Bindings.TranscriptStore;
    readCopilotSessionState: typeof Bindings.readCopilotSessionState;
}

function isTranscriptsAddon(addon: unknown): addon is NativeTranscriptsAddon {
    const candidate = addon as NativeTranscriptsAddon | null;
    return (
        typeof candidate?.readCopilotSessionState === 'function' &&
        typeof candidate.TranscriptStore === 'function' &&
        typeof candidate.TranscriptStore.prototype.list === 'function' &&
        typeof candidate.TranscriptStore.prototype.readConversation === 'function' &&
        typeof candidate.TranscriptStore.prototype.snippets === 'function' &&
        typeof candidate.TranscriptStore.prototype.stats === 'function'
    );
}

/**
 * Load the transcript capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeTranscripts(): NativeTranscriptsAddon {
    const addon = loadNativeAddon();
    if (isTranscriptsAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the transcript capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * A read-only Claude Code or Codex transcript store with a stat-keyed
 * metadata cache (files are re-parsed only when their mtime or size changes).
 * The native store is created on first use and throws
 * {@link NativeAddonLoadError} then if the capability is missing.
 *
 * `TConversation` is the caller's turn type; the native side produces
 * `ReconstructedConversationTurn` JSON.
 */
export class NativeTranscriptStore<TConversation = unknown> {
    private store: Bindings.TranscriptStore | undefined;

    /** The addon loads on first use, so constructing a store never touches it. */
    constructor(private readonly options: { format: NativeTranscriptFormat; capacity?: number }) {}

    private get native(): Bindings.TranscriptStore {
        this.store ??= new (loadNativeTranscripts().TranscriptStore)(this.options);
        return this.store;
    }

    /** Metadata for every usable `.jsonl` transcript under `roots`, in walk order. */
    list(roots: string[], options: { fileNamePrefix?: string } = {}): Promise<NativeTranscriptMetadata[]> {
        return this.native.list({ roots, fileNamePrefix: options.fileNamePrefix });
    }

    /** The full conversation, `null` when it has no usable turns. Rejects when unreadable. */
    async readConversation(filePath: string): Promise<TConversation[] | null> {
        return JSON.parse(await this.native.readConversation(filePath)) as TConversation[] | null;
    }

    /** Per file, the snippet around the first case-insensitive match of `query`, or `null`. */
    snippets(filePaths: string[], query: string): Promise<Array<string | null>> {
        return this.native.snippets(filePaths, query);
    }

    stats(): NativeTranscriptStoreStats {
        return this.native.stats();
    }
}

/**
 * Reconstruct a GitHub Copilot CLI session from
 * `<sessionStateDir>/<sessionId>/events.jsonl`. Resolves `null` for an unsafe
 * id, a missing or unreadable log, or a log without usable turns.
 */
export async function readCopilotSessionState<TConversation = unknown>(
    sessionStateDir: string,
    sessionId: string,
): Promise<TConversation[] | null> {
    const json = await loadNativeTranscripts().readCopilotSessionState(sessionStateDir, sessionId);
    return json === null ? null : (JSON.parse(json) as TConversation[] | null);
}
