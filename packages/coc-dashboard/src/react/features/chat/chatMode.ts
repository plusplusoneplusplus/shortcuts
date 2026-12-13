import { normalizeChatMode } from '../../repos/modeConfig';
import type { ChatMode } from '../../repos/modeConfig';

export function isChatMode(mode: unknown): mode is ChatMode {
    return normalizeChatMode(mode) === mode;
}

export function resolveLoadedTaskMode(task: unknown): ChatMode | undefined {
    const loadedTask = task as {
        payload?: { mode?: unknown };
        metadata?: { mode?: unknown };
    } | null | undefined;

    const payloadMode = loadedTask?.payload?.mode;
    const normalizedPayloadMode = normalizeChatMode(payloadMode);
    if (normalizedPayloadMode) {
        return normalizedPayloadMode;
    }

    const metadataMode = loadedTask?.metadata?.mode;
    const normalizedMetadataMode = normalizeChatMode(metadataMode);
    if (normalizedMetadataMode) {
        return normalizedMetadataMode;
    }

    return undefined;
}

/**
 * Mode of the newest user turn that recorded one. A follow-up can switch the
 * conversation's mode (from this composer, another tab, the orchestrator or
 * `send_message`), and the turn is the only record of it: the queue payload
 * keeps the first message's mode.
 */
export function latestUserTurnMode(turns: ReadonlyArray<{ role?: string; mode?: unknown }> | null | undefined): ChatMode | undefined {
    if (!turns) {
        return undefined;
    }
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn?.role !== 'user') {
            continue;
        }
        const mode = normalizeChatMode(turn.mode);
        if (mode) {
            return mode;
        }
    }
    return undefined;
}
