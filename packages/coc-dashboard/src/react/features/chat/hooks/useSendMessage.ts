import { acknowledgeBrowserAnnotationChips, buildBrowserAnnotationAttachments, formatBrowserAnnotationChips, getBrowserAnnotationChips, type BrowserAnnotationChip } from '../../../shared/file-path/browser-annotation-chips';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../../../api/rpc';
import { recordErrorMessage } from '../../canvas/canvasRecords';
import { sameChatOwner } from '../../../shared/file-path/browser-demo';
import type { BrowserDemoOwner } from '../../../shared/file-path/browser-bridge';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { observeChatRequest } from '../observeChatRequest';
import { clearDraft, setDraft } from './useDraftStore';
import { savePendingSend, removePendingSend, releasePendingSend, keepPendingAttachments, type ComposerAttachments } from './pendingSendStore';
import { reconcileSteering } from '../conversation/reconcileSteering';
import { useChatPrefs } from '../../../contexts/ChatPreferencesContext';
import { CLIENT_PASTE_THRESHOLD } from './useTextPaste';
import { formatAttachedContext } from './useAttachedContext';
import type { AttachedContextItem } from './useAttachedContext';
import type { ClientConversationTurn } from '../../../types/dashboard';
import type { ChatMode } from '../../../repos/modeConfig';
import type { DeliveryMode } from '@plusplusoneplusplus/coc-shared';
import type { AttachmentPayload, ChatAttachment } from '../../../types/attachments';
import { CocApiError, type CocClient } from '../../../api/coc-client';
import { type ChatProviderId, type ChatStyle, type ProcessMessageRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { getCocClientForWorkspace, resolveCloneRoute } from '../../../repos/cloneRegistry';
import { parseRemoteCloneKey } from '../../../repos/cloneIdentity';
import { useCocClient } from '../../../repos/cloneRouting';
import { useWorkspaceOwner } from '../../../repos/workspaceOwnerContext';
import { validateSessionContextAttachmentsForSend } from '../sessionContextDrop';
import { useCommitContextOwner } from '../gitCommitContext';
import type { MetaCommand } from '../slash-command-parser';
import { CompactState } from '@plusplusoneplusplus/coc-api';
import { chatRpc } from '../../../api/chatRpc';
import { promoteToRalph } from '../../../api/ralphStart';
import { chatMessages } from '../../../api/chatMessages';

type SetTurnsAndRef = (next: ClientConversationTurn[] | ((prev: ClientConversationTurn[]) => ClientConversationTurn[])) => void;

type FollowUpMessageRequest = ProcessMessageRequest & { attachments?: AttachmentPayload[] };

export interface SendFollowUpOptions {
    /** Generated sends need explicit admission failures, without waiting for the AI response. */
    throwOnError?: boolean;
    waitForCompletion?: boolean;
    /** When false, send exactly the provided content without composer draft/paste/context/attachments. */
    includeComposerContext?: boolean;
    /** Optional mode override for generated sends that should not follow the current composer mode. */
    modeOverride?: ChatMode;
    /** Provider captured by the turn being retried; overrides composer state for this send. */
    providerOverride?: ChatProviderId;
    /**
     * Attachments to send *instead of* the composer's current ones.
     *
     * The in-bubble message editor keeps its draft in its own
     * `useFileAttachments` instance, so its images never reach the composer
     * state this hook closes over. Passing them here sends exactly that list
     * (an empty array sends none) and leaves the composer untouched. It is
     * independent of `includeComposerContext`, which governs draft/paste/context.
     */
    attachmentsOverride?: ChatAttachment[];
    /** One modifier-click snapshot; independent of the composer and other queued chips. */
    browserAnnotationSnapshot?: readonly BrowserAnnotationChip[];
}

export interface UseSendMessageOptions {
    processId: string | null;
    taskId: string;
    inputDisabled: boolean;
    sending: boolean;
    isActiveGeneration: boolean;
    setSending: (v: boolean) => void;
    setError: (v: string | null) => void;
    setSessionExpired: (v: boolean) => void;
    setSuggestions: (v: string[]) => void;
    setTurnsAndRef: SetTurnsAndRef;
    removeStreamingPlaceholder: () => void;
    refreshConversation: (pid: string) => Promise<void>;
    queueDispatch: (action: any) => void;
    slashCommands: {
        parseAndExtract: (input: string) => { skills: string[]; prompt: string; metaCommands: MetaCommand[] };
        dismissMenu: () => void;
    };
    followUpInputRef: React.MutableRefObject<string>;
    setFollowUpInput: (v: string) => void;
    selectedMode: ChatMode;
    selectedModeRef: React.MutableRefObject<ChatMode>;
    images: string[];
    clearImages: () => void;
    /** Convert current attachments to wire format for API calls */
    toPayload?: () => AttachmentPayload[];
    clearPaste: () => void;
    /** Returns the raw pasted content held by useTextPaste, or null if no large paste is active. */
    getPastedContent?: () => string | null;
    lastFailedMessageRef: React.MutableRefObject<string>;
    setTask: (updater: (prev: any) => any) => void;
    /** Exact chat that owns annotation chips; never inferred from the active workspace. */
    browserAnnotationOwner?: BrowserDemoOwner | null;
    /** Returns the currently attached context items. */
    getAttachedContext?: () => AttachedContextItem[];
    getComposerAttachments?: () => ComposerAttachments;
    restoreComposerAttachments?: (attachments: ComposerAttachments) => void;
    /** Clears attached context after send. */
    clearAttachedContext?: () => void;
    /** Optional model override to include in the POST body. */
    modelOverride?: string | null;
    /**
     * Confirmed concrete provider for this follow-up. Omit it to preserve the
     * active conversation provider and the request shape used by older servers.
     */
    providerOverride?: ChatProviderId;
    /** Active provider used to attribute optimistic turns, not to route the request. */
    activeProvider?: ChatProviderId;
    /**
     * Called once a message passes every check and goes out (not for slash
     * commands or refused sends): the chat jumps to its newest message and
     * stays there, even when the user had scrolled up.
     */
    onMessageSent?: () => void;
    /**
     * Optional per-turn reasoning-effort override to include in the POST body.
     * `null` (or omitted) means no override — the executor falls back to the
     * persisted per-model effort, then the SDK default.
     */
    effortOverride?: 'low' | 'medium' | 'high' | 'xhigh' | null;
    /**
     * Response style for this turn. Pass `undefined` when the owning server has
     * the Style chip off — the field is then omitted from the request, so a
     * server that would reject it never sees it.
     */
    chatStyle?: ChatStyle;
    /**
     * Workspace ID used for the Ralph promotion endpoint when `selectedMode === 'ralph'`.
     * Without it the server falls back to the workspaceId stored on the process.
     */
    workspaceId?: string;
    /** Canonical owner from loaded process metadata; routing still uses the selection workspace. */
    owningWorkspaceId?: string;
    sourceSelectionId?: string;
    /** Owner-qualified client draft identity, separate from the process id on the wire. */
    draftKey?: string;
    /** Conversation retrieval capability for the active workspace/provider mode. */
    conversationRetrievalAvailable?: boolean | null;
    /**
     * Reset the mode pill back to 'ask' after a successful Ralph promotion.
     * Caller-owned because the visible pill is hidden by `allowedModes`
     * recomputation once the chat gains a ralph context.
     */
    onPromotedToRalph?: () => void;
    /**
     * Surface the result of a `/compact` meta-command as a transient
     * notification (toast). Success reports messages/tokens removed; failures
     * (unsupported provider, active turn) report the error. CoC's displayed
     * transcript is NOT rewritten, so this is the only user-visible signal.
     */
    notifyCompact?: (message: string, type: 'success' | 'error') => void;
    /** Short info notice, e.g. when a steer could not join the running turn. */
    notify?: (message: string, type: 'info') => void;
    /**
     * Marks the conversation as compacting (AC-02) so the chat can render a
     * synthetic in-progress bubble from process state and block duplicate sends.
     * Called with `true` and the typed custom instructions when `/compact`
     * starts, and `false` when it settles (success or failure).
     */
    setCompacting?: (running: boolean, customInstructions?: string) => void;
    /** Exact hydrated owner client for manual compaction, including explicit remote endpoints. */
    compactClient?: CocClient;
    /** Captured hydrated conversation client; never re-resolve through an active clone alias. */
    messageClient?: CocClient;
    /** Additional admission gate for the context-popover action. */
    compactDisabled?: boolean;
    /**
     * A compaction is queued or running for this conversation (persisted
     * state, e.g. auto-compaction or another tab). Follow-ups then go to the
     * server, which queues them after the compaction boundary.
     */
    compactionPending?: boolean;
}

export function useSendMessage({
    onMessageSent,
    processId,
    taskId,
    inputDisabled,
    sending,
    isActiveGeneration,
    setSending,
    setError,
    setSessionExpired,
    setSuggestions,
    setTurnsAndRef,
    removeStreamingPlaceholder,
    refreshConversation,
    queueDispatch,
    slashCommands,
    followUpInputRef,
    setFollowUpInput,
    selectedMode,
    selectedModeRef,
    images,
    clearImages,
    toPayload,
    clearPaste,
    getPastedContent,
    lastFailedMessageRef,
    setTask,
    getAttachedContext,
    getComposerAttachments,
    restoreComposerAttachments,
    browserAnnotationOwner,
    clearAttachedContext,
    modelOverride,
    providerOverride,
    activeProvider,
    effortOverride,
    chatStyle,
    workspaceId,
    owningWorkspaceId: messageOwnerWorkspaceId,
    sourceSelectionId,
    draftKey = taskId,
    conversationRetrievalAvailable,
    onPromotedToRalph,
    compactClient,
    messageClient: hydratedMessageClient,
    compactDisabled,
    compactionPending,
    notifyCompact,
    notify,
    setCompacting,
}: UseSendMessageOptions): {
    sendFollowUp: (overrideContent?: string, deliveryMode?: DeliveryMode, options?: SendFollowUpOptions) => Promise<void>;
    compactNow: () => Promise<void>;
    closeFollowUpStream: () => void;
    onSendComplete: () => void;
    pendingSend: { text: string; slow: boolean } | null;
    onQueuedMessagesRestored: (messages: readonly string[]) => void;
} {
    const { archivedChatIds, unarchiveChat } = useChatPrefs();
    const followUpEventSourceRef = useRef<EventSource | null>(null);
    const resolveCurrentSendRef = useRef<(() => void) | null>(null);
    // A send that failed keeps its key, so sending the very same request again cannot deliver it twice.
    const failedSendKeyRef = useRef<{ signature: string; key: string } | null>(null);
    // Synchronous re-entry guard: the `/compact` POST is blocking and the
    // conversation is not idle while it runs, so any concurrent send (a second
    // `/compact` or a normal follow-up) must be dropped. A ref closes the
    // double-click race that a React state flag would lose between renders.
    const scopedOwner = useWorkspaceOwner(workspaceId);
    const commitContextOwner = useCommitContextOwner(workspaceId, sourceSelectionId);
    const scopedClient = useCocClient(workspaceId);
    const getMessageClient = useCallback(() => hydratedMessageClient ?? (scopedOwner
        ? scopedClient : getCocClientForWorkspace(workspaceId)), [hydratedMessageClient, scopedOwner, scopedClient, workspaceId]);
    const compactingRef = useMemo(() => ({ current: false }),
        [processId, workspaceId, messageOwnerWorkspaceId, compactClient, getMessageClient]);
    const activeCompactionOwner = useRef<typeof compactingRef>();
    activeCompactionOwner.current = compactingRef;
    useEffect(() => {
        activeCompactionOwner.current = compactingRef;
        return () => { if (activeCompactionOwner.current === compactingRef) activeCompactionOwner.current = undefined; };
    }, [compactingRef]);
    const sendScope = useMemo(() => ({ abort: new AbortController(), pending: new Map<string, { text: string; slow: boolean; id: string; restored: boolean }>() }), [processId, workspaceId, sourceSelectionId, getMessageClient]);
    const [pendingSend, setPendingSend] = useState<{ scope: typeof sendScope; text: string; slow: boolean } | null>(null);
    const activeSendScope = useRef(sendScope);
    activeSendScope.current = sendScope;
    useEffect(() => {
        sendScope.abort = new AbortController();
        return () => { sendScope.abort.abort(); };
    }, [sendScope]);

    const buildMessageRequest = useCallback((content: string, deliveryMode: DeliveryMode, skillNames: string[], options: SendFollowUpOptions = {}): FollowUpMessageRequest => {
        // An explicit override wins over the composer's own attachments; without
        // one, `includeComposerContext: false` means "send no attachments".
        const override = options.attachmentsOverride;
        const outImages = override
            ? override.filter(a => a.category === 'image').map(a => a.dataUrl)
            : (options.includeComposerContext === false ? [] : images);
        const outAttachments: AttachmentPayload[] = override
            ? override.map(a => ({ name: a.name, mimeType: a.mimeType, size: a.size, dataUrl: a.dataUrl }))
            : (options.includeComposerContext === false || !toPayload ? [] : toPayload());
        const requestedProvider = options.providerOverride ?? providerOverride;
        return ({
        content,
        images: outImages.length > 0 ? outImages : undefined,
        ...(outAttachments.length > 0 ? { attachments: outAttachments } : {}),
        mode: (options.modeOverride ?? selectedMode) as ProcessMessageRequest['mode'],
        deliveryMode,
        ...(skillNames.length > 0 ? { skillNames } : {}),
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        ...(modelOverride ? { model: modelOverride } : {}),
        ...(effortOverride ? { reasoningEffort: effortOverride } : {}),
        ...(chatStyle ? { chatStyle } : {}),
        });
    }, [images, providerOverride, modelOverride, effortOverride, chatStyle, selectedMode, toPayload]);

    const closeFollowUpStream = useCallback(() => {
        if (followUpEventSourceRef.current) {
            followUpEventSourceRef.current.close();
            followUpEventSourceRef.current = null;
        }
    }, []);

    /** Called by useChatSSE when the main SSE stream fires 'done'. */
    const onSendComplete = useCallback(() => {
        if (resolveCurrentSendRef.current) {
            resolveCurrentSendRef.current();
            resolveCurrentSendRef.current = null;
        }
    }, []);

    /** Returns a promise that resolves when the main SSE stream fires 'done' via onSendComplete. */
    const waitForSendCompletion = useCallback((pid: string): Promise<void> => {
        if (typeof EventSource === 'undefined') {
            return refreshConversation(pid);
        }
        return new Promise<void>(resolve => {
            let settled = false;
            let timeout: ReturnType<typeof setTimeout>;
            // Resolve exactly once, whether via the main SSE 'done' (onSendComplete
            // invokes this through resolveCurrentSendRef) or the fallback timeout.
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (resolveCurrentSendRef.current === finish) {
                    resolveCurrentSendRef.current = null;
                }
                resolve();
            };
            // Fallback timeout: 3s for follow-up completion. If the main SSE
            // stream is blocked or missed, this re-enables send promptly instead
            // of leaving the button disabled until onSendComplete — which may
            // never fire.
            timeout = setTimeout(finish, 3_000);
            resolveCurrentSendRef.current = finish;
        });
    }, [refreshConversation]);

    /**
     * Run the `/compact` client-side action: call the workspace-routed compact
     * endpoint and surface the outcome. Success reports the messages/tokens
     * removed; unsupported-provider (422) and active-turn (409) failures report
     * the backend error. The server appends a display-only result turn to the
     * transcript (AC-03), so on success we refresh the conversation to surface it
     * — the toast is no longer the only visible completion signal.
     */
    const compactConversation = useCallback(async (pid: string, customInstructions: string | undefined) => {
        if (activeCompactionOwner.current !== compactingRef || compactingRef.current) return;
        if (!compactClient && !scopedOwner && resolveCloneRoute(workspaceId).kind === 'unresolved-remote') {
            notifyCompact?.('The owning server is unavailable. Reconnect it before compacting this conversation.', 'error');
            return;
        }
        // Mark in-progress BEFORE the (blocking) POST so the chat renders the
        // synthetic compaction bubble and suppresses the empty assistant
        // placeholder while compaction runs (AC-02).
        compactingRef.current = true;
        setCompacting?.(true, customInstructions);
        try {
            const result = await chatRpc(compactClient ?? getMessageClient()).compactChat({
                chatId: pid,
                instructions: customInstructions?.trim() ?? '',
            });
            if (activeCompactionOwner.current !== compactingRef) return;
            if (result.state === CompactState.QUEUED || result.state === CompactState.RUNNING) {
                notifyCompact?.(result.state === CompactState.QUEUED ? 'Compaction queued.' : 'Compaction already running.', 'success');
                await refreshConversation(pid);
                return;
            }
            const removed = result.messagesRemoved;
            const freed = Number(result.tokensRemoved);
            notifyCompact?.(
                `Context compacted — removed ${removed} message${removed === 1 ? '' : 's'}, freed ~${freed} tokens`,
                'success',
            );
            // Pull in the server-appended display-only result turn so it shows
            // without a reload. Best-effort: a refresh failure must not mask the
            // successful compaction.
            try {
                await refreshConversation(pid);
            } catch {
                // ignore — the turn is persisted and will appear on next load
            }
        } catch (err: any) {
            if (activeCompactionOwner.current === compactingRef) notifyCompact?.(getSpaCocClientErrorMessage(err, 'Failed to compact the conversation.'), 'error');
        } finally {
            // Clear the in-progress state on both paths. On success the refresh
            // above has already landed the persisted result turn, so there is no
            // gap where neither the bubble nor the result turn is visible.
            compactingRef.current = false;
            if (activeCompactionOwner.current === compactingRef) setCompacting?.(false);
        }
    }, [workspaceId, scopedOwner, messageOwnerWorkspaceId, compactClient, compactingRef, getMessageClient, notifyCompact, refreshConversation, setCompacting]);

    const compactNow = useCallback(async () => {
        if (!processId || inputDisabled || sending || isActiveGeneration || compactDisabled || compactingRef.current) return;
        await compactConversation(processId, undefined);
    }, [processId, inputDisabled, sending, isActiveGeneration, compactDisabled, compactConversation]);

    const onMessageSentRef = useRef(onMessageSent);
    onMessageSentRef.current = onMessageSent;
    const sendFollowUp = useCallback(async (overrideContent?: string, deliveryMode: DeliveryMode = 'enqueue', options: SendFollowUpOptions = {}) => {
        const rejectSend = (message: string) => {
            setError(message);
            if (options.throwOnError) throw new Error(message);
        };
        const includeComposerContext = options.includeComposerContext !== false;
        const annotationSnapshot = options.browserAnnotationSnapshot
            ?? (includeComposerContext ? getBrowserAnnotationChips(browserAnnotationOwner) : []);
        if (annotationSnapshot.some(chip => !browserAnnotationOwner || !sameChatOwner(chip.owner, browserAnnotationOwner))) {
            rejectSend('The annotation belongs to another chat.');
            return;
        }
        const requestedProvider = options.providerOverride ?? providerOverride;
        const messageMode = options.modeOverride ?? selectedMode;
        const userText = (overrideContent ?? followUpInputRef.current).trim();
        const pastedContent = includeComposerContext ? (getPastedContent?.() ?? null) : null;
        const contextItems = includeComposerContext ? (getAttachedContext?.() ?? []) : [];
        const sessionContextSendError = validateSessionContextAttachmentsForSend({
            activeWorkspaceId: workspaceId,
            activeRoutingRef: commitContextOwner,
            currentProcessId: processId,
            items: contextItems,
            canRetrieveConversations: conversationRetrievalAvailable,
        });
        if (sessionContextSendError) {
            rejectSend(sessionContextSendError);
            return;
        }
        // A second `/compact` is dropped (draft kept) while one is in flight (AC-02);
        // normal follow-ups continue and the server queues them.
        if (!processId || inputDisabled || (sending && !isActiveGeneration)
            || (compactingRef.current && slashCommands.parseAndExtract(userText).metaCommands?.includes('compact'))) {
            if (options.throwOnError) throw new Error('Sending is unavailable in the open chat.');
            return;
        }
        const contextPrefix = formatAttachedContext(contextItems);
        const messageClient = getMessageClient();
        const baseContent = pastedContent
            ? (userText ? userText + '\n\n' + pastedContent : pastedContent)
            : userText;
        const annotationContext = formatBrowserAnnotationChips(annotationSnapshot);
        const composerContent = contextPrefix + baseContent;
        const rawContent = [composerContent, annotationContext].filter(Boolean).join('\n\n');
        const acknowledgeAnnotations = () => {
            void acknowledgeBrowserAnnotationChips(annotationSnapshot).catch(error => {
                if (activeSendScope.current === sendScope) {
                    setError(getSpaCocClientErrorMessage(error, 'Message sent, but could not remove annotation pins.'));
                }
            });
        };
        if (!processId || inputDisabled) return;
        if (!scopedOwner && !hydratedMessageClient && resolveCloneRoute(workspaceId).kind === 'unresolved-remote') {
            rejectSend('The owning server is unavailable. Reconnect it before sending this message.');
            return;
        }
        const owner = messageOwnerWorkspaceId ?? workspaceId;
        const owningWorkspaceId = typeof owner === 'string'
            ? parseRemoteCloneKey(owner)?.workspaceId ?? owner : undefined;
        const ownerQuery = owningWorkspaceId ? { workspace: owningWorkspaceId } : undefined;
        if (sending && !isActiveGeneration) return;
        // While a compaction is in flight, follow-ups still go to the server,
        // which queues them behind the compaction boundary in send order.
        const compactionInFlight = compactingRef.current || !!compactionPending;

        // ── /compact meta-command branch ──
        // `/compact` is a client-side action (like `/model`), not a message.
        // Compaction shrinks the model context used on the next turn; CoC's
        // displayed transcript is NOT rewritten — the result is surfaced as a
        // transient toast (see compactConversation). The text after the
        // `/compact` token becomes customInstructions (empty when none typed).
        const compactParse = slashCommands.parseAndExtract(userText);
        // Optional chaining guards against a parseAndExtract that omits
        // metaCommands (the real hook always returns it; test stubs may not).
        // ── Copilot extension slash command branch ──
        // `/name args` that no meta-command or skill claims may be a command an
        // extension registered with joinSession; the server runs it like the
        // Copilot CLI does (never as a model turn) or reports it unhandled.
        const extensionCommand = /^\/([A-Za-z0-9_.:-]{1,64})(?:\s+([\s\S]*))?$/.exec(userText.trim());
        const commandClient = extensionCommand ? getMessageClient() : undefined;
        if (extensionCommand && commandClient && !compactParse.metaCommands?.length && !compactParse.skills?.length
            && !pastedContent && contextItems.length === 0 && images.length === 0 && !annotationContext) {
            setSending(true);
            try {
                // `handled` is false when no extension of the chat registers the command.
                const { handled } = await createRpcClient(ChatService, rpcTargetOf(commandClient))
                    .runCommand({ chatId: processId, name: extensionCommand[1], args: extensionCommand[2]?.trim() ?? '' });
                if (handled) {
                    setError(null);
                    slashCommands.dismissMenu();
                    if (includeComposerContext) {
                        setFollowUpInput('');
                        clearDraft(draftKey);
                    }
                    return;
                }
            } catch (err) {
                // No such chat or command support on the server: send the text as a message.
                if (!(err instanceof ConnectError && (err.code === Code.NotFound || err.code === Code.Unimplemented))) {
                    setError(recordErrorMessage(err, 'The extension command failed.'));
                    return;
                }
            } finally {
                setSending(false);
            }
        }

        if (compactParse.metaCommands?.includes('compact')) {
            setSuggestions([]);
            if (includeComposerContext) {
                setFollowUpInput('');
                clearDraft(draftKey);
            }
            slashCommands.dismissMenu();
            setError(null);
            await compactConversation(processId, compactParse.prompt || undefined);
            return;
        }

        // ── Ralph promotion branch ──
        // When the follow-up mode pill is set to Ralph, "Send" promotes the
        // current ask-mode chat into a Ralph session via the dedicated endpoint
        // instead of enqueueing a normal follow-up. The user's typed text (if
        // any) is forwarded as `extraGuidance` to focus the synthesis prompt.
        // Empty input is fine — the synthesis prompt stands on its own.
        if (messageMode === 'ralph') {
            if (archivedChatIds.has(taskId)) unarchiveChat(taskId);
            setSuggestions([]);
            setFollowUpInput('');
            clearDraft(draftKey);
            slashCommands.dismissMenu();
            setError(null);
            setSending(true);
            try {
                // Route the write to the chat's clone (AC-07): a remote clone's
                // promotion hits its own server, never the local one.
                await promoteToRalph(getMessageClient(), processId, {
                    workspaceId,
                    extraGuidance: userText || undefined,
                });
                lastFailedMessageRef.current = '';
                clearImages();
                clearPaste();
                clearAttachedContext?.();
                onPromotedToRalph?.();
                // The synthesis turn streams into the same conversation via
                // SSE; refresh once so the new turn shows up promptly even if
                // the SSE subscription is still being (re)established.
                void refreshConversation(processId);
            } catch (err: any) {
                if (err instanceof CocApiError && err.status === 410) {
                    setSessionExpired(true);
                    setError('Session expired.');
                } else {
                    setError(getSpaCocClientErrorMessage(err, 'Failed to promote chat to Ralph.'));
                }
                lastFailedMessageRef.current = userText;
                if (userText) setFollowUpInput(userText);
            } finally {
                setSending(false);
            }
            return;
        }

        if (!rawContent) return;

        if (archivedChatIds.has(taskId)) {
            unarchiveChat(taskId);
        }

        const { skills: extractedSkills } = slashCommands.parseAndExtract(composerContent);
        let messageRequest: FollowUpMessageRequest;
        try {
            messageRequest = buildMessageRequest(rawContent, deliveryMode, extractedSkills, options);
            const annotationAttachments = buildBrowserAnnotationAttachments(annotationSnapshot,
                Math.max(messageRequest.attachments?.length ?? 0, messageRequest.images?.length ?? 0));
            if (annotationAttachments.length) {
                messageRequest = { ...messageRequest,
                    attachments: [...(messageRequest.attachments ?? []), ...annotationAttachments],
                    images: [...(messageRequest.images ?? []), ...annotationAttachments.map(image => image.dataUrl)],
                };
            }
        } catch (error) {
            rejectSend(getSpaCocClientErrorMessage(error, 'Could not attach browser annotation screenshots.'));
            return;
        }

        const identity = JSON.stringify([rawContent, messageRequest.images, messageRequest.attachments]);
        if (sendScope.pending.has(identity)) {
            if (options.throwOnError) throw new Error('This message is still awaiting confirmation.');
            return;
        }
        const composerAttachments = includeComposerContext ? getComposerAttachments?.() : undefined;
        const recoveryText = composerAttachments ? userText : rawContent;
        const pendingId = savePendingSend(draftKey, rawContent);
        sendScope.pending.set(identity, { text: rawContent, slow: false, id: pendingId, restored: false });
        if (includeComposerContext) {
            followUpInputRef.current = '';
            setFollowUpInput('');
            clearDraft(draftKey);
            clearImages();
            clearPaste();
            clearAttachedContext?.();
        }
        const updatePendingNotice = () => {
            const slow = [...sendScope.pending.values()].find(item => item.slow);
            if (activeSendScope.current === sendScope && !sendScope.abort.signal.aborted) {
                setPendingSend(slow ? { scope: sendScope, text: slow.text, slow: true } : null);
            }
        };
        setSuggestions([]);
        slashCommands.dismissMenu();
        setError(null);
        onMessageSentRef.current?.();
        lastFailedMessageRef.current = '';

        const sendRequest = async () => {
            // Everything that goes into the request counts; the optimistic id is new per attempt.
            const { optimisticId: _optimisticId, ...stable } = messageRequest as Record<string, unknown>;
            const signature = JSON.stringify([processId, ownerQuery ?? null, stable]);
            const failedKey = failedSendKeyRef.current;
            const idempotencyKey = failedKey?.signature === signature
                ? failedKey.key : `send-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            if (failedKey?.signature !== signature) failedSendKeyRef.current = null;
            try {
                const response = await observeChatRequest(chatMessages(messageClient).sendMessage(processId, messageRequest, { ...ownerQuery, idempotencyKey }), () => {
                    const item = sendScope.pending.get(identity);
                    if (item) item.slow = true;
                    updatePendingNotice();
                }, sendScope.abort.signal);
                removePendingSend(pendingId);
                failedSendKeyRef.current = null;
                return response;
            } catch (error) {
                failedSendKeyRef.current = { signature, key: idempotencyKey };
                if (activeSendScope.current === sendScope && !sendScope.abort.signal.aborted && !sendScope.pending.get(identity)?.restored) {
                    if (includeComposerContext) {
                        const next = [followUpInputRef.current, recoveryText].filter(Boolean).join('\n\n');
                        followUpInputRef.current = next;
                        setFollowUpInput(next);
                        if (composerAttachments) restoreComposerAttachments?.(composerAttachments);
                        setDraft(draftKey, next, selectedMode);
                    }
                    removePendingSend(pendingId);
                } else if (!sendScope.pending.get(identity)?.restored) {
                    if (composerAttachments) keepPendingAttachments(draftKey, composerAttachments);
                    releasePendingSend(pendingId, recoveryText);
                }
                throw error;
            } finally {
                sendScope.pending.delete(identity);
                updatePendingNotice();
            }
        };

        // ── While AI is running or compacting: route through /message, let server decide ──
        if (isActiveGeneration || compactionInFlight) {
            // Immediate steer: add an optimistic user turn so it appears right
            // away. The response says what really happened: `queued` means the
            // server buffered it, so the queued entry shows it instead. A
            // compaction cannot be steered, so those sends always queue.
            const optimisticId = deliveryMode === 'immediate' && !compactionInFlight ? `steer-${Date.now()}-${Math.random().toString(36).slice(2)}` : undefined;
            const dropOptimisticTurn = () => setTurnsAndRef(prev => prev.filter(t => t.optimisticId !== optimisticId || t.steered));
            if (optimisticId) {
                messageRequest = { ...messageRequest, optimisticId };
                const timestamp = new Date().toISOString();
                setTurnsAndRef(prev => {
                    const nextIdx = Math.max(0, ...prev.map(t => t.turnIndex ?? -1)) + 1;
                    return [
                        ...prev,
                        { role: 'user' as const, content: rawContent, timestamp, timeline: [], turnIndex: nextIdx, optimisticId, ...(modelOverride ? { model: modelOverride } : {}) },
                    ];
                });
            }
            // Both immediate and enqueue: fire POST to /message and let the
            // server steer, buffer, or enqueue as appropriate.  No local
            // pending queue entry — the server is the source of truth.
            // Routed to the chat's clone (AC-07).
            try {
                const response = await sendRequest();
                if (activeSendScope.current !== sendScope || sendScope.abort.signal.aborted) return;
                if (optimisticId && response?.delivery === 'queued') {
                    dropOptimisticTurn();
                    notify?.("Couldn't steer — queued for after this turn.", 'info');
                } else if (optimisticId && response?.delivery === 'steered') {
                    setTurnsAndRef(prev => reconcileSteering(prev, {
                        ...response,
                        turnIndex: typeof response.turnIndex === 'number' ? response.turnIndex
                            : prev.find(turn => turn.optimisticId === optimisticId)?.turnIndex ?? -1,
                        optimisticId,
                    }));
                }
            } catch (error) {
                if (activeSendScope.current !== sendScope || sendScope.abort.signal.aborted) return;
                if (optimisticId) dropOptimisticTurn();
                setError(getSpaCocClientErrorMessage(error, 'Failed to send follow-up message.'));
                lastFailedMessageRef.current = rawContent;
                if (options.throwOnError) throw error;
                return;
            }

            lastFailedMessageRef.current = '';
            acknowledgeAnnotations();
            // No live stream shows the server-queued entry in a chat that was
            // idle before compaction; load it (and the running status) now.
            if (!isActiveGeneration) void refreshConversation(processId);
            return;
        }

        // ── AI is idle: start a new streaming follow-up ──
        setSending(true);
        queueDispatch({ type: 'SET_FOLLOW_UP_STREAMING', value: true, turnIndex: null });

        const timestamp = new Date().toISOString();
        const pasteExternalized = rawContent.length > CLIENT_PASTE_THRESHOLD || undefined;
        setTurnsAndRef(prev => {
            const nextIdx = Math.max(0, ...prev.map(t => t.turnIndex ?? -1)) + 1;
            const provider = requestedProvider ?? activeProvider;
            const providerAttribution = provider ? { provider } : {};
            return [
                ...prev,
                { role: 'user' as const, content: rawContent, timestamp, timeline: [], turnIndex: nextIdx, pasteExternalized, ...providerAttribution, ...(modelOverride ? { model: modelOverride } : {}) },
                { role: 'assistant' as const, content: '', timestamp, streaming: true, timeline: [], turnIndex: nextIdx + 1, ...providerAttribution },
            ];
        });

        try {
            // Idle chat: start the streaming follow-up against the chat's clone (AC-07).
            await sendRequest();
            if (activeSendScope.current !== sendScope || sendScope.abort.signal.aborted) return;

            lastFailedMessageRef.current = '';
            setTask((prev: any) => prev ? { ...prev, status: 'running' } : prev);
            acknowledgeAnnotations();
            if (options.waitForCompletion !== false) await waitForSendCompletion(processId);
        } catch (err: any) {
            if (activeSendScope.current !== sendScope || sendScope.abort.signal.aborted) return;
            if (err instanceof CocApiError && err.status === 410) {
                setSessionExpired(true);
                setError('Session expired.');
            } else {
                setError(getSpaCocClientErrorMessage(err, 'Failed to send follow-up message.'));
            }
            lastFailedMessageRef.current = rawContent;
            removeStreamingPlaceholder();
            if (options.throwOnError) throw err;
        } finally {
            if (activeSendScope.current === sendScope && !sendScope.abort.signal.aborted) {
                setSending(false);
                queueDispatch({ type: 'SET_FOLLOW_UP_STREAMING', value: false, turnIndex: null });
                void refreshConversation(processId);
            }
        }
    }, [processId, taskId, draftKey, inputDisabled, sending, isActiveGeneration, selectedMode, images, archivedChatIds, unarchiveChat, modelOverride, providerOverride, activeProvider, buildMessageRequest, conversationRetrievalAvailable, workspaceId, messageOwnerWorkspaceId, commitContextOwner, compactConversation, compactionPending, scopedOwner, getMessageClient, sendScope, browserAnnotationOwner, getComposerAttachments, restoreComposerAttachments]); // eslint-disable-line react-hooks/exhaustive-deps

    return { sendFollowUp, compactNow, closeFollowUpStream, onSendComplete,
        onQueuedMessagesRestored: messages => {
            for (const item of sendScope.pending.values()) {
                if (messages.some(text => text.trim() === item.text.trim())) {
                    item.restored = true;
                    removePendingSend(item.id);
                }
            }
        },
        pendingSend: pendingSend?.scope === sendScope ? pendingSend : null };
}
