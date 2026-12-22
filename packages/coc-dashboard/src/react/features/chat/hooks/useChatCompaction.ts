/**
 * Where a chat's `/compact` stands: running (this tab's own request, or the state saved on the
 * chat), queued, or failed with a note the user can dismiss.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ClientConversationTurn } from '../../../types/dashboard';
import { isCompactionFailureSuperseded } from '../../../utils/compactionFailureNotice';

interface PersistedCompaction {
    state?: string;
    customInstructions?: string;
    error?: string;
    taskId?: string;
    startedAt?: string;
    completedAt?: string;
}

export interface ChatCompactionOptions {
    taskId: string;
    processId: string | null;
    metadataProcess: any;
    turns: ClientConversationTurn[];
}

export function useChatCompaction({ taskId, processId, metadataProcess, turns }: ChatCompactionOptions) {
    // The compact request blocks until compaction settles, so the tab that sent it can't read
    // 'running' from the chat. Reloads and other tabs read the saved state.
    const [compacting, setCompacting] = useState(false);
    const [localInstructions, setLocalInstructions] = useState<string | undefined>(undefined);
    const persisted = metadataProcess?.metadata?.compaction as PersistedCompaction | undefined;

    // A failed compaction leaves a quiet note until the user dismisses it or
    // newer work finishes after it; the dismissal is remembered per attempt so
    // it doesn't come back on reload. The metadata itself is left as is.
    const failureSuperseded = useMemo(
        () => isCompactionFailureSuperseded(persisted, turns, metadataProcess),
        [persisted, turns, metadataProcess],
    );
    const failedKey = persisted?.state === 'failed' && persisted.error && !failureSuperseded
        ? `coc:compaction-dismissed:${processId}:${persisted.taskId ?? persisted.startedAt ?? ''}`
        : undefined;
    const [dismissedKey, setDismissedKey] = useState<string | undefined>(undefined);
    const dismissed = failedKey !== undefined && (dismissedKey === failedKey
        || (() => { try { return window.localStorage.getItem(failedKey) === '1'; } catch { return false; } })());
    const dismissCompactionError = useCallback(() => {
        if (!failedKey) return;
        try { window.localStorage.setItem(failedKey, '1'); } catch { /* storage unavailable */ }
        setDismissedKey(failedKey);
    }, [failedKey]);

    /** Marks this tab's own compaction as started (with the typed instructions) or settled. */
    const handleCompactingChange = useCallback((running: boolean, instructions?: string) => {
        setCompacting(running);
        setLocalInstructions(running ? instructions : undefined);
    }, []);
    useEffect(() => { handleCompactingChange(false); }, [taskId, handleCompactingChange]);

    return {
        isCompacting: compacting || persisted?.state === 'running',
        compactionQueued: persisted?.state === 'queued',
        compactInstructions: compacting ? localInstructions : persisted?.customInstructions,
        compactionError: failedKey && !dismissed ? persisted?.error : undefined,
        dismissCompactionError,
        handleCompactingChange,
    };
}
