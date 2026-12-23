/**
 * Chat Mode Directive — the store and file side.
 *
 * The directive text, the injection decision and the display blocks run
 * natively (`@plusplusoneplusplus/coc-native`, `executor-prompts.ts`). This
 * module keeps the two steps that touch coc's stores: loading the
 * mode-specific repo instructions and recording the injected directive on the
 * user turn.
 */

import { loadInstructions } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { LegacyChatMode } from '../tasks/task-types';
import { resolveInstructionMode } from '../tasks/task-types';

// The processes routes still import these from here.
export { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '@plusplusoneplusplus/coc-native';

/**
 * Load the mode-specific half of the repo instructions
 * (`.github/coc/instructions-<mode>.md`) for the mode directive. The shared
 * `instructions.md` is loaded separately into the system prompt, which must
 * stay mode-invariant.
 *
 * Never throws — a missing or unreadable instruction file simply yields no
 * block.
 */
export async function loadChatModeInstructions(
    workingDirectory: string | undefined,
    mode: LegacyChatMode | undefined,
): Promise<string | undefined> {
    if (!workingDirectory || !mode) return undefined;
    try {
        return (await loadInstructions(workingDirectory, resolveInstructionMode(mode), { scope: 'mode' })) ?? undefined;
    } catch {
        return undefined;
    }
}

/**
 * Record the injected directive on the process's most recent user turn.
 *
 * The single writer of `chatModeContext`: the executor that actually sent the
 * block writes the marker, verbatim. The display side only evaluates the same
 * decision — it never writes — so the two can never disagree about which turns
 * carried the directive. Resolves the turn index from a fresh store read
 * because the user turn is written by the dispatch route (or the
 * process-creation path) before the executor computes anything, and
 * cron/wakeup follow-ups append theirs mid-execution.
 *
 * Best-effort and never throws: bookkeeping must not be able to fail a turn. A
 * lost write only costs one redundant re-injection on the next turn.
 */
export async function persistChatModeContextOnUserTurn(
    store: ProcessStore,
    processId: string,
    directive: string | undefined,
): Promise<void> {
    if (!directive) return;
    try {
        const process = await store.getProcess(processId);
        const turns = process?.conversationTurns ?? [];
        for (let i = turns.length - 1; i >= 0; i--) {
            if (turns[i].role === 'user') {
                await store.updateTurnChatModeContext?.(processId, i, directive);
                return;
            }
        }
    } catch {
        // Ignore — the block still reaches the model either way.
    }
}
