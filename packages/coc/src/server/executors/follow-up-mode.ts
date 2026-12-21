/**
 * Follow-up Mode Resolver
 *
 * Single source of truth for "what mode does this follow-up run in?".
 *
 * Rule: an explicit mode (caller-supplied) wins; otherwise inherit
 * from the process's persisted `metadata.mode` (set when the process was
 * first created and refreshed by `FollowUpExecutor` after each turn);
 * otherwise default to `'ask'`.
 *
 * Resolve once at *enqueue* time so the queued task carries `payload.mode`,
 * and the UI badge plus execution use the same value.
 */

import { getProcessInfo } from '@plusplusoneplusplus/forge';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ChatMode } from '../tasks/task-types';
import { normalizeChatMode } from '../tasks/task-types';

export async function resolveFollowUpMode(
    store: ProcessStore,
    processId: string,
    explicit?: ChatMode | string,
): Promise<ChatMode> {
    const explicitMode = normalizeChatMode(explicit);
    if (explicitMode) return explicitMode;
    try {
        const proc = await getProcessInfo(store, processId);
        return normalizeChatMode(proc?.metadata?.mode) ?? 'ask';
    } catch {
        // Treat an unreadable process as having no persisted mode.
        return 'ask';
    }
}
