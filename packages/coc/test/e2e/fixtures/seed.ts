/**
 * Helpers to populate processes and workspaces. Workspaces and chats go over
 * the server's API; raw process records (no API writes them) go straight into
 * the store of the server at that URL.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { isQueueWireRequest, queueRequest } from '../../helpers/queue-rpc-request';
import { isWorkspaceWireRequest, workspaceRequest } from '../../helpers/workspace-rpc-request';
import { isRepoGroupWireRequest, repoGroupRequest } from '../../helpers/repo-group-rpc-request';
import { chatReadsRequest, isChatReadUrl } from '../../helpers/chat-reads-rpc-request';
import { chatMessageRequest, isChatMessageWireRequest } from '../../helpers/chat-message-rpc-request';
import { patchProcess as patchProcessRecord, seedProcess as seedProcessRecord } from '../../helpers/seed-process';
import type { ProcessStore } from '@plusplusoneplusplus/forge';

/** The store of each running fixture server, by its URL. */
const storesByUrl = new Map<string, ProcessStore>();

/** Let the seed helpers write records for the server at `baseURL` (the server fixture calls this). */
export function registerSeedStore(baseURL: string, store: ProcessStore): () => void {
    storesByUrl.set(baseURL, store);
    return () => { storesByUrl.delete(baseURL); };
}

function storeFor(baseURL: string): ProcessStore {
    const store = storesByUrl.get(new URL(baseURL).origin);
    if (!store) {throw new Error(`No fixture server store for ${baseURL}`);}
    return store;
}

/** Make an HTTP request and return { status, body }. */
export function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
    // The queue read/control routes are gone: run the old wire over ChatService.
    if (isQueueWireRequest(url, options.method)) {return queueRequest(url, url, options);}
    // So are the workspace registry routes: run that wire over ProjectService.
    if (isWorkspaceWireRequest(url, options.method)) {return workspaceRequest(url, options);}
    if (isRepoGroupWireRequest(url, options.method)) {return repoGroupRequest(url, options);}
    // So are the chat read routes (GET /api/processes[/:id[/turns]], summaries, search).
    if (isChatReadUrl(url, options.method)) {return chatReadsRequest(url, options) as Promise<{ status: number; body: string }>;}
    // So is sending a message (ChatService.SendMessage).
    if (isChatMessageWireRequest(url, options.method)) {return chatMessageRequest(url, options) as Promise<{ status: number; body: string }>;}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: {
                    'Content-Type': 'application/json',
                    ...options.headers,
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            },
        );
        req.on('error', reject);
        // In one go, so that it carries its length as a browser's does: coc-server leaves chunked calls to Node.
        req.end(options.body);
    });
}

/** Write server settings (SettingService, SERVER scope; keys are dot paths). */
export function updateServerSettings(
    baseUrl: string,
    values: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
    return request(`${baseUrl}/rpc/coc.v1.SettingService/UpdateSettings`, {
        method: 'POST',
        body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values }),
    });
}

/** Merge into the user's global preferences (SettingService, USER scope). */
export function patchUserSettings(
    baseUrl: string,
    values: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
    return request(`${baseUrl}/rpc/coc.v1.SettingService/UpdateSettings`, {
        method: 'POST',
        body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_USER' }, values }),
    });
}

/** Merge into one workspace's preferences (SettingService, WORKSPACE scope). */
export function patchWorkspaceSettings(
    baseUrl: string,
    workspaceId: string,
    values: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
    return request(`${baseUrl}/rpc/coc.v1.SettingService/UpdateSettings`, {
        method: 'POST',
        body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: workspaceId }, values }),
    });
}

/** Read one workspace's preferences (SettingService, WORKSPACE scope). */
export async function getWorkspaceSettings(baseUrl: string, workspaceId: string): Promise<Record<string, any>> {
    const res = await request(`${baseUrl}/rpc/coc.v1.SettingService/GetSettings`, {
        method: 'POST',
        body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: workspaceId } }),
    });
    if (res.status !== 200) {throw new Error(`GetSettings failed: ${res.status} ${res.body}`);}
    return JSON.parse(res.body).values ?? {};
}

export interface ProcessOverrides {
    status?: string;
    type?: string;
    workspaceId?: string;
    promptPreview?: string;
    parentProcessId?: string;
    [key: string]: unknown;
}

/** Seed a single process record into the fixture server's store. Returns it in its JSON shape. */
export async function seedProcess(
    baseURL: string,
    id: string,
    overrides: ProcessOverrides = {},
): Promise<Record<string, unknown>> {
    const proc = await seedProcessRecord(storeFor(baseURL), {
        id,
        promptPreview: overrides.promptPreview ?? `Process ${id}`,
        fullPrompt: `Full prompt for ${id}`,
        status: overrides.status ?? 'running',
        startTime: new Date().toISOString(),
        type: overrides.type ?? 'clarification',
        ...overrides,
    });
    return JSON.parse(JSON.stringify(proc));
}

/** Write raw fields (status, result, ...) of a process record in the fixture server's store. */
export async function patchProcess(baseURL: string, id: string, fields: Record<string, unknown>): Promise<void> {
    await patchProcessRecord(storeFor(baseURL), id, fields);
}

/** The agent's own id of a chat's session. */
export async function sessionOf(baseURL: string, id: string): Promise<string | undefined> {
    return (await storeFor(baseURL).getProcess(id))?.sdkSessionId;
}

/** Seed multiple processes. Returns array of created processes. */
export async function seedProcesses(
    baseURL: string,
    count: number,
    overrides: ProcessOverrides = {},
): Promise<Record<string, unknown>[]> {
    const results: Record<string, unknown>[] = [];
    for (let i = 1; i <= count; i++) {
        const result = await seedProcess(baseURL, `proc-${i}`, {
            promptPreview: `Test Process ${i}`,
            ...overrides,
        });
        results.push(result);
    }
    return results;
}

// ---------------------------------------------------------------------------
// Queue Task Helpers
// ---------------------------------------------------------------------------

export interface QueueTaskOverrides {
    type?: string;
    priority?: string;
    status?: string;
    displayName?: string;
    payload?: Record<string, unknown>;
    config?: {
        model?: string;
        timeoutMs?: number;
        retryOnFailure?: boolean;
        retryAttempts?: number;
    };
    repoId?: string;
    [key: string]: unknown;
}

/** Seed a single queue task via POST /api/queue.  Returns the created task. */
export async function seedQueueTask(
    baseURL: string,
    overrides: QueueTaskOverrides = {},
): Promise<Record<string, unknown>> {
    const taskSpec = {
        type: overrides.type ?? 'chat',
        priority: overrides.priority ?? 'normal',
        displayName: overrides.displayName,
        payload: overrides.payload ?? { prompt: 'Test task prompt' },
        config: overrides.config,
        repoId: overrides.repoId,
        ...overrides,
    };

    const body = JSON.stringify(taskSpec);
    const res = await request(`${baseURL}/api/queue`, { method: 'POST', body });

    if (res.status !== 201) {
        throw new Error(`Failed to seed queue task: ${res.status} ${res.body}`);
    }

    const json = JSON.parse(res.body);
    return json.task ?? json;
}

/** Seed multiple queue tasks, one CreateChat each, in order.  Returns created tasks. */
export async function seedQueueTasks(
    baseURL: string,
    tasks: QueueTaskOverrides[],
): Promise<Record<string, unknown>[]> {
    const created: Record<string, unknown>[] = [];
    for (const t of tasks) {
        const body = JSON.stringify({
            type: t.type ?? 'chat',
            priority: t.priority ?? 'normal',
            displayName: t.displayName,
            payload: t.payload ?? { prompt: 'Bulk task prompt' },
            config: t.config,
            repoId: t.repoId,
            ...t,
        });
        const res = await request(`${baseURL}/api/queue`, { method: 'POST', body });
        if (res.status !== 201) {
            throw new Error(`Failed to seed queue task: ${res.status} ${res.body}`);
        }
        const json = JSON.parse(res.body);
        created.push(json.task ?? json);
    }
    return created;
}

/** Append conversation turns to an existing process record in the fixture server's store. */
export async function seedConversationTurns(
    baseURL: string,
    processId: string,
    turns: Array<{
        type: 'user' | 'assistant' | 'tool';
        content: string;
        timestamp?: string;
        tool?: string;
        toolInput?: string;
        toolOutput?: string;
    }>,
): Promise<void> {
    const store = storeFor(baseURL);
    const process = await store.getProcess(processId);
    if (!process) {
        throw new Error(`Process ${processId} not found`);
    }
    const existing = process.conversationTurns ?? [];
    await store.updateProcess(processId, {
        conversationTurns: [
            ...existing,
            ...turns.map((turn, i) => ({
                role: turn.type === 'user' ? 'user' as const : 'assistant' as const,
                content: turn.content,
                timestamp: new Date(turn.timestamp ?? Date.now()),
                turnIndex: existing.length + i,
                timeline: [],
            })),
        ],
    });
}

// ---------------------------------------------------------------------------
// Workspace Helpers
// ---------------------------------------------------------------------------

export function normalizeTestWorkspacePath(rootPath: string): string {
    // On Windows the root paths /tmp and /ws cannot exist literally, so we
    // remap them under os.tmpdir(). On Linux/macOS CI runners the user
    // typically lacks permission to create a top-level /ws directory, so we
    // remap those there as well; only the bare /tmp path is left alone since
    // it is the system temp directory on POSIX.
    const normalized = rootPath.replace(/\\/g, '/');

    if (process.platform === 'win32') {
        if (normalized === '/tmp') {
            return os.tmpdir();
        }
        if (normalized.startsWith('/tmp/')) {
            return path.join(os.tmpdir(), ...normalized.split('/').slice(2));
        }
    }

    if (normalized === '/ws') {
        return path.join(os.tmpdir(), 'ws');
    }
    if (normalized.startsWith('/ws/')) {
        return path.join(os.tmpdir(), 'ws', ...normalized.split('/').slice(2));
    }

    return rootPath;
}

export async function seedWorkspace(
    baseURL: string,
    id: string,
    name: string,
    rootPath?: string,
    color?: string,
): Promise<Record<string, unknown>> {
    const normalizedRootPath = normalizeTestWorkspacePath(rootPath ?? `/ws/${name}`);
    fs.mkdirSync(normalizedRootPath, { recursive: true });

    const payload: Record<string, string> = {
        id,
        name,
        rootPath: normalizedRootPath,
    };
    if (color) payload.color = color;
    const body = JSON.stringify(payload);
    const res = await request(`${baseURL}/api/workspaces`, { method: 'POST', body });
    return JSON.parse(res.body);
}
