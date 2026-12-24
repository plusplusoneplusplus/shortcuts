/**
 * The dictation AI pass's prompt and edit checks, run natively
 * (`rust/core/src/voice/dictation_ai.rs`). coc's `dictation-ai-fixes.ts` asks
 * the model in between; everything else about voice runs in coc-server.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export interface DictationEdit {
    find: string;
    replace: string;
}

const FUNCTIONS = ['buildDictationFixPrompt', 'parseDictationEdits', 'applyDictationEdits'] as const;

/** The slice of the addon this capability needs. */
export type NativeVoiceAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isVoiceAddon(addon: unknown): addon is NativeVoiceAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

let cached: NativeVoiceAddon | undefined;

/** Required voice capability; a missing or stale addon is a hard error. */
export function loadNativeVoice(): NativeVoiceAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isVoiceAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the voice capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The user is about to press Send: a later answer is not worth waiting for. */
export const DICTATION_AI_TIMEOUT_MS = 4000;
/** Longer dictations are left alone: the model could not answer in time. */
export const DICTATION_AI_MAX_TEXT_CHARS = 6000;

export function buildDictationFixPrompt(text: string, input: { context?: string; terms?: readonly string[] }): string {
    return loadNativeVoice().buildDictationFixPrompt(text, input.context, [...(input.terms ?? [])]);
}

/** The edits in the model's reply; none when it is not the JSON asked for. */
export function parseDictationEdits(reply: string): DictationEdit[] {
    return loadNativeVoice().parseDictationEdits(reply);
}

/** Apply the edits that are safe; skip the rest. */
export function applyDictationEdits(text: string, edits: readonly DictationEdit[]): string {
    return loadNativeVoice().applyDictationEdits(text, edits.map(e => ({ find: e.find, replace: e.replace })));
}
