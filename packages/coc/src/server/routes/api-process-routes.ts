/**
 * Process CRUD, SSE streaming, conversation output, children, cancel, follow-up message,
 * and aggregate stats.
 * Extracted from `api-handler.ts` to keep each route module focused on one domain.
 */

import * as url from 'url';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
    ProcessStore,
    AIProcess,
    AIProcessStatus,
    CreateTaskInput,
    PendingMessage,
} from '@plusplusoneplusplus/forge';
import type { Attachment } from '@plusplusoneplusplus/coc-agent-sdk';
import { deserializeProcess, PASTE_THRESHOLD, isQueueProcessId } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { Route } from '../types';
import {
    sendJSON, parseBody, parseQueryParams, parseIncludeFields,
} from '../core/api-handler';
import type { QueueExecutorBridge } from '../core/api-handler';
import { handleAPIError, missingFields, notFound, badRequest, internalError, APIError } from '../errors';
import { handleProcessStream, emitPendingMessageAdded } from '../streaming/sse-handler';
import { saveImagesToTempFiles, isImageDataUrl } from '../core/image-utils';
import { processMessageAttachments } from '../core/attachment-utils';
import { parseBodyOrReject } from '../shared/handler-utils';
import { prependSelectedSkillsDirective } from '../executors/prompt-builder';
import { recordedChatStyle } from '../executors/chat-style-prompt';
import { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '../executors/chat-mode-directive';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import {
    normalizeChatMode,
    normalizeChatModeOrDefault,
    resolveChatProvider,
} from '../tasks/task-types';
import { getStoppedChatResumeUnavailableMessage } from '@plusplusoneplusplus/coc-client';
import type { ChatProvider } from '../tasks/task-types';
import {
    ProcessMessageDeliveryService, emitDeliveryEvents,
    normalizeFollowUpInput,
    isIdleForProviderSwitch,
    FollowUpDeliveryError,
    ProviderSwitchRequiresIdleError,
} from '../processes/process-message-delivery-service';
import type { FollowUpMessageInput } from '../processes/process-message-delivery-service';
import type { ApiRouteContext } from './api-shared';
import { createRoute, asString } from './route-utils';
import { normalizeRelativeNotePath, noteSectionPath } from '../notes/note-chat-bindings-handler';
import { getNotesRoot } from '../notes/notes-paths';
import { readActiveProviderSession } from '../processes/active-provider-session';
import { recordProviderSwitchServerTelemetry } from '../provider-switch-telemetry';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { pendingMessageTask } from '../processes/queued-pending-message';
import { parseChatHistoryQuery, readChatHistory } from '../processes/chat-history-read-model';
import { createChatReadOps, resolveProcess } from '../processes/chat-read-ops';
import { readEffectiveDisabledLlmTools } from '../preferences-handler';
import { resolveChatEnvironmentVariables } from '../environments/chat-environment';

/** Valid AIProcessStatus values for validation. */
const VALID_STATUSES: Set<string> = new Set(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function registerApiProcessRoutes(ctx: ApiRouteContext): void {
    const { routes, store, bridge, dataDir, getWsServer } = ctx;
    const reads = createChatReadOps({
        store, bridge, dataDir, botControlEnabled: () => ctx.getLiveFeatureFlags?.().botManagedConversationsEnabled === true,
    });
    const projectProcess = reads.project;


    // GET /api/processes/summaries — Lightweight index-only process list (no file I/O per process)
    routes.push(createRoute({
        method: 'GET',
        pattern: '/api/processes/summaries',
        handler: async ({ req }) => reads.summaries(parseQueryParams(req.url || '/')),
    }));

    // GET /api/processes — List processes with filtering + pagination
    routes.push(createRoute({
        method: 'GET',
        pattern: '/api/processes',
        handler: async ({ req, res }) => {
            const parsed = url.parse(req.url || '/', true);
            const sdkSessionId = typeof parsed.query.sdkSessionId === 'string' ? parsed.query.sdkSessionId : '';

            if (sdkSessionId) {
                const match = 'getProcessBySdkSessionId' in store
                    ? (store as any).getProcessBySdkSessionId(sdkSessionId) as AIProcess | undefined
                    : (await store.getAllProcesses()).find(p => p.sdkSessionId === sdkSessionId);
                if (!match) {
                    return void handleAPIError(res, notFound('Process with sdkSessionId: ' + sdkSessionId));
                }
                const workspaceId = parseQueryParams(req.url || '/').workspaceId;
                if (workspaceId && match.metadata?.workspaceId !== workspaceId) {
                    return void handleAPIError(res, notFound('Process'));
                }
                return { process: projectProcess(match) };
            }

            return reads.list(parseQueryParams(req.url || '/'));
        },
    }));

    // DELETE /api/processes — Bulk-clear processes by status
    routes.push(createRoute({
        method: 'DELETE',
        pattern: '/api/processes',
        handler: async ({ req, res }) => {
            const parsed = url.parse(req.url || '/', true);
            const statusParam = parsed.query.status;

            if (typeof statusParam !== 'string' || !statusParam) {
                return void handleAPIError(res, badRequest('Query parameter "status" is required for bulk delete'));
            }

            const statuses = statusParam
                .split(',')
                .map(s => s.trim())
                .filter(s => VALID_STATUSES.has(s)) as AIProcessStatus[];

            if (statuses.length === 0) {
                return void handleAPIError(res, badRequest('No valid status values provided'));
            }

            const removed = await store.clearProcesses({ status: statuses });
            return { removed };
        },
    }));

    // POST /api/processes — Create a new process
    routes.push(createRoute({
        statusCode: 201,
        method: 'POST',
        pattern: '/api/processes',
        handler: async ({ req, res }) => {
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if ('botControl' in body || (isRecord(body.metadata) && 'botControl' in body.metadata)) {
                return void handleAPIError(res, badRequest('Bot control is managed by integration bindings'));
            }

            if (!body.id || !body.promptPreview || !body.status || !body.startTime) {
                return void handleAPIError(res, missingFields(['id', 'promptPreview', 'status', 'startTime']));
            }

            const proc: AIProcess = deserializeProcess({
                id: body.id,
                type: body.type,
                promptPreview: body.promptPreview,
                fullPrompt: body.fullPrompt || '',
                status: body.status,
                startTime: body.startTime,
                endTime: body.endTime,
                error: body.error,
                result: body.result,
                resultFilePath: body.resultFilePath,
                rawStdoutFilePath: body.rawStdoutFilePath,
                metadata: body.metadata,
                groupMetadata: body.groupMetadata,
                structuredResult: body.structuredResult,
                parentProcessId: body.parentProcessId,
                sdkSessionId: body.sdkSessionId,
                backend: body.backend,
                workingDirectory: body.workingDirectory,
            });

            if (body.workspaceId) {
                proc.metadata = {
                    type: proc.metadata?.type ?? proc.type ?? 'unknown',
                    ...proc.metadata,
                    workspaceId: body.workspaceId,
                };
            }

            await store.addProcess(proc);
            return projectProcess(proc);
        },
    }));

    // GET /api/processes/search — Full-text search across conversations
    // Registered before :id regex patterns to avoid "search" matching as a process ID.
    routes.push(createRoute({
        method: 'GET',
        pattern: '/api/processes/search',
        handler: async ({ req, res }) => {
            const parsed = url.parse(req.url || '/', true);
            const q = typeof parsed.query.q === 'string' ? parsed.query.q : '';
            const result = await reads.search(q, parseQueryParams(req.url || '/'));
            return result.query ? result : { results: [], total: 0, query: '' };
        },
    }));

    // GET /api/processes/:id/stream — SSE stream for real-time output
    routes.push({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/stream$/,
        handler: async (req, res, match) => {
            let id = decodeURIComponent(match![1]);
            // Resolve queue_ prefix mismatch for forked processes
            const workspaceId = parseQueryParams(req.url || '/').workspaceId;
            const resolved = (await readChatHistory(store, id, workspaceId))?.process;
            if (resolved) id = resolved.id;
            return handleProcessStream(req, res, id, store, undefined, undefined,
                () => ctx.getLiveFeatureFlags?.().botManagedConversationsEnabled === true);
        },
    });

    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/turns$/,
        handler: async ({ req, res, match }) => {
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            const options = parseChatHistoryQuery(query);
            const page = await reads.turns(decodeURIComponent(match[1]), parseQueryParams(req.url || '/').workspaceId, options);
            if (!page) return void handleAPIError(res, notFound('Process'));
            return page;
        },
    }));

    // GET /api/processes/:id — Single process detail
    // By default, children are NOT embedded (saves an extra SQL query on a hot
    // path that is overwhelmingly used for chat sessions without children).
    // Opt back in with `?include=children`.
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)$/,
        handler: async ({ req, res, match }) => {
            const filter = parseQueryParams(req.url || '/');
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            const preview = query.get('preview') === 'true';
            const detail = await reads.get(decodeURIComponent(match[1]), {
                workspaceId: filter.workspaceId,
                exclude: filter.exclude,
                includeChildren: parseIncludeFields(req.url || '/').has('children'),
                history: !preview && query.has('turnsLimit') ? parseChatHistoryQuery(query, true) : undefined,
                preview,
            });
            if (!detail) return void handleAPIError(res, notFound('Process'));
            return detail;
        },
    }));

    // PATCH /api/processes/:id — Raw field writes (status, result, error, endTime,
    // structuredResult, sdkSessionId, conversationTurns) for imports and test seeding.
    routes.push(createRoute({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const initial = await resolveProcess(store, id, wsId);
            if (!initial) {
                return void handleAPIError(res, notFound('Process'));
            }

            return processOperationAdmission.runExclusive(initial.id, async () => {
            const existing = await resolveProcess(store, initial.id, wsId);
            if (!existing) return void handleAPIError(res, notFound('Process'));
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            // Titles and metadata change through ChatService.UpdateChat.
            if (body.customTitle !== undefined || body.metadata !== undefined || body.metadataPatch !== undefined || 'botControl' in body) {
                return void handleAPIError(res, badRequest('customTitle and metadata change through ChatService.UpdateChat'));
            }

            const updates: Partial<AIProcess> = {};
            if (body.status !== undefined) { updates.status = body.status; }
            if (body.result !== undefined) { updates.result = body.result; }
            if (body.error !== undefined) { updates.error = body.error; }
            if (body.endTime !== undefined) { updates.endTime = new Date(body.endTime); }
            if (body.structuredResult !== undefined) { updates.structuredResult = body.structuredResult; }
            if (body.sdkSessionId !== undefined) { updates.sdkSessionId = body.sdkSessionId; }
            if (body.conversationTurns !== undefined) { updates.conversationTurns = body.conversationTurns; }
            await store.updateProcess(existing.id, updates);

            const updated = await store.getProcess(existing.id, wsId);
            return { process: updated ? projectProcess(updated) : undefined };
            });
        },
    }));

    // POST /api/processes/:id/note — Retarget a Notes chat at a different note
    //
    // The note a Notes chat operates on lives in two places: the enqueue payload
    // (`context.noteChat.notePath`, read once by NoteChatExecutor for the first
    // turn) and `metadata.notePath` (read by FollowUpExecutor for every later
    // turn). Only the second one decides which file turns 2..N snapshot and diff,
    // so moving a chat to a sibling note is exactly this write — without it a
    // chat that "moved" would keep attributing its edits to the original note.
    //
    // Deliberately its own endpoint rather than a field on `.../message`: that
    // route's contract is "send text", and threading a retarget through it would
    // make the move implicit. This endpoint can redirect where an agent writes,
    // so the path is validated hard before it lands.
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/note$/,
        handler: async (req, res, match) => {
            const id = decodeURIComponent(match![1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return handleAPIError(res, notFound('Process'));
            }

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (typeof body.notePath !== 'string' || body.notePath.length === 0) {
                return handleAPIError(res, missingFields(['notePath']));
            }

            // Rejects absolute paths, `..` traversal, and backslash spellings.
            const notePath = normalizeRelativeNotePath(body.notePath);
            if (!notePath) {
                return handleAPIError(res, badRequest('notePath must be a relative path inside the notes root'));
            }

            const workspaceId = (proc.metadata?.workspaceId as string | undefined) ?? wsId;
            if (!workspaceId) {
                return handleAPIError(res, badRequest('Process has no workspace; cannot resolve a notes root'));
            }

            // Defense in depth: normalization already rules out traversal, but
            // re-resolving against the real notes root catches anything platform
            // path handling would otherwise let through.
            const effectiveDataDir = dataDir ?? path.join(os.homedir(), '.coc');
            const notesRoot = path.resolve(getNotesRoot(effectiveDataDir, workspaceId));
            const resolved = path.resolve(notesRoot, notePath);
            if (resolved !== notesRoot && !resolved.startsWith(notesRoot + path.sep)) {
                return handleAPIError(res, badRequest('notePath escapes the notes root'));
            }

            // A section-scoped chat may only roam inside the folder it is bound
            // to. The bound folder is the section of wherever the chat currently
            // points, which never leaves the section precisely because of this check.
            if (proc.metadata?.noteChatScope === 'per-section') {
                const current = normalizeRelativeNotePath(proc.metadata?.notePath);
                const boundSection = current ? noteSectionPath(current) : null;
                if (boundSection && noteSectionPath(notePath) !== boundSection) {
                    return handleAPIError(res, badRequest(
                        `notePath is outside this chat's section (${boundSection})`,
                    ));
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
            });

            return sendJSON(res, 200, { notePath, noteTitle });
        },
    });

    // POST /api/processes/:id/message — Send a follow-up message
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/message$/,
        handler: async (req, res, match) => {
            let id = decodeURIComponent(match![1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return handleAPIError(res, notFound('Process'));
            }
            // Normalize: the resolved process ID may differ from the request ID
            // (e.g. forked processes use bare UUIDs, but client may send queue_ prefix)
            id = proc.id;

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body.content || typeof body.content !== 'string') {
                return handleAPIError(res, missingFields(['content']));
            }

            const activeBinding = readActiveProviderSession(proc);
            const sessionProvider = activeBinding.provider as ChatProvider;
            const normalized = normalizeFollowUpInput(
                body,
                sessionProvider,
                ctx.getLiveFeatureFlags?.().defaultChatStyle,
            );
            if (!normalized.ok) {
                return handleAPIError(res, normalized.code
                    ? new APIError(400, normalized.error, normalized.code)
                    : badRequest(normalized.error));
            }
            const fields = normalized.value;

            if (fields.isProviderSwitch) {
                recordProviderSwitchServerTelemetry({
                    action: 'attempt',
                    sourceProvider: sessionProvider,
                    targetProvider: fields.requestedProvider!,
                    workspaceId: proc.metadata?.workspaceId as string | undefined,
                    processId: id,
                });
            }

            if (fields.isProviderSwitch && ctx.getLiveFeatureFlags?.().chatProviderSwitchingEnabled !== true) {
                recordProviderSwitchServerTelemetry({
                    action: 'failed',
                    sourceProvider: sessionProvider,
                    targetProvider: fields.requestedProvider!,
                    workspaceId: proc.metadata?.workspaceId as string | undefined,
                    processId: id,
                    failureReason: 'feature-disabled',
                });
                return handleAPIError(res, new APIError(
                    400,
                    'Switching providers in an existing conversation is not enabled on this server.',
                    'PROVIDER_SWITCHING_DISABLED',
                ));
            }

            const stoppedChatResumeUnavailable = getStoppedChatResumeUnavailableMessage(proc);
            if (stoppedChatResumeUnavailable && !fields.isProviderSwitch) {
                return handleAPIError(res, new APIError(
                    409,
                    stoppedChatResumeUnavailable,
                    'SESSION_NOT_RESUMABLE',
                ));
            }

            const isCancelledResume = proc.status === 'cancelled';
            const resumeSessionId = isCancelledResume && !fields.isProviderSwitch
                ? activeBinding.sessionId
                : undefined;
            if (isCancelledResume && !fields.isProviderSwitch && !resumeSessionId) {
                return handleAPIError(res, new APIError(
                    409,
                    'Cannot continue this stopped chat because no SDK session was saved. Start a new chat manually.',
                    'SESSION_NOT_RESUMABLE',
                ));
            }

            if (!bridge) {
                return handleAPIError(res, new APIError(501, 'Follow-up execution not available', 'NOT_IMPLEMENTED'));
            }

            // A chat whose sandbox was closed gets it back before the turn runs.
            if (ctx.prepareChatWorkspace) {
                try {
                    await ctx.prepareChatWorkspace(proc.metadata?.workspaceId as string | undefined);
                } catch (error) {
                    const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
                    return handleAPIError(res, new APIError(status, `Could not restore this chat's sandbox: ${error instanceof Error ? error.message : String(error)}`, 'SANDBOX_RESTORE_FAILED'));
                }
            }

            // Fast-path rejection before attachment processing. Delivery repeats
            // this check under process-scoped admission to close the idle race.
            if (fields.isProviderSwitch && !isIdleForProviderSwitch(
                proc,
                bridge.findTaskByProcessId?.(id)?.status,
            )) {
                recordProviderSwitchServerTelemetry({
                    action: 'failed',
                    sourceProvider: sessionProvider,
                    targetProvider: fields.requestedProvider!,
                    workspaceId: proc.metadata?.workspaceId as string | undefined,
                    processId: id,
                    failureReason: 'conversation-busy',
                });
                return handleAPIError(res, new APIError(
                    409,
                    'Cannot switch providers while this conversation is busy. Wait for the current response to finish, then try again.',
                    'PROVIDER_SWITCH_REQUIRES_IDLE',
                ));
            }

            // Reject expired sessions before creating any uploaded attachment files.
            if (!fields.isProviderSwitch && !isCancelledResume && bridge && !(await bridge.isSessionAlive(id))) {
                return handleAPIError(res, new APIError(410, 'The AI session has ended. Please start a new task.', 'SESSION_EXPIRED'));
            }

            // Process both new-style attachments and legacy images
            const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
            const {
                sdkAttachments: processedAttachments,
                textContext,
                imageTempDir,
                validatedImages,
                fileAttachmentMeta,
            } = processMessageAttachments(body, tempDir);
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
            const styleGateOpen = ctx.getLiveFeatureFlags?.().chatStyleSelectorEnabled === true
                && followUpMode !== 'ralph';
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
            if (ctx.getLiveFeatureFlags?.().browserControlEnabled === true
                && /(?:^|\s)\/browser(?=\s|$)/i.test(body.content)
                && typeof proc.metadata?.workspaceId === 'string'
                && (!ctx.dataDir || !readEffectiveDisabledLlmTools(ctx.dataDir, proc.metadata.workspaceId).includes('browser'))) {
                metadataUpdate = { ...proc.metadata,
                    ...metadataUpdate, browserMode: true } as typeof metadataUpdate;
            }
            // Pass content through as-is — /skill tokens are kept in the prompt
            // so the AI SDK receives the full user intent (e.g. "/impl fix the bug").
            const messageContent = body.content as string;
            // Every follow-up routes through FollowUpExecutor, which sends the
            // mode directive only on the turns where the model provably lacks
            // it. The executor adds any style block outside this display prefix.
            // Resolved through the shared resolver so this path honours the
            // same rules as the programmatic enqueuers — in particular, a
            // terminal conversation mode (sentinel) ignores `fields.mode`.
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
            ) + demoHistoryContext;
            // Measured against what the user actually typed — the style block is
            // server-injected and must not tip a message over the paste threshold.
            const isPasteExternalized = (body.content as string).length > PASTE_THRESHOLD;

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
                mode: followUpMode,
                ...(fields.model ? { model: fields.model } : {}),
                ...(fields.effort ? { effort: fields.effort } : {}),
                deliveryMode: fields.deliveryMode,
                ...(resumeSessionId ? { resumeSessionId } : {}),
                ...(fields.optimisticId !== undefined ? { optimisticId: fields.optimisticId } : {}),
                pasteExternalized: isPasteExternalized,
                ...(metadataUpdate ? { metadataUpdate } : {}),
                // Resolved once, here. Every delivery path carries this value
                // with the message, so a metadata change after acceptance
                // cannot retarget a queued or buffered follow-up.
                provider: fields.requestedProvider ?? sessionProvider,
            };

            const deliveryService = new ProcessMessageDeliveryService({ store, bridge });
            let result;
            try {
                result = await deliveryService.deliver(proc, deliveryInput);
            } catch (err) {
                if (err instanceof ProviderSwitchRequiresIdleError) {
                    fs.rmSync(tempDir, { recursive: true, force: true });
                    recordProviderSwitchServerTelemetry({
                        action: 'failed',
                        sourceProvider: sessionProvider,
                        targetProvider: fields.requestedProvider!,
                        workspaceId: proc.metadata?.workspaceId as string | undefined,
                        processId: id,
                        failureReason: 'conversation-busy',
                    });
                    return handleAPIError(res, new APIError(
                        409,
                        err.message,
                        'PROVIDER_SWITCH_REQUIRES_IDLE',
                    ));
                }
                if (err instanceof FollowUpDeliveryError) {
                    if (fields.isProviderSwitch) {
                        recordProviderSwitchServerTelemetry({
                            action: 'failed',
                            sourceProvider: sessionProvider,
                            targetProvider: fields.requestedProvider!,
                            workspaceId: proc.metadata?.workspaceId as string | undefined,
                            processId: id,
                            failureReason: 'enqueue-failed',
                        });
                    }
                    return handleAPIError(res, new APIError(500, 'Failed to enqueue follow-up', 'ENQUEUE_FAILED'));
                }
                throw err;
            }

            // Emit the delivery service's event intents exactly once, in order.
            emitDeliveryEvents(store, id, result.events);

            globalThis.process.stderr.write(`[Process] message id=${id} turnIndex=${result.turnIndex}\n`);

            sendJSON(res, 202, {
                processId: id,
                turnIndex: result.turnIndex,
                delivery: result.path === 'steered' ? 'steered' : 'queued',
                ...(result.boundary ? { boundary: result.boundary } : {}),
                ...(result.userTurn ? { userTurn: result.userTurn } : {}),
                ...(result.pasteExternalized ? { pasteExternalized: true } : {}),
            });
        },
    });

    // ------------------------------------------------------------------
    // Pending messages endpoints
    // ------------------------------------------------------------------

    // POST /api/processes/:id/pending-messages — Queue a message while AI is busy
    routes.push(createRoute({
        statusCode: 201,
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/pending-messages$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return void handleAPIError(res, notFound('Process'));
            }

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body.content || typeof body.content !== 'string') {
                return void handleAPIError(res, missingFields(['content']));
            }

            const pendingMsg: PendingMessage = {
                id: crypto.randomUUID(),
                content: body.content as string,
                mode: normalizeChatMode(body.mode),
                createdAt: new Date().toISOString(),
            };

            await processOperationAdmission.runExclusive(proc.id, async () => {
                const current = await store.getProcess(proc.id, proc.metadata?.workspaceId) ?? proc;
                await store.appendPendingMessage(proc.id, pendingMsg);
                if (bridge?.enqueue && (current.metadata?.compaction?.state === 'queued'
                    || current.metadata?.compaction?.state === 'running' || bridge.findCompactionTask?.(proc.id))) {
                    await (bridge.enqueueAdmitted ?? bridge.enqueue).call(bridge, pendingMessageTask(current, pendingMsg));
                }
            });

            emitPendingMessageAdded(store, id, pendingMsg);

            return { message: pendingMsg };
        },
    }));

    // ------------------------------------------------------------------
    // Stats endpoint
    // ------------------------------------------------------------------

    // GET /api/stats — Aggregate statistics
    routes.push(createRoute({
        method: 'GET',
        pattern: '/api/stats',
        handler: async () => {
            const allProcesses = store.getProcessSummaries
                ? (await store.getProcessSummaries()).entries
                : await store.getAllProcesses();
            const workspaces = await store.getWorkspaces();

            const byStatus: Record<string, number> = {
                queued: 0,
                running: 0,
                completed: 0,
                failed: 0,
                cancelled: 0,
            };
            const workspaceCounts: Record<string, number> = {};

            for (const proc of allProcesses) {
                byStatus[proc.status] = (byStatus[proc.status] || 0) + 1;
                const wsId = ('workspaceId' in proc ? (proc as any).workspaceId : proc.metadata?.workspaceId) || '';
                workspaceCounts[wsId] = (workspaceCounts[wsId] || 0) + 1;
            }

            const byWorkspace = workspaces.map(ws => ({
                workspaceId: ws.id,
                name: ws.name,
                count: workspaceCounts[ws.id] || 0,
            }));

            return {
                totalProcesses: allProcesses.length,
                byStatus,
                byWorkspace,
            };
        },
    }));
}
