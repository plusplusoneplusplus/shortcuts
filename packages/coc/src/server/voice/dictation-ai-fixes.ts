/**
 * The AI pass over finished dictation: a small, fast model reads the text with
 * the chat around it and lists the words the speech engine misheard. The
 * prompt and the checks on each suggested edit run natively (coc-native
 * `buildDictationFixPrompt` / `parseDictationEdits` / `applyDictationEdits`);
 * only the call to the model stays here, on the provider path. Any failure or
 * delay leaves the text as it was.
 */

import {
    applyDictationEdits,
    buildDictationFixPrompt,
    DICTATION_AI_MAX_TEXT_CHARS,
    DICTATION_AI_TIMEOUT_MS,
    parseDictationEdits,
} from '@plusplusoneplusplus/coc-native';
import { invokeOneShotAI } from '../core/one-shot-ai';
import { getServerLogger } from '../logging/server-logger';

export { DICTATION_AI_TIMEOUT_MS };

/** Sends a prompt to the model; undefined when it could not answer. */
export type DictationAIAsk = (prompt: string, timeoutMs: number) => Promise<string | undefined>;

export interface DictationAIInput {
    context?: string;
    /** Names and code words likely to be meant. */
    terms?: readonly string[];
    ask?: DictationAIAsk;
}

export const askCopilot: DictationAIAsk = async (prompt, timeoutMs) => {
    const result = await invokeOneShotAI(prompt, { timeoutMs });
    if (result.success) return result.response;
    getServerLogger().debug({ err: result.error }, 'dictation AI fixes unavailable');
    return undefined;
};

/** `text` with misheard words fixed, or `text` itself when the model has no answer in time. */
export async function fixDictationWithAI(text: string, input: DictationAIInput): Promise<string> {
    if (text.length > DICTATION_AI_MAX_TEXT_CHARS) return text;
    let timer: NodeJS.Timeout | undefined;
    // The one-shot timeout doesn't cover starting the provider, so the limit is kept here too.
    const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), DICTATION_AI_TIMEOUT_MS); });
    try {
        const ask = input.ask ?? askCopilot;
        const reply = await Promise.race([ask(buildDictationFixPrompt(text, input), DICTATION_AI_TIMEOUT_MS), late]);
        return reply ? applyDictationEdits(text, parseDictationEdits(reply)) : text;
    } catch (err) {
        getServerLogger().debug({ err: err instanceof Error ? err.message : String(err) }, 'dictation AI fixes failed');
        return text;
    } finally {
        clearTimeout(timer);
    }
}
