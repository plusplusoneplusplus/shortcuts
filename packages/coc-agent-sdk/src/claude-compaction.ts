/**
 * Claude Code auto-compaction, reported through `onCompaction`.
 *
 * During a turn the Claude Agent SDK announces its own compaction with a
 * `system`/`status` frame whose `status` is `'compacting'`, then writes a
 * `system`/`compact_boundary` frame (`compact_metadata.trigger: 'auto'`, with
 * `pre_tokens` / `post_tokens`), and ends with a `status` frame that carries
 * `compact_result: 'success' | 'failed'`. Any of these may be missing, so each
 * one alone is enough to report the compaction, and one compaction is never
 * reported twice. Manual compaction (`/compact`) is reported by
 * `compactSession`, so a manual boundary is ignored here.
 */

import type { ProviderCompactionEvent } from './types';

/** `system`/`status` frame fields read here (SDK `SDKStatusMessage`). */
export interface ClaudeStatusFrame {
    status?: string | null;
    compact_result?: 'success' | 'failed';
    compact_error?: string;
}

/** `system`/`compact_boundary` frame fields read here. */
export interface ClaudeCompactBoundaryFrame {
    compact_metadata?: {
        trigger?: 'manual' | 'auto';
        pre_tokens?: number;
        post_tokens?: number;
    };
}

export interface ClaudeCompactionTracker {
    onStatus(frame: ClaudeStatusFrame): void;
    onBoundary(frame: ClaudeCompactBoundaryFrame): void;
}

export function createClaudeCompactionTracker(
    emit: ((event: ProviderCompactionEvent) => void) | undefined,
): ClaudeCompactionTracker {
    let sequence = 0;
    /** The compaction in progress, from its first frame until it settles. */
    let current: { id: string; settled: boolean; tokensBefore?: number } | undefined;

    const send = (event: ProviderCompactionEvent): void => {
        try {
            emit?.(event);
        } catch {
            // Observational only: never fails the turn.
        }
    };
    const open = (): { id: string; settled: boolean; tokensBefore?: number } => {
        if (!current || current.settled) {
            current = { id: `claude-compaction-${++sequence}`, settled: false };
        }
        return current;
    };

    return {
        onStatus(frame) {
            if (frame.status === 'compacting') {
                if (current && !current.settled) {return;}
                const attempt = open();
                send({ id: attempt.id, phase: 'started', trigger: 'threshold' });
                return;
            }
            if (!frame.compact_result) {return;}
            // A result after the boundary already reported it changes nothing.
            if (frame.compact_result === 'success' && current?.settled) {return;}
            const attempt = current && !current.settled ? current : open();
            attempt.settled = true;
            if (frame.compact_result === 'success') {
                send({ id: attempt.id, phase: 'completed', trigger: 'threshold' });
            } else {
                send({
                    id: attempt.id,
                    phase: 'failed',
                    trigger: 'threshold',
                    ...(frame.compact_error ? { error: frame.compact_error } : {}),
                });
            }
        },
        onBoundary(frame) {
            const meta = frame.compact_metadata;
            if (meta?.trigger === 'manual') {return;}
            const attempt = open();
            attempt.settled = true;
            send({
                id: attempt.id,
                phase: 'completed',
                trigger: 'threshold',
                ...(typeof meta?.pre_tokens === 'number' ? { tokensBefore: meta.pre_tokens } : {}),
                ...(typeof meta?.post_tokens === 'number' ? { tokensAfter: meta.post_tokens } : {}),
            });
        },
    };
}
