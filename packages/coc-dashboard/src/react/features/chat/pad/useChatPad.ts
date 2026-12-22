/**
 * Chat Pad data for one chat: loads the pad from the chat's owning server, applies live `pad-updated` events, and
 * saves user edits with a revision check. A stale save resolves `{ ok: false, conflict: true }` after adopting the
 * server's current pad, so the card can keep the user's unsaved draft.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { ChatPad as RpcChatPad } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../api/coc-client';
import { type ChatPad, type ChatPadRowInput, type ChatPadUpdatedEvent } from '@plusplusoneplusplus/coc-shared/coc';
import { useCocClient } from '../../../repos/cloneRouting';
import { chatRpc } from '../../../api/chatRpc';
import { tr } from '../../../../i18n';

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

/** The pad from the Chat's pad field. */
export function chatPadOf(pad: RpcChatPad | undefined): ChatPad {
    if (!pad) {return { ...EMPTY_CHAT_PAD };}
    return {
        rows: pad.rows.map(r => ({
            id: r.id, key: r.key, value: r.value,
            updatedAt: r.updatedAt ? timestampDate(r.updatedAt).toISOString() : '',
            updatedBy: r.updatedBy === 'ai' ? 'ai' : 'user',
        })),
        note: pad.note,
        revision: Number(pad.revision),
    };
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
        chatRpc(client).getChat({ id: processId })
            .then(({ chat }) => {
                if (cancelled) return;
                adopt(chatPadOf(chat?.pad));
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
        if (!processId) return { ok: false, conflict: false, error: tr('chat.noChatSelected') };
        try {
            const { chat } = await chatRpc(client).updateChat({
                chat: { id: processId, pad: { rows: rows.map(r => ({ id: r.id ?? '', key: r.key, value: r.value })), note } },
                updateMask: { paths: ['pad'] },
                padRevision: BigInt(padRef.current.revision),
            });
            const next = chatPadOf(chat?.pad);
            adopt(next);
            return { ok: true, pad: next };
        } catch (error) {
            // A save from an old revision: adopt the pad as it is now.
            if (error instanceof ConnectError && error.code === Code.Aborted) {
                try {
                    const { chat } = await chatRpc(client).getChat({ id: processId });
                    const current = chatPadOf(chat?.pad);
                    adopt(current);
                    return { ok: false, conflict: true, pad: current };
                } catch { /* fall through to the error */ }
            }
            const message = error instanceof ConnectError ? error.rawMessage : error instanceof Error ? error.message : '';
            return { ok: false, conflict: false, error: message || tr('chat.couldNotSaveThePad') };
        }
    }, [client, processId, workspaceId, adopt]);

    const reload = useCallback(() => setReloadNonce(n => n + 1), []);

    return { pad, loaded, aiChangedRowIds, aiWriteSeq, applyUpdate, save, reload };
}
