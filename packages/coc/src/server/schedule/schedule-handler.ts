/**
 * HTTP API routes for schedules: CRUD, run now, API-trigger fire and tokens, history.
 * Mirrors the queue-handler.ts pattern.
 */

import { repoOnBlockError } from './repo-schedule-on';
import type { ISDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { invokeOneShotAI } from '../core/one-shot-ai';
import { sendJSON, sendError } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import { getErrorMessage } from '../shared/fs-utils';
import type { Route } from '../types';
import * as http from 'http';
import { ScheduleManager, ScheduleFireError, describeCron, nextCronTime } from './schedule-manager';
import type { ScheduleEntry } from './schedule-manager';
import { MAX_FIRE_TEXT_BYTES, bearerToken, verifyApiToken } from './schedule-fire';
import type { RepoEventPoller } from './repo-events/repo-event-poller';
import {
    normalizeScheduleMode,
} from './schedule-request-parser';

// ============================================================================
// AI instruction refinement
// ============================================================================

/** Pure text generation, no tool use — give it a generous 2 min budget. */
const INSTRUCTION_REFINE_TIMEOUT_MS = 120_000;

const INSTRUCTION_REFINE_SYSTEM_PROMPT = `You refine the instructions for a scheduled AI prompt routine. The user wrote rough notes; rewrite them into a single, clear, well-structured prompt the AI can follow each time the schedule runs.

Rules:
- Preserve the original intent and scope. Do NOT invent new tasks, tools, or requirements.
- Make the instructions specific, actionable, and unambiguous.
- Keep it concise. Use short sentences or bullet points where they help.
- Output ONLY the refined instructions. Do NOT wrap them in markdown code fences. Do NOT add any commentary before or after.`;

/** Strip a wrapping markdown code fence from an AI response, else return trimmed text. */
function extractRefinedInstructions(response: string): string {
    const fenced = response.match(/```[a-zA-Z]*\s*\n([\s\S]*?)```/);
    if (fenced) return fenced[1].trim();
    return response.trim();
}

// ============================================================================
// Serialization
// ============================================================================

/**
 * Serialize a schedule for the REST API.
 *
 * `repoId` is required: `isRunning` must be answered for *this* workspace, or
 * a repo schedule running in another clone would be reported as running here.
 */
function serializeSchedule(
    entry: ScheduleEntry,
    manager: ScheduleManager,
    repoId: string,
): Record<string, unknown> {
    const next = entry.status === 'active' && entry.cron ? nextCronTime(entry.cron) : null;
    return {
        id: entry.id,
        name: entry.name,
        target: entry.target,
        targetType: entry.targetType ?? 'prompt',
        cron: entry.cron ?? null,
        cronDescription: entry.cron ? describeCron(entry.cron) : null,
        // Never the token hash: only whether the API trigger is on, and since when.
        api: entry.api ? { createdAt: entry.api.createdAt } : null,
        events: entry.events ?? [],
        params: entry.params,
        onFailure: entry.onFailure,
        status: entry.status,
        isRunning: manager.isRunning(entry.id, repoId),
        nextRun: next ? next.toISOString() : null,
        createdAt: entry.createdAt,
        outputFolder: entry.outputFolder,
        model: entry.model,
        mode: normalizeScheduleMode(entry.mode) ?? entry.mode ?? 'autopilot',
        provider: entry.provider,
        chatPolicy: entry.chatPolicy ?? 'new-per-run',
        source: entry.source ?? 'user',
    };
}

/** Map a refused fire to its HTTP status. */
const FIRE_ERROR_STATUS: Record<ScheduleFireError['code'], number> = {
    'not-found': 404,
    inactive: 409,
    'rate-limited': 429,
    'queue-full': 429,
};

class BodyTooLargeError extends Error {}

/** Read a JSON body of at most `maxBytes`, rejecting larger ones early. */
function readBoundedJson(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                // Keep draining so the 413 reaches the caller; stop buffering.
                chunks.length = 0;
                reject(new BodyTooLargeError());
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > maxBytes) return;
            try {
                const raw = Buffer.concat(chunks).toString('utf-8').trim();
                const parsed = raw ? JSON.parse(raw) : {};
                resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
            } catch {
                reject(new Error('Invalid JSON'));
            }
        });
        req.on('error', reject);
    });
}

/** Optional run-specific text: a string, or absent. */
function parseFireText(body: Record<string, unknown>): { ok: true; text?: string } | { ok: false; error: string } {
    if (body.text === undefined || body.text === null) return { ok: true };
    if (typeof body.text !== 'string') return { ok: false, error: 'text must be a string' };
    if (Buffer.byteLength(body.text, 'utf8') > MAX_FIRE_TEXT_BYTES) {
        return { ok: false, error: `text is larger than ${MAX_FIRE_TEXT_BYTES} bytes` };
    }
    return { ok: true, text: body.text };
}

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Register all schedule API routes on the given route table.
 *
 * @param getWorkspacePath - Optional callback to resolve a workspace root path
 *   from a repoId. Used to load repo-defined schedules from .github/schedules/.
 * @param repoEvents - Source status and skip log for repo-event triggers.
 */
export function registerScheduleRoutes(
    routes: Route[],
    manager: ScheduleManager,
    getWorkspacePath?: (repoId: string) => Promise<string | undefined>,
    aiService?: ISDKService,
    repoEvents?: Pick<RepoEventPoller, 'status' | 'skips'>,
): void {

    /** Lazily register workspace path with the manager on first request for a repo. */
    async function ensureWorkspaceLoaded(repoId: string): Promise<void> {
        if (!getWorkspacePath) return;
        const rootPath = await getWorkspacePath(repoId);
        if (rootPath) {
            await manager.registerWorkspacePath(repoId, rootPath);
        }
    }

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/schedules/refine — AI-assisted instruction refinement
    //
    // Rewrites a prompt routine's free-text instructions into a clearer,
    // well-structured prompt. Scoped per workspace and routed to the workspace's
    // working directory so it is multi-repo safe.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/refine$/,
        handler: async (req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            const instructions = typeof body.instructions === 'string' ? body.instructions : '';
            if (!instructions.trim()) {
                return sendError(res, 400, 'Missing required field: instructions');
            }
            const hint = typeof body.hint === 'string' ? body.hint.trim() : '';
            const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;

            if (!aiService) {
                return sendError(res, 503, 'AI service not configured');
            }

            await ensureWorkspaceLoaded(repoId);
            const workingDirectory = getWorkspacePath ? await getWorkspacePath(repoId) : undefined;

            const userPrompt = `Current instructions:\n\n${instructions.trim()}\n\n${hint ? `Additional guidance from the user:\n\n${hint}\n\n` : ''}Return the improved instructions.`;

            try {
                const result = await invokeOneShotAI(INSTRUCTION_REFINE_SYSTEM_PROMPT + '\n\n' + userPrompt, {
                    aiService,
                    model,
                    workingDirectory,
                    timeoutMs: INSTRUCTION_REFINE_TIMEOUT_MS,
                });

                if (!result.success) {
                    if (result.unavailable) { return sendError(res, 503, 'AI service unavailable'); }
                    if (result.error.toLowerCase().includes('timeout')) { return sendError(res, 504, 'Instruction refinement timed out'); }
                    return sendError(res, 500, 'Instruction refinement failed: ' + result.error);
                }

                const raw = result.response;
                const refined = extractRefinedInstructions(raw);
                if (!refined) {
                    return sendError(res, 500, 'Instruction refinement returned an empty result');
                }

                sendJSON(res, 200, { refined, raw });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (message.toLowerCase().includes('timeout')) {
                    return sendError(res, 504, 'Instruction refinement timed out');
                }
                return sendError(res, 500, 'Instruction refinement failed: ' + message);
            }
        },
    });

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/schedules/:scheduleId/move — Move between user/repo
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/move$/,
        handler: async (req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            const body = await parseBodyOrReject(req, res);
            if (body === null) return;

            const destination = body.destination;
            if (destination !== 'user' && destination !== 'repo') {
                return sendError(res, 400, 'Invalid destination. Must be "user" or "repo".');
            }
            if (destination === 'repo') {
                const onError = repoOnBlockError(manager.getSchedule(repoId, scheduleId)?.events);
                if (onError) return sendError(res, 400, onError);
            }

            try {
                const schedule = await manager.moveSchedule(repoId, scheduleId, destination);
                sendJSON(res, 200, { schedule: serializeSchedule(schedule, manager, repoId) });
            } catch (err) {
                return sendError(res, 400, getErrorMessage(err, 'Failed to move schedule'));
            }
        },
    });

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/schedules/:scheduleId/fire — API trigger
    // Header: Authorization: Bearer <token>. Body (optional): { text }.
    // The token is checked before the body is read.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/fire$/,
        handler: async (req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            await ensureWorkspaceLoaded(repoId);
            const schedule = manager.getSchedule(repoId, scheduleId);
            if (!verifyApiToken(schedule?.api, bearerToken(req.headers.authorization))) {
                return sendError(res, 401, 'Invalid or missing API token');
            }

            let body: Record<string, unknown>;
            try {
                body = await readBoundedJson(req, MAX_FIRE_TEXT_BYTES + 1024);
            } catch (err) {
                if (err instanceof BodyTooLargeError) return sendError(res, 413, 'Request body too large');
                return sendError(res, 400, 'Invalid JSON');
            }
            const text = parseFireText(body);
            if (!text.ok) return sendError(res, 400, text.error);

            try {
                const result = await manager.fire(repoId, scheduleId, text.text);
                if (result.status === 'queued') {
                    return sendJSON(res, 202, { status: 'queued', position: result.position });
                }
                sendJSON(res, 202, {
                    status: 'started',
                    runId: result.run.id,
                    processId: result.run.processId ?? null,
                });
            } catch (err) {
                if (err instanceof ScheduleFireError) return sendError(res, FIRE_ERROR_STATUS[err.code], err.message);
                return sendError(res, 500, getErrorMessage(err, 'Failed to fire schedule'));
            }
        },
    });

    // ------------------------------------------------------------------
    // POST /api/workspaces/:id/schedules/:scheduleId/api-token — Turn on the
    // API trigger or rotate its token. The token is returned only here, once.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/api-token$/,
        handler: async (_req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            await ensureWorkspaceLoaded(repoId);
            try {
                const token = await manager.createApiToken(repoId, scheduleId);
                const schedule = manager.getSchedule(repoId, scheduleId)!;
                sendJSON(res, 201, { token, schedule: serializeSchedule(schedule, manager, repoId) });
            } catch (err) {
                return sendError(res, 404, getErrorMessage(err, 'Schedule not found'));
            }
        },
    });

    // ------------------------------------------------------------------
    // DELETE /api/workspaces/:id/schedules/:scheduleId/api-token — Turn off
    // the API trigger.
    // ------------------------------------------------------------------
    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/api-token$/,
        handler: async (_req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            await ensureWorkspaceLoaded(repoId);
            try {
                await manager.deleteApiToken(repoId, scheduleId);
                const schedule = manager.getSchedule(repoId, scheduleId)!;
                sendJSON(res, 200, { schedule: serializeSchedule(schedule, manager, repoId) });
            } catch (err) {
                return sendError(res, 404, getErrorMessage(err, 'Schedule not found'));
            }
        },
    });

    // ------------------------------------------------------------------
    // GET /api/workspaces/:id/schedules/:scheduleId/events — Repo-event
    // source status and the events that matched but started no run.
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/schedules\/([^/]+)\/events$/,
        handler: async (_req, res, match) => {
            const repoId = decodeURIComponent(match![1]);
            const scheduleId = decodeURIComponent(match![2]);

            await ensureWorkspaceLoaded(repoId);
            if (!manager.getSchedule(repoId, scheduleId)) return sendError(res, 404, 'Schedule not found');
            sendJSON(res, 200, {
                source: repoEvents?.status(repoId) ?? { state: 'idle' },
                skips: repoEvents?.skips(repoId, scheduleId) ?? [],
            });
        },
    });
}
