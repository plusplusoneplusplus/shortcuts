/**
 * Chat Pad data for one chat: loads the pad from the chat's owning server,
 * applies live `pad-updated` events, and saves user edits with a revision
 * check. A stale save resolves `{ ok: false, conflict: true }` after adopting
 * the server's current pad, so the card can keep the user's unsaved draft.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CocApiError, type CocClient } from '@plusplusoneplusplus/coc-client';
import { type ChatPad, type ChatPadRowInput, type ChatPadUpdatedEvent } from '@plusplusoneplusplus/coc-shared/coc';
import { useCocClient } from '../../../repos/cloneRouting';
import { chatSettings } from '../../../api/chatSettings';

export const EMPTY_CHAT_PAD: ChatPad = { rows: [], note: '', revision: 0 };

export type ChatPadSaveResult =
    | { ok: true; pad: ChatPad }
    | { ok: false; conflict: true; pad: ChatPad }
    | { ok: false; conflict: false; error: string };

export interface UseChatPadResult {
    pad: ChatPad;
    loaded: boolean;
    /** Row IDs the AI changed in the latest live update (for the green flash). */
    aiChangedRowIds: string[];
    /** Bumps on every live AI write; lets the card reopen / pulse. */
    aiWriteSeq: number;
    applyUpdate: (event: ChatPadUpdatedEvent) => void;
    save: (rows: ChatPadRowInput[], note: string) => Promise<ChatPadSaveResult>;
    reload: () => void;
}

function isChatPad(value: unknown): value is ChatPad {
    const v = value as ChatPad | null;
    return !!v && Array.isArray(v.rows) && typeof v.note === 'string' && typeof v.revision === 'number';
}

export function useChatPad({ processId, workspaceId, enabled, client: ownerClient }: {
    processId: string | null | undefined;
    workspaceId?: string;
    enabled: boolean;
    /** The chat's owning-server client (remote owners); defaults to clone routing. */
    client?: CocClient;
}): UseChatPadResult {
    const routedClient = useCocClient(workspaceId);
    const client = ownerClient ?? routedClient;
    const [pad, setPad] = useState<ChatPad>(EMPTY_CHAT_PAD);
    const [loaded, setLoaded] = useState(false);
    const [aiChangedRowIds, setAiChangedRowIds] = useState<string[]>([]);
    const [aiWriteSeq, setAiWriteSeq] = useState(0);
    const [reloadNonce, setReloadNonce] = useState(0);
    const padRef = useRef(pad);
    padRef.current = pad;

    // Only ever move forward: a late GET must not undo a newer live event.
    const adopt = useCallback((next: ChatPad) => {
        if (next.revision >= padRef.current.revision) {
            padRef.current = next;
            setPad(next);
        }
    }, []);

    useEffect(() => {
        setPad(EMPTY_CHAT_PAD);
        padRef.current = EMPTY_CHAT_PAD;
        setLoaded(false);
        setAiChangedRowIds([]);
    }, [processId, workspaceId]);

    useEffect(() => {
        if (!enabled || !processId) return;
        let cancelled = false;
        chatSettings(client).getPad(processId, { workspace: workspaceId })
            .then(next => {
                if (cancelled || !isChatPad(next)) return;
                adopt(next);
                setLoaded(true);
            })
            .catch(() => { if (!cancelled) setLoaded(true); });
        return () => { cancelled = true; };
    }, [enabled, processId, workspaceId, client, reloadNonce, adopt]);

    const applyUpdate = useCallback((event: ChatPadUpdatedEvent) => {
        if (!isChatPad(event) || event.revision < padRef.current.revision) return;
        adopt({ rows: event.rows, note: event.note, revision: event.revision });
        if (event.editor === 'ai') {
            setAiChangedRowIds(Array.isArray(event.changedRowIds) ? event.changedRowIds : []);
            setAiWriteSeq(seq => seq + 1);
        }
    }, [adopt]);

    const save = useCallback(async (rows: ChatPadRowInput[], note: string): Promise<ChatPadSaveResult> => {
        if (!processId) return { ok: false, conflict: false, error: 'No chat selected.' };
        try {
            const next = await chatSettings(client).updatePad(
                processId,
                { rows, note, expectedRevision: padRef.current.revision },
                { workspace: workspaceId },
            );
            adopt(next);
            return { ok: true, pad: next };
        } catch (error) {
            if (error instanceof CocApiError && error.status === 409 && isChatPad(error.body)) {
                const current = { rows: error.body.rows, note: error.body.note, revision: error.body.revision };
                adopt(current);
                return { ok: false, conflict: true, pad: current };
            }
            return { ok: false, conflict: false, error: error instanceof Error ? error.message : 'Could not save the pad.' };
        }
    }, [client, processId, workspaceId, adopt]);

    const reload = useCallback(() => setReloadNonce(n => n + 1), []);

    return { pad, loaded, aiChangedRowIds, aiWriteSeq, applyUpdate, save, reload };
}
