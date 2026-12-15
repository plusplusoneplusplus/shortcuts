/**
 * Raw process create and field writes (imports and test seeding).
 * Sending a message and retargeting a Notes chat are ChatService ops
 * (processes/chat-message-ops.ts).
 * Extracted from `api-handler.ts` to keep each route module focused on one domain.
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';
import { deserializeProcess } from '@plusplusoneplusplus/forge';
import { parseQueryParams } from '../core/api-handler';
import { handleAPIError, missingFields, notFound, badRequest } from '../errors';
import { parseBodyOrReject } from '../shared/handler-utils';
import type { ApiRouteContext } from './api-shared';
import { createRoute } from './route-utils';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { createChatReadOps, resolveProcess } from '../processes/chat-read-ops';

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
}
