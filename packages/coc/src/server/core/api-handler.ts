/**
 * Thin router that delegates to focused route modules under routes/.
 * Each module owns one HTTP concern (workspaces, git, processes, filesystem).
 *
 * Mirrors the `queue-handler.ts` pattern: shared state is created here
 * and passed to each `registerXxxRoutes(routes, ctx)` call.
 *
 * Exports shared utilities (`sendJSON`, `sendError`, `parseBody`, etc.)
 * consumed by other handler modules throughout the server layer.
 */

import * as http from 'http';
import * as url from 'url';
import * as path from 'path';
import * as fs from 'fs';
import type { AIProcess, ProcessStore, ProcessFilter, AIProcessStatus, AIProcessType, TurnSource } from '@plusplusoneplusplus/forge';
import { GitOpsStore, execGitAsync } from '@plusplusoneplusplus/forge';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-core/platform';
import { loadNativeGit, NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { Attachment } from '@plusplusoneplusplus/coc-agent-sdk';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import { registerSkillRoutes } from '../skills/skill-handler';
import { registerGlobalSkillRoutes } from '../skills/global-skill-handler';
import type { AskUserAnswerInput, AskUserAnswerValue } from '../llm-tools/ask-user-tool';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { getServerLogger } from '../logging/server-logger';
import { registerApiWorkspaceRoutes } from '../routes/api-workspace-routes';
import { ActiveWorkspaceTracker } from '../dashboard/active-workspace-tracker';
import { registerDashboardActiveWorkspaceRoutes } from '../routes/dashboard-active-workspace-routes';
import { registerApiGitRoutes } from '../routes/api-git-routes';
import { registerApiProcessRoutes } from '../routes/api-process-routes';
import { registerApiFsRoutes } from '../routes/api-fs-routes';
import { registerCommitChatRoutes } from '../routes/api-commit-chat-routes';
import { registerPrChatRoutes } from '../routes/api-pr-chat-routes';
import { registerWorkItemChatRoutes } from '../routes/api-work-item-chat-routes';
import { registerNoteChatBindingRoutes } from '../notes/note-chat-bindings-handler';
import type { ApiRouteContext } from '../routes/api-shared';
import { GIT_MAX_BUFFER } from '../routes/api-shared';
import type { FollowUpTurnOptions } from '../executors/follow-up-executor';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-client';

/**
 * Bridge interface for executing follow-up messages on existing AI sessions.
 * The full implementation lives in `packages/coc` (queue-executor-bridge.ts)
 * and will be moved in a later commit.
 */
export interface QueueExecutorBridge {
    executeFollowUp(processId: string, message: string, attachments?: Attachment[], mode?: string, deliveryMode?: string, images?: string[], selectedSkillNames?: string[], model?: string, turnSource?: TurnSource, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh', strictResumeSessionId?: string, options?: FollowUpTurnOptions): Promise<void>;
    isSessionAlive(processId: string): Promise<boolean>;
    /** Enqueue a task through the scheduler. When present, follow-ups are routed through the queue. */
    enqueue?(input: CreateTaskInput): Promise<string>;
    /** Internal queue write; revalidate after async routing, before any queue mutation. */
    enqueueAdmitted?(input: CreateTaskInput, validateAdmission?: (process: AIProcess | undefined) => void): Promise<string>;
    /** Find a task by its processId. Used for steering (running tasks) and follow-up routing. */
    findTaskByProcessId?(processId: string): { id: string; type: string; status: string } | undefined;
    /** Locate the durable queued/running compaction for a conversation. */
    findCompactionTask?(processId: string): { id: string; status: string } | undefined;
    /** Look up a queue task by its task ID. Used to synthesize process records for pre-execution tasks. */
    getTask?(taskId: string): import('@plusplusoneplusplus/forge').QueuedTask | undefined;
    /** Remove only a queued task, without aborting its conversation. */
    cancelQueuedTask?(taskId: string): boolean;
    /** Cancel a running process by aborting its live AI session. */
    cancelProcess?(processId: string): Promise<void>;
    /** Steer a running process by injecting an immediate message into its SDK session. */
    steerProcess?(processId: string, message: string, steeringId?: string): Promise<boolean | SteeringBoundary>;
    /** Update the displayName of a queue task associated with a process. */
    updateTaskDisplayName?(processId: string, displayName: string, extras?: { customTitle?: string; lastMessagePreview?: string }): boolean;
    /** Subscribe to queue change events (e.g. task completed/failed) for task monitoring. */
    on?(event: 'queueChange', listener: (event: Record<string, unknown>) => void): void;
    /** Unsubscribe from queue change events. */
    off?(event: 'queueChange', listener: (event: Record<string, unknown>) => void): void;
    /** Answer a pending ask-user question. Returns true if the question was found and answered. */
    answerAskUserQuestion?(processId: string, questionId: string, answer: AskUserAnswerValue): Promise<boolean>;
    /** Skip a pending ask-user question. Returns true if the question was found and skipped. */
    skipAskUserQuestion?(processId: string, questionId: string): Promise<boolean>;
    /** Resolve a pending ask-user question batch. Returns true if every answer was accepted. */
    answerAskUserQuestions?(processId: string, batchId: string, answers: AskUserAnswerInput[]): Promise<boolean>;
}

// ============================================================================
// Response Helpers
// ============================================================================

import { sendJson, sendError } from '../shared/router';

/**
 * Write a JSON response with the correct Content-Type header.
 * @deprecated Use `sendJson(res, data, statusCode)` from `./shared/router` instead.
 */
export function sendJSON(res: http.ServerResponse, statusCode: number, data: unknown): void {
    sendJson(res, data, statusCode);
}

export { sendError };

// ============================================================================
// Request Helpers
// ============================================================================

/** Read and JSON-parse the request body. Rejects on invalid JSON with 400. */
export async function parseBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks).toString('utf-8').trim();
                if (!raw) { resolve({}); return; }
                resolve(JSON.parse(raw));
            } catch {
                reject(new Error('Invalid JSON'));
            }
        });
        req.on('error', reject);
    });
}

/** Valid exclude field values for the `exclude` query parameter. */
const VALID_EXCLUDE_FIELDS: Set<string> = new Set(['conversation', 'toolCalls']);
const VALID_INCLUDE_FIELDS: Set<string> = new Set(['children', 'fullPrompt', 'result']);

/** Valid AIProcessStatus values for validation. */
const VALID_STATUSES: Set<string> = new Set(['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']);

export function parseQueryParams(reqUrl: string): ProcessFilter {
    const parsed = url.parse(reqUrl, true);
    const query = parsed.query;
    const filter: ProcessFilter = {};

    if (typeof query.workspace === 'string' && query.workspace) {
        filter.workspaceId = query.workspace;
    }

    if (typeof query.status === 'string' && query.status) {
        const statuses = query.status
            .split(',')
            .map(s => s.trim())
            .filter(s => VALID_STATUSES.has(s)) as AIProcessStatus[];
        if (statuses.length > 0) {
            filter.status = statuses;
        }
    }

    if (typeof query.type === 'string' && query.type) {
        filter.type = query.type as AIProcessType;
    }

    if (typeof query.parentProcessId === 'string' && query.parentProcessId) {
        filter.parentProcessId = query.parentProcessId;
    }

    if (typeof query.since === 'string' && query.since) {
        const date = new Date(query.since);
        if (!isNaN(date.getTime())) {
            filter.since = date;
        }
    }

    if (typeof query.until === 'string' && query.until) {
        const date = new Date(query.until);
        if (!isNaN(date.getTime())) {
            filter.until = date;
        }
    }

    if (typeof query.limit === 'string' && query.limit) {
        const limit = parseInt(query.limit, 10);
        if (!isNaN(limit) && limit > 0) {
            filter.limit = limit;
        }
    }

    if (typeof query.offset === 'string' && query.offset) {
        const offset = parseInt(query.offset, 10);
        if (!isNaN(offset) && offset >= 0) {
            filter.offset = offset;
        }
    }

    if (query.archived === 'true' || query.archived === 'false') {
        filter.archived = query.archived === 'true';
    }

    if (typeof query.exclude === 'string' && query.exclude) {
        const excludeFields = query.exclude
            .split(',')
            .map(s => s.trim())
            .filter(s => VALID_EXCLUDE_FIELDS.has(s));
        if (excludeFields.length > 0) {
            filter.exclude = excludeFields;
        }
    }

    return filter;
}

/**
 * Parse the `?include=...` query parameter into a set of opt-in field names.
 * Used for fields that are *off* by default but the caller can request
 * (e.g. `?include=children` on /api/processes/:id to embed children, which
 * costs an extra SQL query and is unused by the chat detail panel).
 */
export function parseIncludeFields(reqUrl: string): Set<string> {
    const parsed = url.parse(reqUrl, true);
    const raw = parsed.query.include;
    if (typeof raw !== 'string' || !raw) return new Set();
    return new Set(
        raw.split(',').map(s => s.trim()).filter(s => VALID_INCLUDE_FIELDS.has(s)),
    );
}

/**
 * Strip heavy fields from a process for lightweight list responses.
 */
export function stripExcludedFields(process: any, exclude?: string[]): any {
    if (!exclude || exclude.length === 0) return process;

    if (exclude.includes('conversation')) {
        const { conversationTurns, fullPrompt, result, structuredResult, ...lightweight } = process;
        return lightweight;
    }

    if (exclude.includes('toolCalls')) {
        if (process.conversationTurns) {
            const turnsWithoutTools = process.conversationTurns.map((turn: any) => {
                const { toolCalls, ...turnWithoutTools } = turn;
                return turnWithoutTools;
            });
            return { ...process, conversationTurns: turnsWithoutTools };
        }
    }

    return process;
}

// ============================================================================
// Route Registration (thin aggregator)
// ============================================================================

/**
 * Mutates the `routes` array in-place.
 */
export function registerApiRoutes(
    routes: Route[], store: ProcessStore, bridge?: QueueExecutorBridge,
    dataDir?: string, getWsServer?: () => ProcessWebSocketServer | undefined,
    db?: NativeDatabase, cronEnabled?: boolean,
    getLiveFeatureFlags?: ApiRouteContext['getLiveFeatureFlags'],
    activeWorkspaceTracker?: ActiveWorkspaceTracker,
    toolInventoryStore?: ApiRouteContext['toolInventoryStore'],
    createCopilotMcpClient?: ApiRouteContext['createCopilotMcpClient'],
    mcpTokenStore?: ApiRouteContext['mcpTokenStore'],
    prepareChatWorkspace?: ApiRouteContext['prepareChatWorkspace'],
): void {
    // Wrap routes.push to automatically log API mutations (POST/PATCH/DELETE).
    const MUTATION_METHODS = new Set(['POST', 'PATCH', 'DELETE']);
    const _origPush = routes.push.bind(routes);
    (routes as any).push = (...items: Route[]) => {
        for (const route of items) {
            const method = (route.method || 'GET').toUpperCase();
            if (MUTATION_METHODS.has(method)) {
                const orig = route.handler;
                _origPush({
                    ...route,
                    handler: async (req: http.IncomingMessage, res: http.ServerResponse, match?: RegExpMatchArray) => {
                        const pathname = url.parse(req.url || '/').pathname || '/';
                        const parts = pathname.split('/').filter(Boolean);
                        const resource = parts[1] || 'unknown';
                        const id = parts[2] ? decodeURIComponent(parts[2]) : undefined;
                        getServerLogger().info(
                            { method, resource, ...(id !== undefined ? { id } : {}) },
                            'API mutation'
                        );
                        return orig(req, res, match);
                    },
                });
            } else {
                _origPush(route);
            }
        }
        return routes.length;
    };

    try {
        const gitOpsStore = new GitOpsStore({ dataDir: dataDir ?? undefined });
        gitOpsStore.markStaleRunningJobs().catch(() => {});

        const resolvedDb = db ?? store.getDatabase();

        const ctx: ApiRouteContext = {
            routes,
            store,
            bridge,
            dataDir,
            getWsServer,
            activeWorkspaceTracker: activeWorkspaceTracker ?? new ActiveWorkspaceTracker(),
            toolInventoryStore,
            createCopilotMcpClient,
            mcpTokenStore,
            gitOpsStore,
            db: resolvedDb,
            cronEnabled,
            getLiveFeatureFlags,
            prepareChatWorkspace,
        };

        registerApiWorkspaceRoutes(ctx);
        registerDashboardActiveWorkspaceRoutes(ctx);
        registerApiGitRoutes(ctx);
        registerApiFsRoutes(routes, { dataDir: dataDir ?? undefined, workspaceProvider: store });
        registerApiProcessRoutes(ctx);
        registerCommitChatRoutes(ctx);
        registerPrChatRoutes(ctx);
        registerWorkItemChatRoutes(ctx);
        registerNoteChatBindingRoutes(ctx);

        // Register global skill routes first so /skills/all is matched
        // before the catch-all /skills/:name pattern in repo skill routes
        if (dataDir) {
            registerGlobalSkillRoutes(routes, store, dataDir);
        }
        registerSkillRoutes(routes, store, dataDir);
    } finally {
        (routes as any).push = _origPush;
    }
}

// ============================================================================
// Utility helpers (exported for use by other modules)
// ============================================================================

/** Run a git command asynchronously using an args array (WSL-aware via forge execGitAsync, non-blocking). */
export async function execGitArgsAsync(args: string[], cwd: string): Promise<string> {
    return (await execGitAsync(args, cwd, { timeout: 5000, maxBuffer: GIT_MAX_BUFFER })).trim();
}

/**
 * Read a file's content from a specific commit, falling back to the first
 * parent for deleted files.
 *
 * On the native path the blob comes out of the object database rather than off
 * `git show`'s stdout, so the content keeps the trailing newline every command
 * that crosses the boundary drops. The one consumer splits on `\n` and pops
 * the empty last element, so a restored newline changes nothing it renders —
 * and a file that genuinely ends without one is no longer spelled the same as
 * one that does. A revision or path that names nothing resolves with `null`
 * instead of exiting non-zero, which is what drives the `<hash>^` fallback.
 *
 * A repository reached through WSL keeps its `git show` pair: the addon runs
 * git on the host and never learns the distro exists, and the UNC spelling
 * that reaches here is not a path it can open.
 */
export async function readGitFileAtCommit(hash: string, filePath: string, cwd: string): Promise<{ content: string; resolvedRef: string }> {
    const revsToTry = [hash, `${hash}^`];
    let lastError: unknown;

    if (resolveWorkspaceExecutionContext(cwd).kind === 'wsl') {
        for (const rev of revsToTry) {
            const resolvedRef = `${rev}:${filePath}`;
            try {
                const content = await execGitAsync(['show', resolvedRef], cwd, { timeout: 5000, maxBuffer: GIT_MAX_BUFFER });
                return { content, resolvedRef };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError instanceof Error ? lastError : new Error('Failed to read git file content');
    }

    const git = loadNativeGit();
    for (const rev of revsToTry) {
        try {
            const content = await git.gitFileContentAtCommit(cwd, rev, filePath);
            if (content !== null) {
                return { content, resolvedRef: `${rev}:${filePath}` };
            }
        } catch (error) {
            lastError = error;
        }
    }

    if (lastError instanceof Error) { throw lastError; }
    throw new Error(`git show ${hash}:${filePath} failed: path does not exist at ${hash} or ${hash}^`);
}

/**
 * @deprecated Use `detectRemoteUrl` imported from `@plusplusoneplusplus/forge`.
 */
export { detectRemoteUrl } from '@plusplusoneplusplus/forge';
export { normalizeRemoteUrl } from '@plusplusoneplusplus/coc-shared';

/** Discover pipeline packages in a directory. Each subdirectory with a pipeline.yaml is a package. */
export async function discoverPipelines(pipelinesDir: string): Promise<Array<{ name: string; path: string }>> {
    try {
        const dirStat = await fs.promises.stat(pipelinesDir).catch(() => undefined);
        if (!dirStat || !dirStat.isDirectory()) {
            return [];
        }
        const entries = await fs.promises.readdir(pipelinesDir, { withFileTypes: true });
        const pipelines: Array<{ name: string; path: string }> = [];
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const yamlPath = path.join(pipelinesDir, entry.name, 'pipeline.yaml');
                const yamlExists = await fs.promises.access(yamlPath).then(() => true).catch(() => false);
                if (yamlExists) {
                    pipelines.push({ name: entry.name, path: path.join(pipelinesDir, entry.name) });
                }
            }
        }
        return pipelines;
    } catch {
        return [];
    }
}
