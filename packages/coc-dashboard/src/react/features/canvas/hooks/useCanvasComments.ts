/**
 * useCanvasComments — text selection anchoring, comment CRUD, and the "send open comments to the AI" batch.
 *
 * Selection lives here because both selection actions (Ask AI / Comment) are comment-adjacent: the anchor text of a
 * new comment IS the current selection. Delivery uses the caller-supplied `onSendToAi` (the normal follow-up path),
 * so a busy AI receives the batch at the next turn boundary; comments are only marked `sent` once the message is
 * accepted. While any comment is `sent` the list is re-read now and then, so the AI's replies
 * (reply_artifact_comment) show up without a reload.
 *
 * `commentAnchor` is the text a comment being written quotes: `''` for a whole-document comment, null when no comment
 * is being written.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CocClient } from '../../../api/coc-client';
import type { CanvasComment, UpdateCanvasCommentRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { CanvasDoc } from '../canvasRecords';
import { buildAskAiPrompt, buildCommentsMessage } from '../canvas-panel-model';
import { commentsApi } from '../../../api/comments';
import { startLiveRead } from '../../../api/liveRead';
import { tr } from '../../../../i18n';

export interface UseCanvasCommentsOptions {
    client: CocClient;
    workspaceId: string;
    canvasId: string;
    canvas: CanvasDoc | null;
    canvasRef: React.MutableRefObject<CanvasDoc | null>;
    /** Bumped by useCanvasRecord after each successful load. */
    loadNonce: number;
    /** Prefills the chat composer with a selection-targeted edit prompt. */
    onAskAi?: (prompt: string) => void;
    /** Sends a message to the AI through the normal follow-up path. */
    onSendToAi?: (message: string) => Promise<void>;
}

export interface CanvasComments {
    comments: CanvasComment[];
    openComments: CanvasComment[];
    selection: string | null;
    setSelection: (text: string | null) => void;
    commentAnchor: string | null;
    commentDraft: string;
    setCommentDraft: (text: string) => void;
    sendingComments: boolean;
    askAi: (text?: string) => void;
    startComment: (text?: string) => void;
    /** Start a comment on the whole document. */
    startDocumentComment: () => void;
    cancelComment: () => void;
    submitComment: () => Promise<void>;
    deleteComment: (commentId: string) => Promise<void>;
    updateComment: (commentId: string, request: UpdateCanvasCommentRequest) => Promise<void>;
    replyToComment: (commentId: string, text: string) => Promise<void>;
    sendComments: () => Promise<void>;
}

/** How often the list is re-read while the AI holds sent comments. */
export const SENT_COMMENTS_POLL_MS = 15_000;

export function useCanvasComments({
    client, workspaceId, canvasId, canvas, canvasRef, loadNonce, onAskAi, onSendToAi,
}: UseCanvasCommentsOptions): CanvasComments {
    const [comments, setComments] = useState<CanvasComment[]>([]);
    const [selection, setSelection] = useState<string | null>(null);
    const [commentAnchor, setCommentAnchor] = useState<string | null>(null);
    const [commentDraft, setCommentDraft] = useState('');
    const [sendingComments, setSendingComments] = useState(false);

    const owner = useMemo(() => ({}), [client, workspaceId, canvasId]);
    const ownerRef = useRef(owner);
    ownerRef.current = owner;

    // Reset on canvas/server switch, before any fetch for the new owner lands.
    useEffect(() => {
        setSelection(null);
        setCommentAnchor(null);
        setCommentDraft('');
        setComments([]);
        setSendingComments(false);
    }, [owner]);

    useEffect(() => {
        if (loadNonce === 0) return;
        let cancelled = false;
        commentsApi(client).list(workspaceId, 'artifact', canvasId)
            .then(loaded => { if (!cancelled && ownerRef.current === owner) setComments(loaded); })
            .catch(() => { /* comments are best-effort */ });
        return () => { cancelled = true; };
    }, [client, workspaceId, canvasId, loadNonce, owner]);

    const awaitingAi = loadNonce > 0 && comments.some(c => c.status === 'sent');
    useEffect(() => {
        if (!awaitingAi) return;
        return startLiveRead({
            everyMs: SENT_COMMENTS_POLL_MS, readNow: false,
            read: () => commentsApi(client).list(workspaceId, 'artifact', canvasId)
                .then(loaded => { if (ownerRef.current === owner) setComments(loaded); }),
        }).stop;
    }, [awaitingAi, client, workspaceId, canvasId, owner]);

    const askAi = useCallback((text = selection) => {
        if (!canvas || !text || !onAskAi) return;
        onAskAi(buildAskAiPrompt(canvas, text));
        setSelection(null);
    }, [canvas, selection, onAskAi]);

    const startComment = useCallback((text = selection) => {
        if (!text) return;
        setCommentAnchor(text);
        setCommentDraft('');
        setSelection(null);
    }, [selection]);

    const startDocumentComment = useCallback(() => {
        setCommentAnchor('');
        setCommentDraft('');
        setSelection(null);
    }, []);

    const cancelComment = useCallback(() => {
        setCommentAnchor(null);
        setCommentDraft('');
    }, []);

    const submitComment = useCallback(async () => {
        if (commentAnchor === null || !commentDraft.trim()) return;
        try {
            const comment = await commentsApi(client).create(workspaceId, 'artifact', canvasId, {
                selectedText: commentAnchor,
                comment: commentDraft.trim(),
            });
            if (ownerRef.current !== owner) return;
            setComments(prev => [...prev, comment]);
            setCommentAnchor(null);
            setCommentDraft('');
        } catch { /* leave the compose box open on failure */ }
    }, [client, workspaceId, canvasId, commentAnchor, commentDraft, owner]);

    const deleteComment = useCallback(async (commentId: string) => {
        try {
            await commentsApi(client).delete(workspaceId, 'artifact', canvasId, commentId);
            if (ownerRef.current !== owner) return;
            setComments(prev => prev.filter(c => c.id !== commentId));
        } catch { /* keep the comment on failure */ }
    }, [client, workspaceId, canvasId, owner]);

    const updateComment = useCallback(async (commentId: string, request: UpdateCanvasCommentRequest) => {
        try {
            const updated = await commentsApi(client).update(workspaceId, 'artifact', canvasId, commentId, request);
            if (ownerRef.current !== owner) return;
            setComments(prev => prev.map(c => c.id === commentId ? updated : c));
        } catch { /* keep the comment as it was on failure */ }
    }, [client, workspaceId, canvasId, owner]);

    const replyToComment = useCallback(async (commentId: string, text: string) => {
        try {
            const reply = await commentsApi(client).addReply(workspaceId, 'artifact', canvasId, commentId, { text, author: 'You' });
            if (ownerRef.current !== owner) return;
            setComments(prev => prev.map(c => c.id === commentId ? { ...c, replies: [...(c.replies ?? []), reply] } : c));
        } catch { /* the reply box keeps nothing on failure; the user can retry */ }
    }, [client, workspaceId, canvasId, owner]);

    const openComments = comments.filter(c => c.status === 'open');

    const sendComments = useCallback(async () => {
        const current = canvasRef.current;
        if (!current || !onSendToAi || openComments.length === 0 || sendingComments) return;
        setSendingComments(true);
        try {
            await onSendToAi(buildCommentsMessage(current, openComments));
            const updates = await Promise.all(openComments.map(c =>
                commentsApi(client).update(workspaceId, 'artifact', canvasId, c.id, { status: 'sent' }).catch(() => null),
            ));
            if (ownerRef.current !== owner) return;
            setComments(prev => prev.map(c => updates.find(u => u?.id === c.id) ?? c));
        } catch { /* comments stay open if the send failed */ } finally {
            if (ownerRef.current === owner) setSendingComments(false);
        }
    }, [client, workspaceId, canvasId, onSendToAi, openComments, sendingComments, owner]);

    return {
        comments,
        openComments,
        selection,
        setSelection,
        commentAnchor,
        commentDraft,
        setCommentDraft,
        sendingComments,
        askAi,
        startComment,
        startDocumentComment,
        cancelComment,
        submitComment,
        deleteComment,
        updateComment,
        replyToComment,
        sendComments,
    };
}
