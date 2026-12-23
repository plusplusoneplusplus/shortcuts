/**
 * The Codex service's turn bookkeeping and pure rules, decided natively
 * (`rust/core/src/codex/exec_turn.rs`, `service.rs`). coc's agent Codex
 * service feeds each exec-style event of a turn in and runs the outputs that
 * come back, in order: reply text and its paragraph breaks, tool events and
 * `ToolCall` records, checklist snapshots, token usage, failures. It keeps
 * the stream, timers, the tool bridge and logging.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeCodexExecTurn = Bindings.NativeCodexExecTurn;
export type NativeCodexFileDiffs = Bindings.NativeCodexFileDiffs;
export type CodexExecOutput = Bindings.CodexExecOutput;
export type CodexThreadPlan = Bindings.CodexThreadPlan;
export type CodexTurnInput = Bindings.CodexTurnInput;

/** The slice of the addon this capability needs. */
export interface NativeCodexServiceAddon {
    NativeCodexExecTurn: typeof Bindings.NativeCodexExecTurn;
    NativeCodexFileDiffs: typeof Bindings.NativeCodexFileDiffs;
    codexTextOnlyConfig: typeof Bindings.codexTextOnlyConfig;
    codexNormalizeModel: typeof Bindings.codexNormalizeModel;
    codexCatalogModels: typeof Bindings.codexCatalogModels;
    codexRateLimitsQuota: typeof Bindings.codexRateLimitsQuota;
    codexPlanThread: typeof Bindings.codexPlanThread;
    codexTurnInput: typeof Bindings.codexTurnInput;
}

function isCodexServiceAddon(addon: unknown): addon is NativeCodexServiceAddon {
    const candidate = addon as Partial<NativeCodexServiceAddon> | null;
    return typeof candidate?.NativeCodexExecTurn === 'function'
        && typeof candidate.NativeCodexFileDiffs === 'function'
        && typeof candidate.codexTextOnlyConfig === 'function'
        && typeof candidate.codexNormalizeModel === 'function'
        && typeof candidate.codexCatalogModels === 'function'
        && typeof candidate.codexRateLimitsQuota === 'function'
        && typeof candidate.codexPlanThread === 'function'
        && typeof candidate.codexTurnInput === 'function';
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

/** The turn options a Codex thread's settings come from. */
export interface CodexThreadInput {
    model?: string;
    reasoningEffort?: string;
    workingDirectory?: string;
    skillDirectories?: string[];
    additionalDirectories?: string[];
    /** Defaults to `os.homedir()`. */
    homeDir?: string;
    /** Defaults to `process.platform`. */
    platform?: string;
}

/**
 * A Codex thread's settings: the model to send (none for Codex's default),
 * the working directory, the extra folders (skill folders, the real folders
 * behind their symlinked skills, the caller's, then `~/.coc`), the effort,
 * and the fixed `never` approvals with a full-access sandbox. Optional
 * fields are `undefined` when unset.
 */
export function planCodexThread(input: CodexThreadInput): CodexThreadPlan {
    const plan = loadNativeCodexService().codexPlanThread({
        ...input,
        homeDir: input.homeDir ?? os.homedir(),
        platform: input.platform ?? process.platform,
    });
    return {
        model: plan.model ?? undefined,
        workingDirectory: plan.workingDirectory ?? undefined,
        additionalDirectories: plan.additionalDirectories,
        modelReasoningEffort: plan.modelReasoningEffort ?? undefined,
        approvalPolicy: plan.approvalPolicy,
        sandboxMode: plan.sandboxMode,
    };
}

/** A turn's text (system message in front of the prompt) and the attached images Codex can read. */
export function codexTurnInput(prompt: string, systemMessage: string | undefined, filePaths: string[]): CodexTurnInput {
    return loadNativeCodexService().codexTurnInput(prompt, systemMessage, filePaths);
}

/**
 * Thread config of a text-only request: no tools, instructions or MCP servers
 * beyond the prompt. The servers in `config.toml` under `env.CODEX_HOME`
 * (default `~/.codex`) are turned off by name.
 */
export async function codexTextOnlyConfig(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    return JSON.parse(await loadNativeCodexService().codexTextOnlyConfig(env.CODEX_HOME || path.join(os.homedir(), '.codex')));
}

/**
 * Unified diffs for the files one turn changes in the repository around
 * `workingDirectory` (`rust/core/src/codex/file_diffs.rs`). `start` before
 * the turn, then `diff` per reported change; `null` when there is none.
 */
export function createCodexFileDiffs(workingDirectory?: string): NativeCodexFileDiffs {
    return new (loadNativeCodexService().NativeCodexFileDiffs)(workingDirectory);
}
