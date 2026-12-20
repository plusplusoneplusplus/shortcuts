import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeReviewStats', 'forgeReviewAssessment', 'forgeReviewExtractJson',
    'forgeReviewParseFindings', 'forgeReviewBuildPrompt',
] as const;

export type NativeForgeReviewAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeReviewAddon(addon: unknown): addon is NativeForgeReviewAddon {
    const candidate = addon as NativeForgeReviewAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeReview(): NativeForgeReviewAddon {
    const addon = loadNativeAddon();
    if (isForgeReviewAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge review capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeReviewStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeReviewAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge review capability' };
}

/** Counts by severity, category and rule, with first-seen key order. */
export function forgeReviewStats(comments: readonly Record<string, unknown>[]): {
    totalComments: number;
    bySeverity: Record<'error' | 'warning' | 'info' | 'suggestion', number>;
    byCategory: Record<string, number>;
    byRule: Record<string, number>;
} {
    return JSON.parse(loadNativeForgeReview().forgeReviewStats(comments as Record<string, unknown>[]));
}

export function forgeReviewAssessment(errors: number, warnings: number): 'pass' | 'needs-attention' | 'fail' {
    return loadNativeForgeReview().forgeReviewAssessment(errors, warnings) as 'pass' | 'needs-attention' | 'fail';
}

/** Parsed JSON from a reply with fences or prose; undefined when nothing parses. */
export function forgeReviewExtractJson(text: string): unknown | undefined {
    const json = loadNativeForgeReview().forgeReviewExtractJson(text);
    return json == null ? undefined : JSON.parse(json);
}

/** Comment fields for each usable finding in an AI reply; throws where odd value types make the parser fail. */
export function forgeReviewParseFindings(response: string): Record<string, unknown>[] {
    return JSON.parse(loadNativeForgeReview().forgeReviewParseFindings(response));
}

export function forgeReviewBuildPrompt(source: object, filePaths: readonly string[] = []): string {
    return loadNativeForgeReview().forgeReviewBuildPrompt(source as Record<string, unknown>, [...filePaths]);
}
