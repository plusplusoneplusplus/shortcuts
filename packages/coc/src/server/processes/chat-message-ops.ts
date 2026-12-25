/**
 * Sending a follow-up message and retargeting a Notes chat: the ops behind
 * ChatService.SendMessage and UpdateChat mask "note". Failures are
 * {@link APIError}s carrying the HTTP-style status and error code ChatService
 * maps onto its ConnectErrors.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Attachment } from '../../agents';
import type { AIProcess, ChatRelaySource } from '@plusplusoneplusplus/forge';
import { DEFAULT_CHAT_STYLE, pasteThreshold, processMessageAttachments, type ChatStyle } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-native';
import { prepareWorkspaceForSend } from './prepare-send-workspace';
import { APIError, badRequest, missingFields, notFound } from '../errors';
import { prependSelectedSkillsDirective } from '../executors/prompt-builder';
import { recordedChatStyle } from '../executors/chat-style-prompt';
import { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '../executors/chat-mode-directive';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import { normalizeChatModeOrDefault, type ChatProvider } from '../tasks/task-types';
import {
    ProcessMessageDeliveryService, emitDeliveryEvents,
    normalizeFollowUpInput,
    isIdleForProviderSwitch,
    FollowUpDeliveryError,
    FollowUpModeTransitionError,
    ProviderSwitchRequiresIdleError,
    type FollowUpMessageInput,
} from './process-message-delivery-service';
import type { ApiRouteContext } from '../routes/api-shared';
import { normalizeRelativeNotePath, noteSectionPath } from '@plusplusoneplusplus/coc-native';
import { getNotesRoot } from '../notes/notes-paths';
import { readActiveProviderSession } from './active-provider-session';
import { recordProviderSwitchServerTelemetry, type ProviderSwitchFailureReason } from '../provider-switch-telemetry';
import { resolveProcess } from './chat-read-ops';
import { readEffectiveDisabledLlmTools } from '../preferences-handler';

export type ChatMessageOpsContext = Pick<ApiRouteContext, 'store' | 'bridge' | 'dataDir' | 'getLiveFeatureFlags' | 'prepareChatWorkspace'>;

/** How an accepted follow-up was delivered. */
export interface ChatMessageDelivery {
    processId: string;
    turnIndex: number;
    delivery: 'steered' | 'queued';
    boundary?: unknown;
    userTurn?: unknown;
    pasteExternalized?: true;
}

export function createChatMessageOps(ctx: ChatMessageOpsContext) {
    const { store, bridge, dataDir } = ctx;

    // Retarget a Notes chat at a different note (UpdateChat mask "note").
    //
    // The note a Notes chat operates on lives in two places: the enqueue payload
    // (`context.noteChat.notePath`, read once by NoteChatExecutor for the first
    // turn) and `metadata.notePath` (read by FollowUpExecutor for every later
    // turn). Only the second one decides which file turns 2..N snapshot and diff,
    // so moving a chat to a sibling note is exactly this write — without it a
    // chat that "moved" would keep attributing its edits to the original note.
    //
    // Deliberately its own op rather than a field on sendMessage: that op's
    // contract is "send text", and threading a retarget through it would
    // make the move implicit. This op can redirect where an agent writes,
    // so the path is validated hard before it lands.
    async function retargetNote(id: string, body: Record<string, any>, wsId?: string): Promise<{ notePath: string; noteTitle: string }> {
        const proc = await resolveProcess(store, id, wsId);
        if (!proc) {
            throw notFound('Process');
        }

        if (typeof body.notePath !== 'string' || body.notePath.length === 0) {
            throw missingFields(['notePath']);
        }

        // Rejects absolute paths, `..` traversal, and backslash spellings.
        const notePath = normalizeRelativeNotePath(body.notePath);
        if (!notePath) {
            throw badRequest('notePath must be a relative path inside the notes root');
        }

        const workspaceId = (proc.metadata?.workspaceId as string | undefined) ?? wsId;
        if (!workspaceId) {
            throw badRequest('Process has no workspace; cannot resolve a notes root');
        }

        // Defense in depth: normalization already rules out traversal, but
        // re-resolving against the real notes root catches anything platform
        // path handling would otherwise let through.
        const effectiveDataDir = dataDir ?? path.join(os.homedir(), '.coc');
        const notesRoot = path.resolve(getNotesRoot(effectiveDataDir, workspaceId));
        const resolved = path.resolve(notesRoot, notePath);
        if (resolved !== notesRoot && !resolved.startsWith(notesRoot + path.sep)) {
            throw badRequest('notePath escapes the notes root');
        }

        // A section-scoped chat may only roam inside the folder it is bound
        // to. The bound folder is the section of wherever the chat currently
        // points, which never leaves the section precisely because of this check.
        if (proc.metadata?.noteChatScope === 'per-section') {
            const current = normalizeRelativeNotePath(proc.metadata?.notePath);
            const boundSection = current ? noteSectionPath(current) : null;
            if (boundSection && noteSectionPath(notePath) !== boundSection) {
                throw badRequest(
                    `notePath is outside this chat's section (${boundSection})`,
                );
            }
        }

        const noteTitle = typeof body.noteTitle === 'string' && body.noteTitle.length > 0
            ? body.noteTitle
            : (notePath.split('/').pop() ?? notePath).replace(/\.md$/, '');

        await store.updateProcess(proc.id, {
            metadata: {
                type: proc.metadata?.type ?? 'chat',
                ...(proc.metadata ?? {}),
                notePath,
                noteTitle,
            },
        }, proc.metadata);

        return { notePath, noteTitle };
    }

    /** Whether `/browser` in a message gives a chat of this workspace a browser. */
    const allowsBrowser = (workspaceId: string): boolean => ctx.getLiveFeatureFlags?.().browserControlEnabled === true
        && (!dataDir || !readEffectiveDisabledLlmTools(dataDir, workspaceId).includes('browser'));

    /** Log a message that asks for another provider, or why it failed. */
    function logProviderSwitch(proc: AIProcess, targetProvider: ChatProvider, failureReason?: ProviderSwitchFailureReason): void {
        recordProviderSwitchServerTelemetry({
            action: failureReason ? 'failed' : 'attempt',
            sourceProvider: readActiveProviderSession(proc).provider as ChatProvider,
            targetProvider,
            workspaceId: proc.metadata?.workspaceId as string | undefined,
            processId: proc.id,
            ...(failureReason ? { failureReason } : {}),
        });
    }

    /** Hand a checked message to its chat: to the running turn, behind it, or as the next one. */
    async function deliver(proc: AIProcess, input: FollowUpMessageInput): Promise<ChatMessageDelivery> {
        if (!bridge) {
            throw new APIError(501, 'Follow-up execution not available', 'NOT_IMPLEMENTED');
        }
        const switchTarget = input.provider !== readActiveProviderSession(proc).provider ? input.provider : undefined;
        const removeFiles = () => { if (input.imageTempDir) {fs.rmSync(input.imageTempDir, { recursive: true, force: true });} };
        const deliveryService = new ProcessMessageDeliveryService({ store, bridge });
        let result;
        try {
            result = await deliveryService.deliver(proc, input);
        } catch (err) {
            if (err instanceof FollowUpModeTransitionError) {
                removeFiles();
                throw new APIError(400, err.message, 'UNSUPPORTED_MODE_TRANSITION');
            }
            if (err instanceof ProviderSwitchRequiresIdleError) {
                removeFiles();
                if (switchTarget) {logProviderSwitch(proc, switchTarget, 'conversation-busy');}
                throw new APIError(409, err.message, 'PROVIDER_SWITCH_REQUIRES_IDLE');
            }
            if (err instanceof FollowUpDeliveryError) {
                if (switchTarget) {logProviderSwitch(proc, switchTarget, 'enqueue-failed');}
                throw new APIError(500, 'Failed to enqueue follow-up', 'ENQUEUE_FAILED');
            }
            throw err;
        }

        // Emit the delivery service's event intents exactly once, in order.
        emitDeliveryEvents(store, proc.id, result.events);

        globalThis.process.stderr.write(`[Process] message id=${proc.id} turnIndex=${result.turnIndex}\n`);

        return {
            processId: proc.id,
            turnIndex: result.turnIndex,
            delivery: result.path === 'steered' ? 'steered' : 'queued',
            ...(result.boundary ? { boundary: result.boundary } : {}),
            ...(result.userTurn ? { userTurn: result.userTurn } : {}),
            ...(result.pasteExternalized ? { pasteExternalized: true } : {}),
        };
    }

    /** What the message of a chat in `workspaceId` depends on, for coc-server. */
    function messageSettings(workspaceId: string): { chatStyle: ChatStyle; browser: boolean } {
        return {
            chatStyle: ctx.getLiveFeatureFlags?.().defaultChatStyle ?? DEFAULT_CHAT_STYLE,
            browser: allowsBrowser(workspaceId),
        };
    }

    /** Add a message coc-server sends to the chat's running turn, once per receipt; whether the turn took it. */
    async function steerOnce(id: string, workspaceId: string, receipt: string, content: string, relayFrom?: ChatRelaySource): Promise<boolean> {
        return !!bridge && new ProcessMessageDeliveryService({ store, bridge }).steerNoticeOnce(workspaceId, id, receipt, content, relayFrom ? { relayFrom } : {});
    }

    /** Bring back the sandbox of a chat that coc-server gives a message, or throw. */
    const prepareWorkspace = (workspaceId: string | undefined): Promise<void> => prepareWorkspaceForSend(ctx.prepareChatWorkspace, workspaceId);

    /** Deliver a message that coc-server checked and prepared (core `queue_ops/message.rs`). */
    async function deliverPrepared(id: string, workspaceId: string, input: FollowUpMessageInput): Promise<ChatMessageDelivery> {
        const proc = await resolveProcess(store, id, workspaceId, true);
        if (!proc) {
            throw notFound('Process');
        }
        if (input.provider && input.provider !== readActiveProviderSession(proc).provider) {
            logProviderSwitch(proc, input.provider);
        }
        await prepareWorkspaceForSend(ctx.prepareChatWorkspace, proc.metadata?.workspaceId as string | undefined);
        return deliver(proc, input);
    }

    // Send a follow-up message (SendMessage). coc-server has the same checks
    // and defaults in core `queue_ops/message.rs`: change both.
    async function sendMessage(requestedId: string, body: Record<string, any>, wsId?: string): Promise<ChatMessageDelivery> {
        let id = requestedId;
        const proc = await resolveProcess(store, id, wsId);
        if (!proc) {
            throw notFound('Process');
        }
        // Normalize: the resolved process ID may differ from the request ID
        // (e.g. forked processes use bare UUIDs, but client may send queue_ prefix)
        id = proc.id;

        // A message can be only images.
        const hasImages = Array.isArray(body.images) && body.images.length > 0;
        if (typeof body.content !== 'string' || (!body.content && !hasImages)) {
            throw missingFields(['content']);
        }

        const activeBinding = readActiveProviderSession(proc);
        const sessionProvider = activeBinding.provider as ChatProvider;
        const normalized = normalizeFollowUpInput(
            body,
            sessionProvider,
            ctx.getLiveFeatureFlags?.().defaultChatStyle,
        );
        if (!normalized.ok) {
            throw normalized.code
                ? new APIError(400, normalized.error, normalized.code)
                : badRequest(normalized.error);
        }
        const fields = normalized.value;
        if (body.modeBoundary === true && fields.mode === undefined) {
            throw badRequest('A follow-up mode must be ask or autopilot.');
        }

        if (fields.isProviderSwitch) {
            logProviderSwitch(proc, fields.requestedProvider!);
        }

        const stoppedChatResumeUnavailable = getStoppedChatResumeUnavailableMessage(proc);
        if (stoppedChatResumeUnavailable && !fields.isProviderSwitch) {
            throw new APIError(
                409,
                stoppedChatResumeUnavailable,
                'SESSION_NOT_RESUMABLE',
            );
        }

        const isCancelledResume = proc.status === 'cancelled';
        const resumeSessionId = isCancelledResume && !fields.isProviderSwitch
            ? activeBinding.sessionId
            : undefined;
        if (isCancelledResume && !fields.isProviderSwitch && !resumeSessionId) {
            throw new APIError(
                409,
                'Cannot continue this stopped chat because no SDK session was saved. Start a new chat manually.',
                'SESSION_NOT_RESUMABLE',
            );
        }

        if (!bridge) {
            throw new APIError(501, 'Follow-up execution not available', 'NOT_IMPLEMENTED');
        }

        // A chat whose sandbox was closed gets it back before the turn runs.
        await prepareWorkspaceForSend(ctx.prepareChatWorkspace, proc.metadata?.workspaceId as string | undefined);

        // Fast-path rejection before attachment processing. Delivery repeats
        // this check under process-scoped admission to close the idle race.
        if (fields.isProviderSwitch && !isIdleForProviderSwitch(
            proc,
            bridge.findTaskByProcessId?.(id)?.status,
        )) {
            logProviderSwitch(proc, fields.requestedProvider!, 'conversation-busy');
            throw new APIError(
                409,
                'Cannot switch providers while this conversation is busy. Wait for the current response to finish, then try again.',
                'PROVIDER_SWITCH_REQUIRES_IDLE',
            );
        }

        // Reject expired sessions before creating any uploaded attachment files.
        if (!fields.isProviderSwitch && !isCancelledResume && bridge && !(await bridge.isSessionAlive(id))) {
            throw new APIError(410, 'The AI session has ended. Please start a new task.', 'SESSION_EXPIRED');
        }

        // Process both new-style attachments and legacy images
        const hasFiles = [body.attachments, body.images].some(files => Array.isArray(files) && files.length > 0);
        const {
            sdkAttachments: processedAttachments = [],
            textContext = '',
            imageTempDir,
            validatedImages,
            fileAttachmentMeta,
        } = hasFiles ? processMessageAttachments(body, fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'))) : {};
        const attachments: Attachment[] | undefined = processedAttachments.length > 0 ? processedAttachments : undefined;
        // Retain reviewed demos in user history while the provider receives ordinary file-path context.
        const demoHistoryContext = fields.browserDemo ? processedAttachments
            .filter(attachment => attachment.type === 'file' && fileAttachmentMeta?.some(meta =>
                meta.category === 'text' && meta.name === attachment.displayName))
            .map(attachment => `\n\n## Reviewed browser demo: ${attachment.displayName}\n\n${fs.readFileSync(attachment.path, 'utf8')}`)
            .join('') : '';

        // Append text file contents to the message for AI context
        const messageContentWithContext = textContext
            ? (body.content as string) + textContext
            : undefined;

        if (fields.modelCoerced) {
            getLogger().warn(
                LogCategory.AI,
                `[Process] Dropping model '${fields.requestedModel}' for process ${id} because provider '${sessionProvider}' does not support it; using provider default.`,
            );
        }

        // Admission records the selector, not provider context. The executor
        // decides injection after any queued compaction and decorates the
        // accepted user turn with the exact block sent to the model.
        const followUpPreviousMode = normalizeChatModeOrDefault(proc.metadata?.mode);
        const followUpMode = await resolveFollowUpMode(store, id, fields.mode);
        const styleGateOpen = followUpMode !== 'ralph';
        const recordedStyle = recordedChatStyle(proc.metadata as Record<string, unknown> | undefined);
        // The recorded style is updated on every in-scope turn, including
        // the turns that inject nothing, so switching to Default is a real
        // state and not a gap. Only an actual change needs a write.
        let metadataUpdate = styleGateOpen && fields.chatStyle !== recordedStyle
            ? {
                type: proc.metadata?.type ?? 'chat',
                ...(proc.metadata ?? {}),
                chatStyle: fields.chatStyle,
            }
            : undefined;
        if (/(?:^|\s)\/browser(?=\s|$)/i.test(body.content)
            && typeof proc.metadata?.workspaceId === 'string' && allowsBrowser(proc.metadata.workspaceId)) {
            metadataUpdate = { ...proc.metadata,
                ...metadataUpdate, browserMode: true } as typeof metadataUpdate;
        }
        if (fields.timeZone && fields.timeZone !== proc.metadata?.timeZone) {
            metadataUpdate = { type: proc.metadata?.type ?? 'chat', ...proc.metadata, ...metadataUpdate, timeZone: fields.timeZone } as typeof metadataUpdate;
        }
        // Pass content through as-is — /skill tokens are kept in the prompt
        // so the AI SDK receives the full user intent (e.g. "/impl fix the bug").
        const messageContent = body.content as string;
        // Every follow-up routes through FollowUpExecutor, which sends the
        // mode directive only on the turns where the model provably lacks
        // it. The executor adds any style block outside this display prefix.
        // Resolved through the shared resolver so this path honours the
        // same rules as the programmatic enqueuers.
        const displayContent = prependSelectedSkillsDirective(
            prependChatModeDirective(
                body.content as string,
                buildFollowUpChatModeDisplayBlock({
                    mode: followUpMode,
                    previousMode: followUpPreviousMode,
                    process: proc,
                }),
            ),
            fields.selectedSkillNames,
        ) + (fields.browserDemo ? demoHistoryContext : textContext);
        // Measured against what the user actually typed — the style block is
        // server-injected and must not tip a message over the paste threshold.
        const isPasteExternalized = (body.content as string).length > pasteThreshold();

        const deliveryInput: FollowUpMessageInput = {
            content: messageContent,
            displayContent,
            ...(messageContentWithContext ? { contentWithContext: messageContentWithContext } : {}),
            ...(styleGateOpen ? { chatStyle: fields.chatStyle } : {}),
            ...(fields.browserDemo ? { browserDemo: fields.browserDemo } : {}),
            ...(attachments ? { attachments } : {}),
            ...(validatedImages ? { images: validatedImages } : {}),
            ...(imageTempDir ? { imageTempDir } : {}),
            ...(fileAttachmentMeta ? { fileAttachmentMeta } : {}),
            ...(fields.selectedSkillNames ? { selectedSkillNames: fields.selectedSkillNames } : {}),
            // Always populated — FollowUpExecutor treats a missing mode as
            // an enqueue-site bug.
            mode: body.modeBoundary === true ? fields.mode : followUpMode,
            ...(body.modeBoundary === true ? { modeBoundary: true } : {}),
            ...(fields.model ? { model: fields.model } : {}),
            ...(fields.effort ? { effort: fields.effort } : {}),
            deliveryMode: fields.deliveryMode,
            ...(resumeSessionId ? { resumeSessionId } : {}),
            ...(fields.optimisticId !== undefined ? { optimisticId: fields.optimisticId } : {}),
            pasteExternalized: isPasteExternalized,
            ...(metadataUpdate ? { metadataUpdate, metadataMadeFrom: proc.metadata } : {}),
            // Resolved once, here. Every delivery path carries this value
            // with the message, so a metadata change after acceptance
            // cannot retarget a queued or buffered follow-up.
            provider: fields.requestedProvider ?? sessionProvider,
        };

        return deliver(proc, deliveryInput);
    }

    return { retargetNote, sendMessage, messageSettings, steerOnce, prepareWorkspace, deliverPrepared };
}

export type ChatMessageOps = ReturnType<typeof createChatMessageOps>;
