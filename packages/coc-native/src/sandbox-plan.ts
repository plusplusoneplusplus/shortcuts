import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = ['sandboxPlanRequest', 'sandboxParseRequestId', 'sandboxBaseRefCandidates', 'sandboxSameRepoUrl'] as const;

export type NativeSandboxPlanAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type SandboxPlannedRepo = Bindings.NativeSandboxPlannedRepo;
export type SandboxPlanResult =
    | { ok: true; repos: SandboxPlannedRepo[]; available: SandboxPlannedRepo[] }
    | { ok: false; error: string };
export type SandboxRequestIdResult = { ok: true; value?: string } | { ok: false; error: string };

function isSandboxPlanAddon(addon: unknown): addon is NativeSandboxPlanAddon {
    const candidate = addon as NativeSandboxPlanAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

function loadNativeSandboxPlan(): NativeSandboxPlanAddon {
    const addon = loadNativeAddon();
    if (isSandboxPlanAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox plan capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Validates a create request's `repos` and `available` lists; `error` is the 400 message. */
export function sandboxPlanRequest(repos: unknown, available: unknown): SandboxPlanResult {
    const result = loadNativeSandboxPlan().sandboxPlanRequest(repos, available);
    if (result.ok) return { ok: true, repos: result.repos, available: result.available };
    if (typeof result.error === 'string') return { ok: false, error: result.error };
    throw new Error('Invalid result from native sandbox planner');
}

export function sandboxParseRequestId(value: unknown): SandboxRequestIdResult {
    const result = loadNativeSandboxPlan().sandboxParseRequestId(value);
    if (result.ok) return result.value === undefined || result.value === null ? { ok: true } : { ok: true, value: result.value };
    if (typeof result.error === 'string') return { ok: false, error: result.error };
    throw new Error('Invalid result from native request id parser');
}

/** Refs to try, in order, for a checkout's base commit. */
export function sandboxBaseRefCandidates(baseRef: string | undefined, head: string | undefined): string[] {
    return loadNativeSandboxPlan().sandboxBaseRefCandidates(baseRef, head);
}

/** Whether two repo URLs name the same repository. */
export function sandboxSameRepoUrl(a: string, b: string): boolean {
    return loadNativeSandboxPlan().sandboxSameRepoUrl(a, b);
}
