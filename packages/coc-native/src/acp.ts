/**
 * ACP (Agent Client Protocol v1) turns over the native addon: one cold turn
 * on a fresh agent process (`AcpTurn`) and the availability probe
 * (`probeAcpAgent`). Rust owns the process, the handshake, session load/new,
 * the prompt, update translation and permission answers; the caller owns
 * timers, tool bookkeeping and usage tracked outside ACP.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type AcpAgentLaunch = Bindings.AcpAgentLaunch;
export type AcpTurnOptions = Bindings.AcpTurnOptions;
export type AcpTurnOutput = Bindings.AcpTurnOutput;
export type AcpAttachment = Bindings.AcpAttachment;
export type AcpToolBridge = Bindings.AcpToolBridge;

export interface NativeAcpAddon {
    NativeAcpTurn: typeof Bindings.NativeAcpTurn;
    acpProbe: typeof Bindings.acpProbe;
}

function isAcpAddon(addon: unknown): addon is NativeAcpAddon {
    const candidate = addon as Partial<NativeAcpAddon> | null;
    return typeof candidate?.NativeAcpTurn === 'function' &&
        typeof candidate.NativeAcpTurn.prototype?.answer === 'function' &&
        typeof candidate.acpProbe === 'function';
}

export function loadNativeAcp(): NativeAcpAddon {
    const addon = loadNativeAddon();
    if (isAcpAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the ACP capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeAcpStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isAcpAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the ACP capability` };
}

/** Drop `undefined` values, as the agent's environment must be strings. */
export function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

/** The caller's verdict on a permission request; `undefined` cancels it. */
export interface AcpPermissionVerdict {
    approved: boolean;
    /** For the session or location, not just once. */
    lasting: boolean;
}

/** A running turn, in this process ({@link AcpTurn}) or in coc-server (`RemoteAcpTurn`). */
export interface AcpTurnHandle {
    /** Send the prompt, after the `opened` output. */
    prompt(text: string, attachments?: AcpAttachment[]): void;
    /** Answer the permission output `ask`. */
    answer(ask: number, verdict: AcpPermissionVerdict | undefined): void;
    /** `session/cancel`, then kill the agent 5 s later. */
    cancel(): void;
    /** Kill the agent now. */
    dispose(): void;
}

/**
 * One turn: the constructor starts the agent and opens the session; send the
 * prompt after the `opened` output. Outputs arrive in order; `ended` or
 * `error` comes last, once, and the agent is gone after it.
 */
export class AcpTurn implements AcpTurnHandle {
    private readonly native: Bindings.NativeAcpTurn;

    constructor(options: AcpTurnOptions, onOutput: (output: AcpTurnOutput) => void, addon: NativeAcpAddon = loadNativeAcp()) {
        this.native = new addon.NativeAcpTurn(options, batch => {
            for (const output of batch) onOutput(output);
        });
    }

    public prompt(text: string, attachments: AcpAttachment[] = []): void {
        this.native.prompt(text, attachments);
    }

    public answer(ask: number, verdict: AcpPermissionVerdict | undefined): void {
        this.native.answer(ask, verdict?.approved ?? false, verdict?.lasting ?? false, verdict === undefined);
    }

    public cancel(): void {
        this.native.cancel();
    }

    public dispose(): void {
        this.native.dispose();
    }
}

/** Start the agent, complete the handshake within `timeoutMs`, stop it. */
export function probeAcpAgent(agent: AcpAgentLaunch, timeoutMs: number, addon: NativeAcpAddon = loadNativeAcp()): Promise<void> {
    return addon.acpProbe(agent, timeoutMs);
}
