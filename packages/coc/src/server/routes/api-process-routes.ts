/**
 * Process CRUD, SSE streaming, conversation output, children, cancel, follow-up message,
 * and aggregate stats.
 * Extracted from `api-handler.ts` to keep each route module focused on one domain.
 */

import * as url from 'url';
import type * as http from 'http';
import { projectRalphGrillingMetadata } from '../ralph/grilling-state';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
    ProcessStore,
    ProcessFilter,
    AIProcess,
    AIProcessStatus,
    CreateTaskInput,
    QueuedTask,
    SearchFilter,
    GenericProcessMetadata,
    PendingMessage,
} from '@plusplusoneplusplus/forge';
import type { Attachment } from '@plusplusoneplusplus/coc-agent-sdk';
import { deserializeProcess, PASTE_THRESHOLD, isQueueProcessId, toTaskId, toQueueProcessId } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { Route } from '../types';
import {
    sendJSON, parseBody, parseQueryParams, parseIncludeFields, stripExcludedFields,
} from '../core/api-handler';
import type { QueueExecutorBridge } from '../core/api-handler';
import { handleAPIError, missingFields, notFound, badRequest, conflict, internalError, APIError } from '../errors';
import { handleProcessStream, emitPendingMessageAdded, emitPadUpdated } from '../streaming/sse-handler';
import { saveImagesToTempFiles, isImageDataUrl } from '../core/image-utils';
import { processMessageAttachments } from '../core/attachment-utils';
import { MirrorAttachmentError } from '../messaging/sentinel-mirror-attachments';
import { parseBodyOrReject } from '../shared/handler-utils';
import { prependSelectedSkillsDirective } from '../executors/prompt-builder';
import { recordedChatStyle } from '../executors/chat-style-prompt';
import { buildFollowUpChatModeDisplayBlock, prependChatModeDirective } from '../executors/chat-mode-directive';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import { isChatStyle, type ChatStyle, type ConversationToolInventoryResponse } from '@plusplusoneplusplus/coc-client';
import {
    normalizeChatMode,
    normalizeChatModeOrDefault,
    resolveChatProvider,
    serializeCommitChatMetadata,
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
import { ChatPadStore, PadValidationError, type ReplacePadInput } from '../pad/pad-store';
import { buildMetadataProcess, buildJobPreviewProcess } from '../processes/process-metadata-read-model';
import type { AskUserAnswerInput, AskUserAnswerValue } from '../llm-tools/ask-user-tool';
import { textareaAnswerError } from '@plusplusoneplusplus/coc-client';
import { parseSensitiveInputReceipt } from '../llm-tools/ask-user-tool';
import { normalizeRelativeNotePath, noteSectionPath } from '../notes/note-chat-bindings-handler';
import { getNotesRoot } from '../notes/notes-paths';
import { readActiveProviderSession } from '../processes/active-provider-session';
import { recordProviderSwitchServerTelemetry } from '../provider-switch-telemetry';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { pendingMessageTask } from '../processes/queued-pending-message';
import { cancelQueuedCompaction, compactProcess } from '../processes/compact-process';
import { autoCompactSettingsLockedReason, isSentinelProcess, parseAutoCompactSettings, resumeAutoCompact, saveAutoCompactSettings } from '../processes/auto-compact';
import { ADDITIONAL_INSTRUCTIONS_METADATA_KEY, parseAdditionalInstructionsRequest, readAdditionalInstructions, saveAdditionalInstructions } from '../processes/sentinel-additional-instructions';
import { cancelConversation } from '../processes/cancel-conversation';
import { projectProcessBotControl, projectProcessIndexBotControl } from '../processes/bot-control-read-model';
import { parseChatHistoryQuery, readChatHistory } from '../processes/chat-history-read-model';
import { readEffectiveDisabledLlmTools } from '../preferences-handler';

/** Valid AIProcessStatus values for validation. */
const VALID_STATUSES: Set<string> = new Set(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']);

/** Terminal statuses that cannot be cancelled. */
const TERMINAL_STATUSES: Set<string> = new Set(['completed', 'failed', 'cancelled']);

type AskUserRouteAnswer = {
    questionId?: unknown;
    answer?: unknown;
    skipped?: unknown;
    deferred?: unknown;
    reason?: unknown;
    note?: unknown;
    receipt?: unknown;
};

function normalizeAskUserRouteAnswer(answer: AskUserRouteAnswer): AskUserAnswerInput {
    const questionId = answer.questionId as string;
    if (answer.skipped === true) {
        return { questionId, skipped: true, ...(answer.reason === 'unavailable' ? { reason: 'unavailable' as const } : {}) };
    }
    if (answer.deferred === true) {
        const note = typeof answer.note === 'string' ? answer.note.trim() : '';
        return {
            questionId,
            skipped: false,
            deferred: true,
            reason: 'needs-context',
            ...(note ? { note } : {}),
        };
    }
    if (answer.receipt !== undefined) {
        // Rebuilt from the parsed fields so nothing beyond ok/count/reason
        // travels past the route.
        return { questionId, skipped: false, receipt: parseSensitiveInputReceipt(answer.receipt)! };
    }
    return {
        questionId,
        answer: answer.answer as AskUserAnswerValue,
        skipped: false,
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMetadataPatch(
    value: unknown,
): { set: Record<string, unknown>; unset: string[] } | { error: string } {
    if (!isRecord(value)) {
        return { error: 'metadataPatch must be an object' };
    }

    const setValue = value.set;
    const unsetValue = value.unset;
    const set = setValue === undefined ? {} : setValue;
    if (!isRecord(set)) {
        return { error: 'metadataPatch.set must be an object when provided' };
    }

    if (unsetValue !== undefined && !Array.isArray(unsetValue)) {
        return { error: 'metadataPatch.unset must be an array of field names when provided' };
    }
    const unset = unsetValue === undefined ? [] : unsetValue;
    if (unset.some(item => typeof item !== 'string' || item.trim().length === 0)) {
        return { error: 'metadataPatch.unset must contain only non-empty field names' };
    }

    return { set, unset };
}

/**
 * Synthesize a minimal AIProcess from a QueuedTask.
 * Used when a process record hasn't been created yet — either because the
 * task is still queued, or because the queue executor has marked the task
 * `running` but hasn't yet persisted the AIProcess to the store. Mapping the
 * task's actual status (queued/running) avoids a race where SPA polling
 * receives a synthesized `queued` process for a task that is already running
 * and gets stuck in the PendingTaskInfoPanel.
 */
function queuedTaskToProcess(task: QueuedTask): AIProcess {
    const prompt = task.displayName
        ?? (task.payload as any)?.prompt as string | undefined
        ?? '';
    // QueueStatus is a subset of AIProcessStatus (no 'cancelling'), so a direct
    // assignment satisfies the synthesised AIProcess shape.
    const status: AIProcessStatus = task.status;
    const payload = task.payload as any;
    return {
        id: toQueueProcessId(task.id),
        type: task.type || 'chat',
        status,
        promptPreview: prompt.slice(0, 57) + (prompt.length > 57 ? '...' : ''),
        fullPrompt: prompt,
        startTime: new Date(task.createdAt),
        title: task.displayName,
        workingDirectory: task.folderPath ?? payload?.workingDirectory,
        // Mirror the metadata the real process record will carry (see
        // process-lifecycle-runner) so the SPA can resolve the chat mode
        // before the executor starts — without it, a freshly enqueued
        // autopilot chat renders its composer in the default ask mode.
        metadata: {
            type: task.type || 'chat',
            queueTaskId: task.id,
            mode: normalizeChatMode(payload?.mode),
            workspaceId: payload?.workspaceId,
            ...(payload?.context?.browserMode === true ? { browserMode: true } : {}),
            ...(task.botControl && task.type === 'chat' && payload?.kind === 'chat'
                && task.repoId && payload.workspaceId === task.repoId && !payload.processId
                ? { botControl: task.botControl }
                : {}),
            // Carried here too so the i menu names the commit while the chat is
            // still queued, instead of gaining the row only once it starts.
            commitChat: serializeCommitChatMetadata(task.payload),
            // Same reason as `mode` above: the composer (and the i menu) must
            // show the style the run will actually use, not Default, while the
            // task is still queued.
            ...(isChatStyle(payload?.chatStyle) ? { chatStyle: payload.chatStyle as ChatStyle } : {}),
        },
    };
}

/**
 * Resolve a process by ID with a fallback for mismatched `queue_` prefixes.
 *
 * Forked processes (and other non-queue-created processes) have bare UUID IDs,
 * but the SPA may prefix them with `queue_` (the standard convention for
 * queue-created processes). This helper tries the given ID first, then falls
 * back to the bare ID (prefix stripped) or the prefixed ID, so lookups succeed
 * regardless of whether the caller added or omitted the `queue_` prefix.
 */
async function resolveProcess(
    store: ProcessStore,
    id: string,
    workspaceId?: string,
): Promise<AIProcess | undefined> {
    const proc = await store.getProcess(id, workspaceId);
    if (proc) return !workspaceId || proc.metadata?.workspaceId === workspaceId ? proc : undefined;
    // Fallback: try the bare ID if the given ID has the queue_ prefix
    if (isQueueProcessId(id)) {
        const bareId = toTaskId(id);
        const bare = await store.getProcess(bareId, workspaceId);
        return !workspaceId || bare?.metadata?.workspaceId === workspaceId ? bare : undefined;
    }
    return undefined;
}

export function registerApiProcessRoutes(ctx: ApiRouteContext): void {
    const { routes, store, bridge, dataDir, getWsServer } = ctx;
    const projectProcess = (proc: AIProcess) => projectProcessBotControl(
        proc, ctx.getLiveFeatureFlags?.().botManagedConversationsEnabled === true,
    );

    // Pad ownership comes from the resolved process, never from a client-supplied
    // storage path. Use the canonical ID so queue_ aliases share one pad.
    const padStore = dataDir ? new ChatPadStore(store.getDatabase(), dataDir) : undefined;
    const resolvePadTarget = async (req: http.IncomingMessage, res: http.ServerResponse, rawId: string) => {
        if (!padStore || ctx.getLiveFeatureFlags?.().chatPadEnabled !== true) {
            handleAPIError(res, new APIError(404, 'Chat Pad is disabled.', 'CHAT_PAD_DISABLED'));
            return undefined;
        }
        const proc = await resolveProcess(store, decodeURIComponent(rawId), parseQueryParams(req.url || '/').workspaceId);
        if (!proc || !proc.metadata?.workspaceId) {
            handleAPIError(res, notFound('Process'));
            return undefined;
        }
        return { processId: proc.id, workspaceId: proc.metadata.workspaceId };
    };
    routes.push(createRoute({
        method: 'GET', pattern: /^\/api\/processes\/([^/]+)\/pad$/,
        handler: async ({ req, res, match }) => {
            const target = await resolvePadTarget(req, res, match[1]);
            if (!target) return;
            return padStore!.getPad(target.workspaceId, target.processId);
        },
    }));
    routes.push(createRoute({
        method: 'PUT', pattern: /^\/api\/processes\/([^/]+)\/pad$/,
        handler: async ({ req, res, match }) => {
            const target = await resolvePadTarget(req, res, match[1]);
            if (!target) return;
            const body = await parseBodyOrReject(req, res);
            if (res.headersSent) return;
            try {
                const result = padStore!.replacePad(target.workspaceId, target.processId, body as ReplacePadInput);
                if (!result.ok) {
                    sendJSON(res, 409, { error: 'Chat Pad has changed. Reload before saving.', code: 'revision-conflict', ...result.pad });
                    return;
                }
                emitPadUpdated(store, target.processId, { ...result.pad, editor: 'user', changedRowIds: [] });
                return result.pad;
            } catch (error) {
                if (error instanceof PadValidationError) return void handleAPIError(res, badRequest(error.message));
                throw error;
            }
        },
    }));

    // GET /api/processes/summaries — Lightweight index-only process list (no file I/O per process)
    routes.push(createRoute({
        method: 'GET',
        pattern: '/api/processes/summaries',
        handler: async ({ req, res }) => {
            if (!store.getProcessSummaries) {
                return void handleAPIError(res, badRequest('Summaries not supported by this store'));
            }
            const filter = parseQueryParams(req.url || '/');
            const limit = filter.limit ?? 100;
            const offset = filter.offset ?? 0;
            const paginatedFilter: ProcessFilter = { ...filter, limit, offset };
            const { entries, total } = await store.getProcessSummaries(paginatedFilter);
            const enabled = ctx.getLiveFeatureFlags?.().botManagedConversationsEnabled === true;
            return { summaries: entries.map(entry => projectProcessIndexBotControl(entry, enabled)), total, limit, offset };
        },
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

            const filter = parseQueryParams(req.url || '/');
            const countFilter: ProcessFilter = { ...filter };
            delete countFilter.limit;
            delete countFilter.offset;
            const total = store.getProcessSummaries
                ? (await store.getProcessSummaries(countFilter)).total
                : await store.getProcessCount(countFilter);

            const limit = filter.limit ?? 100;
            const offset = filter.offset ?? 0;
            const paginatedFilter: ProcessFilter = { ...filter, limit, offset };
            const processes = await store.getAllProcesses(paginatedFilter);
            const responseProcesses = (filter.exclude
                ? processes.map(p => stripExcludedFields(p, filter.exclude))
                : processes).map(projectProcess);
            return { processes: responseProcesses, total, limit, offset };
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
            const q = typeof parsed.query.q === 'string' ? parsed.query.q.trim() : '';

            if (!q) {
                return { results: [], total: 0, query: '' };
            }

            if (!store.searchConversations) {
                return void handleAPIError(res, badRequest('Full-text search not supported by this store backend'));
            }

            const filter = parseQueryParams(req.url || '/');
            const searchFilter: SearchFilter = {
                workspaceId: filter.workspaceId,
                status: filter.status,
                type: filter.type,
                since: filter.since,
                until: filter.until,
                limit: filter.limit ?? 50,
                offset: filter.offset ?? 0,
            };

            const { results, total } = await store.searchConversations(q, searchFilter);
            return { results, total, query: q, limit: searchFilter.limit, offset: searchFilter.offset };
        },
    }));

    // GET /api/processes/:id/tool-inventory — Lazy, owner-scoped startup snapshot
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/tool-inventory$/,
        handler: ({ query, match }): ConversationToolInventoryResponse => {
            const workspaceId = asString(query.workspace);
            if (!workspaceId?.trim() || Array.isArray(query.workspace)) {
                throw badRequest('workspace is required for tool inventory');
            }
            if (!ctx.toolInventoryStore) throw internalError('Tool inventory storage unavailable');
            const id = decodeURIComponent(match[1]);
            const inventory = ctx.toolInventoryStore.getForProcess(workspaceId, id)
                ?? (isQueueProcessId(id)
                    ? ctx.toolInventoryStore.getForProcess(workspaceId, toTaskId(id))
                    : undefined);
            if (!inventory) throw notFound('Process');
            if (inventory.state === 'unavailable') return inventory;
            const { turnId, turnIndex, provider, startedAt } = inventory.turn;
            const turn = { turnId, turnIndex, provider, startedAt };
            return inventory.state === 'pending'
                ? { state: 'pending', turn }
                : { state: 'captured', turn, snapshot: inventory.snapshot };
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
            const result = await readChatHistory(store, decodeURIComponent(match[1]),
                parseQueryParams(req.url || '/').workspaceId, options);
            if (!result) return void handleAPIError(res, notFound('Process'));
            return result.page;
        },
    }));

    // GET /api/processes/:id/output — Persisted conversation output
    routes.push(createRoute({
        method: 'GET',
        pattern: /^\/api\/processes\/([^/]+)\/output$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                // If the process ID is a queue-derived ID and the task is still queued,
                // return empty output instead of 404.
                if (isQueueProcessId(id) && bridge) {
                    try {
                        const task = bridge.getTask?.(toTaskId(id));
                        if (task) {
                            return { content: '', format: 'markdown' };
                        }
                    } catch { /* toTaskId may throw if prefix is wrong — fall through */ }
                }
                return void handleAPIError(res, notFound('Process'));
            }
            const filePath = proc.rawStdoutFilePath;
            if (!filePath) {
                return void handleAPIError(res, notFound('Conversation output'));
            }
            try {
                await fs.promises.access(filePath);
                const content = await fs.promises.readFile(filePath, 'utf-8');
                return { content, format: 'markdown' };
            } catch (err: any) {
                if (err.code === 'ENOENT') {
                    return void handleAPIError(res, notFound('Conversation output'));
                }
                return void handleAPIError(res, internalError('Failed to read conversation output'));
            }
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
            const id = decodeURIComponent(match[1]);
            const filter = parseQueryParams(req.url || '/');
            const include = parseIncludeFields(req.url || '/');
            const query = new URL(req.url || '/', 'http://localhost').searchParams;
            const preview = query.get('preview') === 'true';
            if (preview && !filter.workspaceId) return void handleAPIError(res, badRequest('workspace is required for job previews'));
            // Job previews are a bounded projection of their own; they never page history.
            const paging = !preview && query.has('turnsLimit');
            const history = paging
                ? await readChatHistory(store, id, filter.workspaceId, parseChatHistoryQuery(query, true))
                : undefined;
            const proc = paging ? history?.process : await resolveProcess(store, id, filter.workspaceId);
            const historyMetadata = history ? {
                oldestTurnIndex: history.page.oldestTurnIndex,
                hasMore: history.page.hasMore,
                totalTurns: history.page.totalTurns,
                historyRevision: history.page.historyRevision,
            } : undefined;
            if (!proc) {
                // Synthesize a response for queued tasks that don't yet have a process record
                if (isQueueProcessId(id) && bridge) {
                    const task = bridge.getTask?.(toTaskId(id));
                    if (task && (!filter.workspaceId || task.repoId === filter.workspaceId)) {
                        const synthetic = queuedTaskToProcess(task);
                        const result = preview ? buildJobPreviewProcess(synthetic) : filter.exclude ? stripExcludedFields(synthetic, filter.exclude) : synthetic;
                        return { process: projectProcess(result), children: [], total: 0,
                            ...(paging ? { history: { oldestTurnIndex: null, hasMore: false, totalTurns: 0, historyRevision: 0 } } : {}),
                        };
                    }
                }
                return void handleAPIError(res, notFound('Process'));
            }
            if (preview) return { process: buildJobPreviewProcess(proc), children: [], total: 0 };
            const projected = dataDir ? await projectRalphGrillingMetadata(proc, dataDir) : proc;
            const result = projectProcess(filter.exclude ? stripExcludedFields(projected, filter.exclude) : buildMetadataProcess(projected));

            if (!include.has('children')) {
                return { process: result, children: [], total: 0, ...(historyMetadata ? { history: historyMetadata } : {}) };
            }

            // Embed children using the same logic the deleted /children route used
            const childFilter: ProcessFilter = {
                ...filter,
                parentProcessId: proc.id,
            };
            if (!childFilter.exclude) {
                childFilter.exclude = ['conversation'];
            }
            const children = await store.getAllProcesses(childFilter);
            const responseChildren = (childFilter.exclude
                ? children.map(p => stripExcludedFields(p, childFilter.exclude))
                : children).map(projectProcess);

            return { process: result, children: responseChildren, total: children.length, ...(historyMetadata ? { history: historyMetadata } : {}) };
        },
    }));

    // PATCH /api/processes/:id — Partial update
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

            if ('botControl' in body || (isRecord(body.metadata) && 'botControl' in body.metadata)) {
                return void handleAPIError(res, badRequest('Bot control is managed by integration bindings'));
            }
            if (body.metadata !== undefined && body.metadataPatch !== undefined) {
                return void handleAPIError(res, badRequest('metadata and metadataPatch cannot be provided together'));
            }

            const updates: Partial<AIProcess> = {};
            if (body.status !== undefined) { updates.status = body.status; }
            if (body.result !== undefined) { updates.result = body.result; }
            if (body.error !== undefined) { updates.error = body.error; }
            if (body.endTime !== undefined) { updates.endTime = new Date(body.endTime); }
            if (body.structuredResult !== undefined) { updates.structuredResult = body.structuredResult; }
            if (body.metadata !== undefined) { updates.metadata = body.metadata; }
            if (body.metadataPatch !== undefined) {
                const parsed = parseMetadataPatch(body.metadataPatch);
                if ('error' in parsed) {
                    return void handleAPIError(res, badRequest(parsed.error));
                }
                if ('botControl' in parsed.set || parsed.unset.includes('botControl')) {
                    return void handleAPIError(res, badRequest('Bot control is managed by integration bindings'));
                }
                if ('autoCompact' in parsed.set || parsed.unset.includes('autoCompact')) {
                    return void handleAPIError(res, badRequest('Auto-compact is managed by its own endpoint'));
                }
                if (ADDITIONAL_INSTRUCTIONS_METADATA_KEY in parsed.set || parsed.unset.includes(ADDITIONAL_INSTRUCTIONS_METADATA_KEY)) {
                    return void handleAPIError(res, badRequest('Additional instructions are managed by their own endpoint'));
                }
                if ('browserMode' in parsed.set && typeof parsed.set.browserMode !== 'boolean') {
                    return void handleAPIError(res, badRequest('browserMode must be a boolean'));
                }
                if (parsed.set.browserMode === true
                    && (ctx.getLiveFeatureFlags?.().browserControlEnabled !== true
                        || typeof existing.metadata?.workspaceId !== 'string'
                        || (ctx.dataDir && readEffectiveDisabledLlmTools(ctx.dataDir, existing.metadata?.workspaceId as string).includes('browser')))) {
                    return void handleAPIError(res, badRequest('Browser control is disabled'));
                }
                const nextMetadata: Record<string, unknown> = { ...(existing.metadata ?? {}) };
                for (const [key, value] of Object.entries(parsed.set)) {
                    nextMetadata[key] = value;
                }
                for (const key of parsed.unset) {
                    delete nextMetadata[key];
                }
                updates.metadata = nextMetadata as AIProcess['metadata'];
            }
            if (updates.metadata !== undefined && existing.metadata?.botControl !== undefined) {
                if (!isRecord(updates.metadata)
                    || (updates.metadata.workspaceId !== undefined
                        && updates.metadata.workspaceId !== existing.metadata.workspaceId)) {
                    return void handleAPIError(res, badRequest('Cannot change a bot-controlled conversation workspace'));
                }
                updates.metadata = {
                    ...updates.metadata,
                    workspaceId: existing.metadata.workspaceId,
                    botControl: existing.metadata.botControl,
                };
            }
            // Full metadata replacement keeps server-owned auto-compact and
            // additional-instructions state.
            if (updates.metadata !== undefined && body.metadataPatch === undefined && isRecord(updates.metadata)) {
                const next = { ...updates.metadata } as Record<string, unknown>;
                for (const key of ['autoCompact', ADDITIONAL_INSTRUCTIONS_METADATA_KEY]) {
                    if (existing.metadata?.[key] !== undefined) next[key] = existing.metadata[key];
                    else delete next[key];
                }
                updates.metadata = next as AIProcess['metadata'];
            }
            if (body.sdkSessionId !== undefined) { updates.sdkSessionId = body.sdkSessionId; }
            if (body.conversationTurns !== undefined) { updates.conversationTurns = body.conversationTurns; }
            if (body.customTitle !== undefined) {
                const raw = body.customTitle;
                if (raw !== null && typeof raw !== 'string') {
                    return void handleAPIError(res, badRequest('customTitle must be a string or null'));
                }
                const trimmed = typeof raw === 'string' ? raw.trim() : '';
                if (trimmed.length > 80) {
                    return void handleAPIError(res, badRequest('customTitle exceeds 80 characters'));
                }
                updates.customTitle = trimmed;
            }

            await store.updateProcess(existing.id, updates);

            // Sync queue task displayName when the user-set custom title changes.
            if (updates.customTitle !== undefined && isQueueProcessId(existing.id) && bridge) {
                const displayName = updates.customTitle || existing.title || existing.promptPreview || existing.id;
                bridge.updateTaskDisplayName?.(existing.id, displayName, { customTitle: updates.customTitle });
            }

            const updated = await store.getProcess(existing.id, wsId);
            return { process: updated ? projectProcess(updated) : undefined };
            });
        },
    }));

    // DELETE /api/processes/:id — Remove a single process
    // @deprecated — does not clean up in-memory queue state or child processes.
    // Prefer DELETE /api/workspaces/:id/history/:processId instead.
    routes.push(createRoute({
        method: 'DELETE',
        pattern: /^\/api\/processes\/([^/]+)$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const existing = await resolveProcess(store, id, wsId);
            if (!existing) {
                return void handleAPIError(res, notFound('Process'));
            }
            await store.removeProcess(existing.id);
            res.writeHead(204);
            res.end();
        },
    }));

    // POST /api/processes/:id/cancel — Cancel a running process
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/cancel$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const result = await cancelConversation(store, bridge, id, wsId);
            if (!result.cancelled) {
                throw new APIError(409, `Process is already in terminal state: ${result.status}`, 'CONFLICT');
            }
            const updated = await store.getProcess(result.processId, wsId);
            return { ...result, process: updated ? projectProcess(updated) : undefined };
        },
    }));

    // POST /api/processes/:id/fork — Fork a completed process
    routes.push(createRoute({
        statusCode: 201,
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/fork$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return void handleAPIError(res, notFound('Process'));
            }
            if (!store.forkProcess) {
                return void handleAPIError(res, badRequest('Fork not supported by this store'));
            }

            const newId = crypto.randomUUID();
            try {
                const forked = await store.forkProcess(proc.id, newId);
                const wsServer = getWsServer?.();
                if (wsServer && forked.metadata?.workspaceId) {
                    wsServer.broadcastProcessEvent({
                        type: 'process-added',
                        process: {
                            id: forked.id,
                            status: forked.status,
                            type: forked.type ?? 'chat',
                            promptPreview: forked.promptPreview,
                            startTime: forked.startTime.toISOString(),
                            endTime: forked.endTime?.toISOString(),
                            title: forked.title,
                            workspaceId: forked.metadata?.workspaceId as string,
                        },
                    });
                }
                return { process: projectProcess(forked) };
            } catch (err: any) {
                return void handleAPIError(res, internalError(`Failed to fork process: ${err?.message || err}`));
            }
        },
    }));

    // POST /api/processes/:id/move — Move a chat to another workspace (a project).
    //
    // Body: { workspaceId: string }. The chat is copied into the target with its
    // transcript and title (a fork with no provider session, so the next turn
    // rebuilds context from the transcript and runs in the target's folder),
    // then the source is archived and records where it went.
    //
    //   - unknown process or workspace      → 404
    //   - same workspace / bot-controlled   → 400
    //   - running or queued                 → 409
    routes.push(createRoute({
        statusCode: 201,
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/move$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const targetId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
            if (!targetId) return void handleAPIError(res, missingFields(['workspaceId']));
            const proc = await resolveProcess(store, id, undefined);
            if (!proc) return void handleAPIError(res, notFound('Process'));
            if (!store.forkProcess) return void handleAPIError(res, badRequest('Move not supported by this store'));
            if (proc.metadata?.workspaceId === targetId) return void handleAPIError(res, badRequest('The chat is already in that workspace'));
            if (proc.metadata?.botControl !== undefined) return void handleAPIError(res, badRequest('Cannot move a bot-controlled conversation'));
            if (proc.status === 'running' || proc.status === 'queued' || proc.status === 'cancelling') {
                return void handleAPIError(res, conflict('Wait for the chat to finish before moving it'));
            }
            const target = (await store.getWorkspaces()).find(ws => ws.id === targetId);
            if (!target) return void handleAPIError(res, notFound('Workspace'));

            return processOperationAdmission.runExclusive(proc.id, async () => {
                const newId = crypto.randomUUID();
                try {
                    const moved = await store.forkProcess!(proc.id, newId, undefined, {
                        workspaceId: target.id,
                        workingDirectory: target.rootPath,
                        keepTitle: true,
                    });
                    await store.updateProcess(proc.id, {
                        archived: true,
                        metadata: { ...(proc.metadata ?? {}), movedToProcessId: moved.id, movedToWorkspaceId: target.id } as AIProcess['metadata'],
                    });
                    getWsServer?.()?.broadcastProcessEvent({
                        type: 'process-added',
                        process: {
                            id: moved.id,
                            status: moved.status,
                            type: moved.type ?? 'chat',
                            promptPreview: moved.promptPreview,
                            startTime: moved.startTime.toISOString(),
                            endTime: moved.endTime?.toISOString(),
                            title: moved.title,
                            workspaceId: target.id,
                        },
                    });
                    return { process: projectProcess(moved) };
                } catch (err: any) {
                    return void handleAPIError(res, internalError(`Failed to move process: ${err?.message || err}`));
                }
            });
        },
    }));

    // POST /api/processes/:id/compact — Compact (summarize) the live conversation
    // to shrink the model's context-window usage on the NEXT turn (AC-04).
    //
    // Unlike /rewind, this is non-destructive to CoC's stored transcript: the
    // provider session's history is summarized in place, but CoC's
    // conversation_turns are retained and a display-only result is appended.
    // Busy conversations admit one durable task after already admitted turns.
    //
    // Body (optional): { customInstructions?: string } — focuses the summary.
    //
    // Guards:
    //   - unknown process                          → 404
    //   - process has no SDK session               → 400
    //   - provider does not support compaction     → 422 COMPACT_UNSUPPORTED
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/compact$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return void handleAPIError(res, notFound('Process'));
            }

            // Optional { customInstructions?: string } body. parseBody resolves {}
            // for an empty body; only invalid JSON rejects (sends its own 400).
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const customInstructions = typeof body.customInstructions === 'string' ? body.customInstructions : undefined;
            try {
                return (await compactProcess(store, proc, customInstructions, bridge)).result;
            } catch (err) {
                return void handleAPIError(res, err);
            }
        },
    }));

    routes.push(createRoute({
        method: 'DELETE', pattern: /^\/api\/processes\/([^/]+)\/compact$/,
        handler: async ({ req, res, match }) => {
            const proc = await resolveProcess(store, decodeURIComponent(match[1]), parseQueryParams(req.url || '/').workspaceId);
            if (!proc) return void handleAPIError(res, notFound('Process'));
            if (!bridge || !await cancelQueuedCompaction(store, proc, bridge)) {
                return void handleAPIError(res, new APIError(409, 'Compaction is no longer queued.', 'COMPACTION_NOT_QUEUED'));
            }
            return { cancelled: true };
        },
    }));

    // PUT /api/processes/:id/auto-compact — Save a chat's auto-compact setting
    // ({ enabled, thresholdTokens }). Any chat mode; Refrain job chats follow
    // their job and reject (422). The workspace query scopes the write to the
    // owning workspace. Saving never compacts — the server checks usage after
    // each persisted response.
    routes.push(createRoute({
        method: 'PUT', pattern: /^\/api\/processes\/([^/]+)\/auto-compact$/,
        handler: async ({ req, res, match }) => {
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, decodeURIComponent(match[1]), wsId);
            if (!proc) return void handleAPIError(res, notFound('Process'));
            const locked = autoCompactSettingsLockedReason(proc);
            if (locked) return void handleAPIError(res, new APIError(422, locked, 'AUTO_COMPACT_JOB_MANAGED'));
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const settings = parseAutoCompactSettings(body);
            if (typeof settings === 'string') return void handleAPIError(res, badRequest(settings));
            const autoCompact = await saveAutoCompactSettings(store, proc.id, proc.metadata?.workspaceId, settings);
            if (!autoCompact) return void handleAPIError(res, notFound('Process'));
            return { autoCompact };
        },
    }));

    // POST /api/processes/:id/auto-compact/resume — Clear a paused auto-compact
    // state on any chat, including Refrain job chats. The next persisted
    // response re-evaluates; nothing compacts now.
    routes.push(createRoute({
        method: 'POST', pattern: /^\/api\/processes\/([^/]+)\/auto-compact\/resume$/,
        handler: async ({ req, res, match }) => {
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, decodeURIComponent(match[1]), wsId);
            if (!proc) return void handleAPIError(res, notFound('Process'));
            const autoCompact = await resumeAutoCompact(store, proc.id, proc.metadata?.workspaceId);
            if (!autoCompact) return void handleAPIError(res, new APIError(409, 'Auto-compact is not configured for this chat.', 'AUTO_COMPACT_NOT_CONFIGURED'));
            return { autoCompact };
        },
    }));

    // GET/PUT /api/processes/:id/additional-instructions — A Sentinel chat's
    // saved additional instructions. The workspace query scopes the
    // request to the owning workspace. Saving never interrupts work: the text
    // applies when Sentinel context is next built.
    const resolveInstructionsTarget = async (req: http.IncomingMessage, res: http.ServerResponse, rawId: string) => {
        const proc = await resolveProcess(store, decodeURIComponent(rawId), parseQueryParams(req.url || '/').workspaceId);
        if (!proc) {
            handleAPIError(res, notFound('Process'));
            return undefined;
        }
        if (!isSentinelProcess(proc)) {
            handleAPIError(res, new APIError(422, 'Additional instructions are available only for Sentinel chats.', 'ADDITIONAL_INSTRUCTIONS_SENTINEL_ONLY'));
            return undefined;
        }
        return proc;
    };
    routes.push(createRoute({
        method: 'GET', pattern: /^\/api\/processes\/([^/]+)\/additional-instructions$/,
        handler: async ({ req, res, match }) => {
            const proc = await resolveInstructionsTarget(req, res, match[1]);
            if (!proc) return;
            return { additionalInstructions: readAdditionalInstructions(proc.metadata) };
        },
    }));
    routes.push(createRoute({
        method: 'PUT', pattern: /^\/api\/processes\/([^/]+)\/additional-instructions$/,
        handler: async ({ req, res, match }) => {
            const proc = await resolveInstructionsTarget(req, res, match[1]);
            if (!proc) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const parsed = parseAdditionalInstructionsRequest(body);
            if (typeof parsed === 'string') return void handleAPIError(res, badRequest(parsed));
            const additionalInstructions = await saveAdditionalInstructions(store, proc.id, proc.metadata?.workspaceId, parsed.text);
            if (!additionalInstructions) return void handleAPIError(res, notFound('Process'));
            return { additionalInstructions };
        },
    }));

    // POST /api/processes/:id/turns/:turnIndex/rewind — Rewind a conversation to
    // an earlier user turn.
    //
    // Chat history only: the target user turn and everything after it are dropped
    // from BOTH the provider session (via the provider's native rewind primitive)
    // AND the CoC conversation_turns store (hard delete). The removed user
    // message's text + images are returned so the client can repopulate the
    // composer for edit/resend. Files, git state, and code edits made during the
    // removed turns are NEVER reverted, on any provider.
    //
    // Per-provider mechanics (all native — nothing is emulated here):
    //   - copilot  → `history.truncate`, in place, same session id
    //   - opencode → staged revert (files:false), in place, same session id
    //   - claude   → `forkSession`, which yields a NEW session id; it is swapped
    //                onto this same process (no forked CoC chat) and the previous
    //                id is appended to `metadata.rewindHistory` for recovery
    //   - codex    → no primitive exists; its service throws and we return 409
    //
    // Guards (all surface typed errors the SPA shows as a toast):
    //   - provider must support rewind             → 409 REWIND_UNSUPPORTED
    //   - conversation must be idle (no queued work) → 409 CONVERSATION_NOT_IDLE
    //   - target must be a user turn carrying a
    //     captured sdkEventId anchor               → 400 TURN_NOT_REWINDABLE
    //   - unknown process / turn index             → 404
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/turns\/(\d+)\/rewind$/,
        handler: async (req, res, match) => {
            const id = decodeURIComponent(match![1]);
            const turnIndex = parseInt(match![2], 10);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const initialProc = await resolveProcess(store, id, wsId);
            if (!initialProc) {
                return handleAPIError(res, notFound('Process'));
            }

            return processOperationAdmission.runExclusive(initialProc.id, async () => {
            let reservationStartedAt: string | undefined;
            try {
            const proc = await resolveProcess(store, initialProc.id, wsId);
            if (!proc) {
                return handleAPIError(res, notFound('Process'));
            }

            const activeBinding = readActiveProviderSession(proc);
            const provider = activeBinding.provider as ChatProvider;

            // Idle guard: only a settled conversation with no buffered work can be
            // rewound. A running/queued/cancelling status — or any pending message
            // waiting to drain — would race the truncation.
            if (!TERMINAL_STATUSES.has(proc.status) || (proc.pendingMessages?.length ?? 0) > 0) {
                return handleAPIError(res, new APIError(409, 'Conversation must be idle (not running, queued, or streaming) to rewind.', 'CONVERSATION_NOT_IDLE'));
            }

            // Locate the target turn by its turnIndex value (not array position) so
            // a prior truncation or any gap is handled correctly.
            const target = (proc.conversationTurns ?? []).find(t => t.turnIndex === turnIndex);
            if (!target) {
                return handleAPIError(res, notFound('Turn'));
            }
            if (target.role !== 'user') {
                return handleAPIError(res, new APIError(400, 'Only user turns can be rewound to.', 'TURN_NOT_REWINDABLE'));
            }
            if (
                proc.activeProviderSession
                && (
                    target.turnIndex < activeBinding.firstTurnIndex
                    || (target.segmentId != null && target.segmentId !== activeBinding.segmentId)
                    || (target.provider != null && target.provider !== activeBinding.provider)
                )
            ) {
                return handleAPIError(res, new APIError(
                    409,
                    'This turn belongs to an earlier provider session. Cross-provider rewind is not available yet.',
                    'CROSS_PROVIDER_REWIND_UNAVAILABLE',
                ));
            }
            if (!target.sdkEventId) {
                return handleAPIError(res, new APIError(400, 'This turn has no captured rewind anchor and cannot be rewound (legacy or pre-fork turn).', 'TURN_NOT_REWINDABLE'));
            }
            if (!activeBinding.sessionId) {
                return handleAPIError(res, new APIError(400, 'Conversation has no SDK session to rewind.', 'TURN_NOT_REWINDABLE'));
            }
            if (!store.truncateConversationTurns) {
                return handleAPIError(res, badRequest('Rewind not supported by this store'));
            }

            // Rewind the provider session FIRST. Only on success do we hard-delete
            // the CoC turns — so we never drop CoC history while the provider
            // session still remembers it (the reverse would resurrect removed turns
            // on the next resume).
            const { sdkServiceRegistry, isRewindUnsupportedError } = await import('@plusplusoneplusplus/coc-agent-sdk');
            const sdkService = sdkServiceRegistry.get(provider);
            // A provider with no registered service — or one whose service predates
            // rewind — is unsupported, not a server fault: same typed 409 codex gets
            // from its own thrown error.
            if (!sdkService || typeof sdkService.rewindSession !== 'function') {
                return handleAPIError(res, new APIError(409, `Rewind is not supported for provider '${provider}'.`, 'REWIND_UNSUPPORTED'));
            }
            const priorStatus = proc.status;
            const baseMetadata = (proc.metadata ?? { type: proc.type ?? 'chat' }) as GenericProcessMetadata;
            const startedAt = new Date().toISOString();
            const rewindReservation = { state: 'running', priorStatus, startedAt, turnIndex };
            await store.updateProcess(proc.id, {
                status: 'running',
                metadata: {
                    ...baseMetadata,
                    rewind: rewindReservation,
                },
            });
            reservationStartedAt = startedAt;
            let rewound: { newSessionId?: string } | undefined;
            try {
                rewound = await sdkService.rewindSession(activeBinding.sessionId, target.sdkEventId);
            } catch (err: any) {
                if (isRewindUnsupportedError(err)) {
                    return handleAPIError(res, new APIError(409, err?.message || 'Rewind is not supported for this conversation.', 'REWIND_UNSUPPORTED'));
                }
                return handleAPIError(res, internalError(`Failed to rewind SDK session: ${err?.message || err}`));
            }

            // Fork-style providers (claude) hand back a NEW session id. Swap it onto
            // THIS process in place — same chat, same id — and keep the pre-rewind
            // id in metadata so the orphaned original session (still on disk) can be
            // found again for recovery or debugging. Best-effort: the provider
            // history is already forked, so a metadata write failure must not fail
            // the rewind.
            const newSessionId = rewound?.newSessionId;
            if (newSessionId && newSessionId !== activeBinding.sessionId) {
                const priorSessionId = activeBinding.sessionId;
                try {
                    const prior = Array.isArray((proc.metadata as any)?.rewindHistory)
                        ? (proc.metadata as any).rewindHistory
                        : [];
                    await store.updateProcess(proc.id, {
                        sdkSessionId: newSessionId,
                        metadata: {
                            ...(proc.metadata ?? {}),
                            rewind: rewindReservation,
                            rewindHistory: [
                                ...prior,
                                { previousSessionId: priorSessionId, newSessionId, turnIndex, rewoundAt: new Date().toISOString() },
                            ],
                        } as any,
                    });
                } catch (err: any) {
                    console.warn(`[rewind] Failed to persist forked session id for ${proc.id}: ${err?.message || err}`);
                }
            }

            // SDK history is already gone. Hard-delete the CoC turns at/after the
            // target. A failure here leaves the stores inconsistent (SDK ahead);
            // surface it (handleAPIError logs the 500) — the SDK truncation is
            // irreversible, so we do not try to roll it back.
            let result;
            try {
                result = await store.truncateConversationTurns(proc.id, turnIndex);
            } catch (err: any) {
                return handleAPIError(res, internalError(`SDK history was truncated but CoC turns could not be removed: ${err?.message || err}`));
            }
            if (!result) {
                return handleAPIError(res, notFound('Process'));
            }

            // Invalidate the warm client so the next send resumes the truncated
            // session from a cold client rather than a warm one whose in-memory
            // session view is now stale. Best-effort — never fails the rewind.
            try {
                await sdkService.evictWarm?.({ warmKey: proc.id });
            } catch {
                /* best-effort cache invalidation */
            }

            // Notify open viewers so they refresh the (now shorter) conversation.
            getWsServer?.()?.broadcastProcessEvent({
                type: 'turn-rewound',
                processId: proc.id,
                turnIndex,
                turnsRemoved: result.removed.length,
            });

            sendJSON(res, 200, {
                restored: {
                    content: target.content,
                    ...(target.images && target.images.length > 0 ? { images: target.images } : {}),
                },
                turnsRemoved: result.removed.length,
            });
            } finally {
                if (reservationStartedAt) {
                    const current = await store.getProcess(initialProc.id, wsId);
                    const rewind = current?.metadata?.rewind as {
                        state?: string;
                        priorStatus?: AIProcessStatus;
                        startedAt?: string;
                    } | undefined;
                    if (
                        current
                        && rewind?.state === 'running'
                        && rewind.startedAt === reservationStartedAt
                    ) {
                        const metadata = { ...(current.metadata ?? {}) };
                        delete metadata.rewind;
                        await store.updateProcess(current.id, {
                            status: rewind.priorStatus && TERMINAL_STATUSES.has(rewind.priorStatus)
                                ? rewind.priorStatus
                                : 'completed',
                            metadata: metadata as GenericProcessMetadata,
                        });
                    }
                }
            }
            });
        },
    });

    // POST /api/processes/:id/prewarm — Pre-warm this process's provider client
    //
    // Fired when the user starts typing a follow-up (see FollowUpInputArea). Warms
    // this process's provider client WITHOUT creating a session, so this
    // process's next send reuses a live client. Best-effort and side-effect-light:
    // it never creates a session, never mutates the process record, and never
    // returns an error for a warm-start failure — warming is a latency optimization,
    // not a hard dependency.
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/prewarm$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return void handleAPIError(res, notFound('Process'));
            }

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            const requestedProvider = body.provider === undefined
                ? undefined
                : resolveChatProvider(body.provider);
            if (body.provider !== undefined && !requestedProvider) {
                return void handleAPIError(res, new APIError(400, 'Provider must be a concrete enabled provider.', 'INVALID_PROVIDER'));
            }
            const activeProvider = readActiveProviderSession(proc).provider as ChatProvider;
            const provider = requestedProvider ?? activeProvider;
            if (provider !== activeProvider && ctx.getLiveFeatureFlags?.().chatProviderSwitchingEnabled !== true) {
                return void handleAPIError(res, new APIError(
                    400,
                    'Switching providers in an existing conversation is not enabled on this server.',
                    'PROVIDER_SWITCHING_DISABLED',
                ));
            }

            const { sdkServiceRegistry } = await import('@plusplusoneplusplus/coc-agent-sdk');
            const service = sdkServiceRegistry.get(provider);
            // Providers that cannot stay warm (Claude) — or that aren't registered
            // — fall back transparently: prewarm becomes a no-op, never an error.
            if (!service || typeof service.prewarm !== 'function') {
                return { warming: false, provider, reason: 'unsupported' };
            }

            try {
                await service.prewarm({ warmKey: proc.id, workingDirectory: proc.workingDirectory });
            } catch {
                // Best-effort: a warm-start failure must never surface to the user
                // or block the follow-up they are about to send.
                return { warming: false, provider, reason: 'error' };
            }
            return { warming: true, provider };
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
                mirrorContent: body.content as string,
                mirrorUploads: { attachments: body.attachments, images: body.images },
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

            // An explicit workspace and exact process ID are required for local mirror authority.
            deliveryInput.origin = wsId && wsId === proc.metadata?.workspaceId && id === decodeURIComponent(match![1])
                ? 'desktop' : undefined;
            const deliveryService = new ProcessMessageDeliveryService({ store, bridge, sentinelMirror: ctx.getSentinelMirror?.() });
            let result;
            try {
                result = await deliveryService.deliver(proc, deliveryInput);
            } catch (err) {
                if (err instanceof MirrorAttachmentError) {
                    fs.rmSync(tempDir, { recursive: true, force: true });
                    return handleAPIError(res, badRequest(err.message));
                }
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
    // Ask-user response endpoint
    // ------------------------------------------------------------------

    // POST /api/processes/:id/ask-user-response — Answer or skip a pending ask-user question batch
    routes.push(createRoute({
        method: 'POST',
        pattern: /^\/api\/processes\/([^/]+)\/ask-user-response$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            if (!body.batchId || typeof body.batchId !== 'string') {
                return void handleAPIError(res, missingFields(['batchId']));
            }
            if (!Array.isArray(body.answers) || body.answers.length === 0) {
                return void handleAPIError(res, missingFields(['answers']));
            }
            const answers = body.answers as AskUserRouteAnswer[];
            for (const answer of answers) {
                if (!answer.questionId || typeof answer.questionId !== 'string') {
                    return void handleAPIError(res, missingFields(['answers[].questionId']));
                }
                if (answer.deferred !== undefined && typeof answer.deferred !== 'boolean') {
                    return void handleAPIError(res, badRequest('answers[].deferred must be boolean'));
                }
                if (answer.reason !== undefined && answer.reason !== 'needs-context' && answer.reason !== 'unavailable') {
                    return void handleAPIError(res, badRequest('answers[].reason must be "needs-context" or "unavailable" when provided'));
                }
                if (answer.reason === 'unavailable' && answer.skipped !== true) {
                    return void handleAPIError(res, badRequest('Unavailable answers require skipped=true'));
                }
                if (answer.note !== undefined && typeof answer.note !== 'string') {
                    return void handleAPIError(res, badRequest('answers[].note must be a string'));
                }
                if (answer.skipped === true && answer.deferred === true) {
                    return void handleAPIError(res, badRequest('answers[] cannot be both skipped and deferred'));
                }
                if (answer.deferred === true && answer.reason !== 'needs-context') {
                    return void handleAPIError(res, badRequest('Deferred answers require reason "needs-context"'));
                }
                if (answer.reason === 'needs-context' && answer.deferred !== true) {
                    return void handleAPIError(res, badRequest('Need-more-context answers require deferred=true'));
                }
                if (answer.receipt !== undefined) {
                    if (answer.skipped === true || answer.deferred === true || answer.answer !== undefined) {
                        return void handleAPIError(res, badRequest('answers[].receipt cannot be combined with answer, skipped or deferred'));
                    }
                    if (!parseSensitiveInputReceipt(answer.receipt)) {
                        return void handleAPIError(res, badRequest('answers[].receipt must be { ok: true, count } or { ok: false, reason }'));
                    }
                }
                if (answer.skipped !== true && answer.deferred !== true && answer.answer === undefined && answer.receipt === undefined) {
                    return void handleAPIError(res, missingFields(['answers[].answer']));
                }
            }

            if (!bridge) {
                return void handleAPIError(res, notFound('Bridge not available'));
            }

            const process = await resolveProcess(store, id);
            const questions = process?.pendingAskUser?.filter(question => question.batchId === body.batchId) ?? [];
            for (const answer of answers) {
                if (answer.skipped === true || answer.deferred === true) continue;
                if (questions.some(question => question.questionId === answer.questionId && question.type === 'textarea')) {
                    const error = textareaAnswerError(answer.answer);
                    if (error) return void handleAPIError(res, badRequest(error));
                }
            }

            const resolved = await bridge.answerAskUserQuestions?.(id, body.batchId as string, answers.map(normalizeAskUserRouteAnswer)) ?? false;

            if (!resolved) {
                return void handleAPIError(res, notFound('Question batch not found or already answered'));
            }

            return { ok: true };
        },
    }));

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

            let mirrored = false;
            const pendingMsg: PendingMessage = {
                id: crypto.randomUUID(),
                content: body.content as string,
                mode: normalizeChatMode(body.mode),
                createdAt: new Date().toISOString(),
            };

            await processOperationAdmission.runExclusive(proc.id, async () => {
                const current = await store.getProcess(proc.id, proc.metadata?.workspaceId) ?? proc;
                const mirrorService = ctx.getSentinelMirror?.();
                const mirror = wsId && wsId === current.metadata?.workspaceId && id === current.id
                    ? await mirrorService?.capture(wsId, current.id, body.content as string) : undefined;
                if (mirror) {
                    mirrored = true;
                    pendingMsg.id = mirror.requestId;
                    pendingMsg.relayRequestId = mirror.requestId;
                }
                try {
                    const appended = await store.appendPendingMessage(proc.id, pendingMsg);
                    if (mirror && !appended?.some(message => message.id === mirror.requestId
                        && message.relayRequestId === mirror.requestId)) {
                        throw new Error('Pending message was not admitted');
                    }
                    if (mirror) mirrorService!.accepted(mirror);
                    if (bridge?.enqueue && (current.metadata?.compaction?.state === 'queued'
                        || current.metadata?.compaction?.state === 'running' || bridge.findCompactionTask?.(proc.id))) {
                        await (bridge.enqueueAdmitted ?? bridge.enqueue).call(bridge, pendingMessageTask(current, pendingMsg));
                    }
                } catch (error) {
                    if (mirror) {
                        if (!(await mirrorService!.rejected(mirror))) return;
                        throw new Error('Pending message admission failed. Retry the submission.');
                    }
                    throw error;
                }
            });

            try { emitPendingMessageAdded(store, id, pendingMsg); }
            catch (error) {
                if (!mirrored) throw error;
                console.error('[sentinel-mirror] Accepted pending notification could not be published');
            }

            return { message: pendingMsg };
        },
    }));

    // DELETE /api/processes/:id/pending-messages/:msgId — Remove a buffered or consumed pending message
    routes.push(createRoute({
        method: 'DELETE',
        pattern: /^\/api\/processes\/([^/]+)\/pending-messages\/([^/]+)$/,
        handler: async ({ req, res, match }) => {
            const id = decodeURIComponent(match[1]);
            const msgId = decodeURIComponent(match[2]);
            const wsId = parseQueryParams(req.url || '/').workspaceId;
            const proc = await resolveProcess(store, id, wsId);
            if (!proc) {
                return void handleAPIError(res, notFound('Process'));
            }

            await processOperationAdmission.runExclusive(proc.id, async () => {
                const current = await store.getProcess(proc.id, proc.metadata?.workspaceId) ?? proc;
                const pending = current.pendingMessages?.find(message => message.id === msgId);
                const requestId = pending?.relayRequestId;
                const consumed = requestId && current.conversationTurns?.some(turn =>
                    turn.role === 'user' && turn.relayRequestId === requestId);
                const isRunningRequest = (task: QueuedTask | undefined) => task?.status === 'running'
                    && task.repoId === current.metadata?.workspaceId && task.processId === current.id
                    && task.payload.workspaceId === current.metadata?.workspaceId
                    && task.payload.relayRequestId === requestId;
                const running = () => isRunningRequest(bridge?.getTask?.(`pending-${proc.id}-${msgId}`))
                    || (requestId && isRunningRequest(bridge?.getTask?.(requestId)));
                let mirroredCancellation = false;
                if (pending && requestId && !consumed && !running() && wsId
                    && wsId === current.metadata?.workspaceId && id === current.id) {
                    mirroredCancellation = await ctx.getSentinelMirror?.()?.cancelRequest(wsId, current.id, requestId, () => !running()) ?? false;
                }
                try {
                    if (mirroredCancellation) bridge?.cancelQueuedTask?.(requestId!);
                    bridge?.cancelQueuedTask?.(`pending-${proc.id}-${msgId}`);
                    await store.removePendingMessage(proc.id, msgId);
                } catch (error) {
                    if (mirroredCancellation) throw new Error('Pending message removal failed. Retry removing the message.');
                    throw error;
                }
            });

            res.writeHead(204);
            res.end();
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
