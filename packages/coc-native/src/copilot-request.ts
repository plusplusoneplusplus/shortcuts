/**
 * Copilot request decisions, run natively (`rust/core/src/copilot/request.rs`).
 * coc-agent-sdk's `RequestRunner` drives them.
 *
 * Rust decides how a session is set up (model after create, streaming,
 * instruction directories, allowed paths, the read-only sandbox, plugin
 * isolation, whether MCP config is read), whether MCP servers are sent,
 * disabled or left out, who answers a permission request, which MCP servers
 * get an OAuth probe, when a turn streams, when a missing default model moves
 * the turn to Auto, and how an empty reply ends; it also resolves the extra
 * roots against the working directory and maps the CLI's quota and
 * compaction numbers. The caller talks to the SDK and keeps the clock.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type CopilotRequestFacts = Bindings.CopilotRequestFacts;
export type CopilotSessionPlan = Bindings.CopilotSessionPlan;
export type CopilotSandboxPolicy = Bindings.CopilotSandboxPolicy;
export type CopilotMcpServerFacts = Bindings.CopilotMcpServerFacts;
export type NativeCopilotModelFallback = Bindings.NativeCopilotModelFallback;

/** The slice of the addon this capability needs. */
export interface NativeCopilotRequestAddon {
    copilotPlanSession: typeof Bindings.copilotPlanSession;
    copilotMcpServersChoice: typeof Bindings.copilotMcpServersChoice;
    copilotUsesStreaming: typeof Bindings.copilotUsesStreaming;
    copilotPermissionRoute: typeof Bindings.copilotPermissionRoute;
    copilotOauthProbeServers: typeof Bindings.copilotOauthProbeServers;
    isCopilotModelUnavailableError: typeof Bindings.isCopilotModelUnavailableError;
    copilotAnswerOutcome: typeof Bindings.copilotAnswerOutcome;
    NativeCopilotModelFallback: typeof Bindings.NativeCopilotModelFallback;
    copilotNormalizeAccountQuota: typeof Bindings.copilotNormalizeAccountQuota;
    copilotCompactContextUsage: typeof Bindings.copilotCompactContextUsage;
}

function isCopilotRequestAddon(addon: unknown): addon is NativeCopilotRequestAddon {
    const candidate = addon as Partial<NativeCopilotRequestAddon> | null;
    return typeof candidate?.copilotPlanSession === 'function'
        && typeof candidate.copilotMcpServersChoice === 'function'
        && typeof candidate.copilotUsesStreaming === 'function'
        && typeof candidate.copilotPermissionRoute === 'function'
        && typeof candidate.copilotOauthProbeServers === 'function'
        && typeof candidate.isCopilotModelUnavailableError === 'function'
        && typeof candidate.copilotAnswerOutcome === 'function'
        && typeof candidate.NativeCopilotModelFallback === 'function'
        && typeof candidate.copilotNormalizeAccountQuota === 'function'
        && typeof candidate.copilotCompactContextUsage === 'function';
}

let cached: NativeCopilotRequestAddon | undefined;

/** Required Copilot request capability; a missing or stale addon is a hard error. */
export function loadNativeCopilotRequest(): NativeCopilotRequestAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCopilotRequestAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Copilot request capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** New per-runner memory of default models the account lost. */
export function createCopilotModelFallback(): NativeCopilotModelFallback {
    return new (loadNativeCopilotRequest().NativeCopilotModelFallback)();
}

/** The CLI quota (`remainingPercentage` 0-100) with 0-1 fractions; `NaN` reads as `null`. */
export function normalizeCopilotAccountQuota<T>(raw: T): T {
    return JSON.parse(loadNativeCopilotRequest().copilotNormalizeAccountQuota(JSON.stringify(raw ?? null))) as T;
}

/** A compaction reply's `contextWindow` as CoC's context fields; `undefined` without usable numbers. */
export function copilotCompactContextUsage(contextWindow: unknown): Record<string, number> | undefined {
    const json = contextWindow === undefined ? undefined : JSON.stringify(contextWindow);
    const usage = loadNativeCopilotRequest().copilotCompactContextUsage(json);
    return usage == null ? undefined : JSON.parse(usage) as Record<string, number>;
}
