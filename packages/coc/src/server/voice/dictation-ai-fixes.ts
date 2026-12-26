/**
 * The AI model of the last pass over finished dictation, whose prompt and
 * edits are in `coc-server` (`rust/server/src/voice.rs` in coc-native).
 */

import { invokeOneShotAI } from '../core/one-shot-ai';
import { getServerLogger } from '../logging/server-logger';

/** The model's reply to `prompt`; undefined when it could not answer. */
export async function askCopilot(prompt: string, timeoutMs: number): Promise<string | undefined> {
    const result = await invokeOneShotAI(prompt, { timeoutMs });
    if (result.success) return result.response;
    getServerLogger().debug({ err: result.error }, 'dictation AI fixes unavailable');
    return undefined;
}
