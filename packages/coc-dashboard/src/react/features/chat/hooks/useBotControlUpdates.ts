import { useEffect, useRef } from 'react';
import type { BotControlPresentation, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { readBotControl } from '../../../utils/botControl';
import { getCocClientFor, getSpaCocClient } from '../../../api/cocClient';
import { subscribeChatChanges } from '../../../api/chatChanges';

export interface BotControlUpdate {
    processId: string;
    workspaceId?: string;
    control?: BotControlPresentation;
    compaction?: { state: string; customInstructions?: string; error?: string; taskId?: string };
    autoCompact?: ProcessAutoCompactState;
}

/** Follow the owning server's chat changes, including conversations absent from the local index. */
export function useBotControlUpdates(
    baseUrl: string | undefined,
    workspaceId: string | undefined,
    onUpdate: (update: BotControlUpdate) => void,
): void {
    const callback = useRef(onUpdate);
    callback.current = onUpdate;
    useEffect(() => {
        return subscribeChatChanges(baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient(), change => {
            const process = change.process;
            if (!process || (workspaceId && process.workspaceId !== workspaceId)) return;
            callback.current({
                processId: process.id,
                workspaceId: process.workspaceId,
                control: readBotControl(process.botControl),
                ...(process.compaction ? { compaction: process.compaction } : {}),
                ...(process.autoCompact ? { autoCompact: process.autoCompact } : {}),
            });
        });
    }, [baseUrl, workspaceId]);
}
