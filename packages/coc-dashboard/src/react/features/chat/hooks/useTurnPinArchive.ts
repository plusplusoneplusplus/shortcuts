/**
 * Optimistic per-turn pin and archive actions for a chat. Each applies the
 * change locally, then reconciles with the server's answer or rolls back.
 */

import { useCallback, type MutableRefObject } from 'react';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { turnActions } from '../../../api/turnActions';
import type { ClientConversationTurn } from '../../../types/dashboard';

type TurnsUpdate = ClientConversationTurn[] | ((prev: ClientConversationTurn[]) => ClientConversationTurn[]);

export interface UseTurnPinArchiveOptions {
    client: CocClient;
    processId: string | null | undefined;
    turnsRef: MutableRefObject<ClientConversationTurn[]>;
    /** History pager; pins are refreshed after a pin change lands. */
    historyRef: MutableRefObject<{ refreshPins: () => void } | null>;
    setTurnsAndRef: (next: TurnsUpdate) => void;
}

export function useTurnPinArchive({ client, processId, turnsRef, historyRef, setTurnsAndRef }: UseTurnPinArchiveOptions) {
    const handlePinTurn = useCallback((turnIndex: number, pinned: boolean) => {
        if (!processId) return;
        const previousTurn = turnsRef.current.find(t => t.turnIndex === turnIndex);
        const optimisticPinnedAt = new Date().toISOString();
        setTurnsAndRef(prev => prev.map(t =>
            t.turnIndex === turnIndex
                ? { ...t, pinnedAt: pinned ? optimisticPinnedAt : undefined, archived: pinned ? false : t.archived }
                : t
        ));
        turnActions(client).pinTurn(processId, turnIndex, pinned).then((result: any) => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex
                    ? {
                        ...t,
                        pinnedAt: result?.pinnedAt === null
                            ? undefined
                            : (typeof result?.pinnedAt === 'string' ? result.pinnedAt : (pinned ? optimisticPinnedAt : undefined)),
                        archived: typeof result?.archived === 'boolean' ? result.archived : t.archived,
                    }
                    : t
            ));
            historyRef.current?.refreshPins();
        }).catch(() => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex
                    ? { ...t, pinnedAt: previousTurn?.pinnedAt, archived: previousTurn?.archived }
                    : t
            ));
        });
    }, [client, processId, setTurnsAndRef]);

    const handleArchiveTurn = useCallback((turnIndex: number, archived: boolean) => {
        if (!processId) return;
        const previousTurn = turnsRef.current.find(t => t.turnIndex === turnIndex);
        setTurnsAndRef(prev => prev.map(t =>
            t.turnIndex === turnIndex ? { ...t, archived } : t
        ));
        turnActions(client).archiveTurn(processId, turnIndex, archived).then((result: any) => {
            if (typeof result?.archived !== 'boolean') return;
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: result.archived } : t
            ));
        }).catch(() => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: previousTurn?.archived } : t
            ));
        });
    }, [client, processId, setTurnsAndRef]);

    return { handlePinTurn, handleArchiveTurn };
}
