/**
 * Optimistic per-turn pin and archive actions for a chat. Each applies the
 * change locally, then reconciles with the server's answer or rolls back.
 */

import { useCallback, type MutableRefObject } from 'react';
import type { CocClient } from '../../../api/coc-client';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { chatRpc } from '../../../api/chatRpc';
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
        chatRpc(client).updateMessage({ message: { id: `t${turnIndex}`, chatId: processId, pinned }, updateMask: { paths: ['pinned'] } }).then(({ message }) => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex
                    ? {
                        ...t,
                        pinnedAt: message?.pinnedAt ? timestampDate(message.pinnedAt).toISOString() : (message ? undefined : (pinned ? optimisticPinnedAt : undefined)),
                        archived: message ? message.archived : t.archived,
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
        chatRpc(client).updateMessage({ message: { id: `t${turnIndex}`, chatId: processId, archived }, updateMask: { paths: ['archived'] } }).then(({ message }) => {
            if (!message) return;
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: message.archived } : t
            ));
        }).catch(() => {
            setTurnsAndRef(prev => prev.map(t =>
                t.turnIndex === turnIndex ? { ...t, archived: previousTurn?.archived } : t
            ));
        });
    }, [client, processId, setTurnsAndRef]);

    return { handlePinTurn, handleArchiveTurn };
}
