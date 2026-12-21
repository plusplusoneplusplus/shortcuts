/**
 * The Codex service's turn bookkeeping and pure rules, decided natively
 * (`rust/core/src/codex/exec_turn.rs`, `service.rs`). coc-agent-sdk's Codex
 * service feeds each exec-style event of a turn in and runs the outputs that
 * come back, in order: reply text and its paragraph breaks, tool events and
 * `ToolCall` records, checklist snapshots, token usage, failures. It keeps
 * the stream, timers, the file-change diff enrichment (working tree reads),
 * the tool bridge and logging.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeCodexExecTurn = Bindings.NativeCodexExecTurn;
export type CodexExecOutput = Bindings.CodexExecOutput;

/** The slice of the addon this capability needs. */
export interface NativeCodexServiceAddon {
    NativeCodexExecTurn: typeof Bindings.NativeCodexExecTurn;
    codexNormalizeModel: typeof Bindings.codexNormalizeModel;
    codexCatalogModels: typeof Bindings.codexCatalogModels;
    codexRateLimitsQuota: typeof Bindings.codexRateLimitsQuota;
}

function isCodexServiceAddon(addon: unknown): addon is NativeCodexServiceAddon {
    const candidate = addon as Partial<NativeCodexServiceAddon> | null;
    return typeof candidate?.NativeCodexExecTurn === 'function'
        && typeof candidate.codexNormalizeModel === 'function'
        && typeof candidate.codexCatalogModels === 'function'
        && typeof candidate.codexRateLimitsQuota === 'function';
}

let cached: NativeCodexServiceAddon | undefined;

/** Required Codex service capability; a missing or stale addon is a hard error. */
export function loadNativeCodexService(): NativeCodexServiceAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCodexServiceAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Codex service capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A new turn; `contextWindow` is the model's known window (unset hides the meter). */
export function createCodexExecTurn(contextWindow?: number): NativeCodexExecTurn {
    return new (loadNativeCodexService().NativeCodexExecTurn)(contextWindow);
}

/** The model id to send Codex; `undefined` for Codex's own default. */
export function codexNormalizeModel(model: string | undefined): string | undefined {
    return loadNativeCodexService().codexNormalizeModel(model) ?? undefined;
}

/** `codex debug models` output as `IModelInfo` records. Throws on non-JSON output. */
export function codexCatalogModels(stdout: string): Array<Record<string, unknown>> {
    return JSON.parse(loadNativeCodexService().codexCatalogModels(stdout)) as Array<Record<string, unknown>>;
}

/** An `account/rateLimits/read` result as `{ quotaSnapshots }`. */
export function codexRateLimitsQuota(result: unknown): { quotaSnapshots: Record<string, Record<string, unknown>> } {
    return JSON.parse(loadNativeCodexService().codexRateLimitsQuota(JSON.stringify(result ?? null)));
}
