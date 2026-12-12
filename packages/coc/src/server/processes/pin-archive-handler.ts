/**
 * HTTP API routes for managing pinned and archived state of processes.
 * Delegates to SqliteProcessStore's pin/archive methods.
 */

import { sendJSON } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import type { Route } from '../types';
import type { ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import { projectProcessIndexBotControl } from './bot-control-read-model';
import { projectQueueJobModes } from '../shared/queue-job-mode';

// ============================================================================
// Types
// ============================================================================

/** Narrow interface for the pin/archive store methods. */
export interface PinArchiveStore extends Pick<ProcessStore, 'getDatabase'>, Partial<Pick<ProcessStore, 'getProcess' | 'updateProcess'>> {
    pinProcess(id: string, pinnedAt: string): void;
    unpinProcess(id: string): void;
    archiveProcess(id: string): void;
    unarchiveProcess(id: string): void;
    archiveProcesses(ids: string[]): void;
    unarchiveProcesses(ids: string[]): void;
    getPinnedProcesses(workspaceId: string): ProcessIndexEntry[];
}

// ============================================================================
// Route registration
// ============================================================================

export function registerPinArchiveRoutes(
    routes: Route[], store: PinArchiveStore, getBotManagedConversationsEnabled?: () => boolean,
): void {
    // PATCH /api/processes/:id/pin — toggle or set pinned_at
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)\/pin$/,
        handler: async (_req, res, match) => {
            const processId = decodeURIComponent(match![1]);
            const body = await parseBodyOrReject(_req, res);
            if (body === null) return;

            const pinned = (body as any).pinned;
            if (pinned === false) {
                store.unpinProcess(processId);
                sendJSON(res, 200, { id: processId, pinnedAt: null });
            } else {
                const pinnedAt = new Date().toISOString();
                store.pinProcess(processId, pinnedAt);
                // Auto-unarchive: a pinned chat should always be visible
                store.unarchiveProcess(processId);
                sendJSON(res, 200, { id: processId, pinnedAt, archived: false });
            }
        },
    });

    // PATCH /api/processes/:id/archive — toggle or set archived
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)\/archive$/,
        handler: async (_req, res, match) => {
            const processId = decodeURIComponent(match![1]);
            const body = await parseBodyOrReject(_req, res);
            if (body === null) return;

            const archived = (body as any).archived;
            if (archived === false) {
                store.unarchiveProcess(processId);
                sendJSON(res, 200, { id: processId, archived: false });
            } else {
                store.archiveProcess(processId);
                sendJSON(res, 200, { id: processId, archived: true });
            }
        },
    });

    // PATCH /api/processes/:id/resolve — Projects look: mark a finished chat
    // resolved or reopen it (metadata.threadResolution = {resolved, at: now}).
    // A turn after `at` shows the chat in its live state again.
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/processes\/([^/]+)\/resolve$/,
        handler: async (_req, res, match) => {
            const processId = decodeURIComponent(match![1]);
            const body = await parseBodyOrReject(_req, res);
            if (body === null) return;
            const resolved = (body as { resolved?: unknown }).resolved;
            if (typeof resolved !== 'boolean') {
                sendJSON(res, 400, { error: 'Body must contain resolved: boolean' });
                return;
            }
            const process = await store.getProcess?.(processId);
            if (!process || !store.updateProcess) {
                sendJSON(res, 404, { error: 'Process not found' });
                return;
            }
            const resolution = { resolved, at: new Date().toISOString() };
            await store.updateProcess(processId, { metadata: { ...(process.metadata ?? {}), threadResolution: resolution } as typeof process.metadata });
            sendJSON(res, 200, { id: processId, resolution });
        },
    });

    // POST /api/processes/archive — batch archive
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/archive$/,
        handler: async (_req, res) => {
            const body = await parseBodyOrReject(_req, res);
            if (body === null) return;

            const ids = (body as any).ids;
            if (!Array.isArray(ids) || ids.some((id: unknown) => typeof id !== 'string')) {
                sendJSON(res, 400, { error: 'Body must contain ids: string[]' });
                return;
            }
            store.archiveProcesses(ids);
            sendJSON(res, 200, { archived: ids });
        },
    });

    // POST /api/processes/unarchive — batch unarchive
    routes.push({
        method: 'POST',
        pattern: /^\/api\/processes\/unarchive$/,
        handler: async (_req, res) => {
            const body = await parseBodyOrReject(_req, res);
            if (body === null) return;

            const ids = (body as any).ids;
            if (!Array.isArray(ids) || ids.some((id: unknown) => typeof id !== 'string')) {
                sendJSON(res, 400, { error: 'Body must contain ids: string[]' });
                return;
            }
            store.unarchiveProcesses(ids);
            sendJSON(res, 200, { unarchived: ids });
        },
    });

    // GET /api/workspaces/:id/pinned — get pinned processes for a workspace
    routes.push({
        method: 'GET',
        pattern: /^\/api\/workspaces\/([^/]+)\/pinned$/,
        handler: async (_req, res, match) => {
            const workspaceId = decodeURIComponent(match![1]);
            const entries = store.getPinnedProcesses(workspaceId);
            const jobs = entries.map(entry => ({
                ...entry, repoId: workspaceId, processId: entry.id, payload: { mode: entry.mode },
            }));
            const modes = projectQueueJobModes(store, jobs);
            const enabled = getBotManagedConversationsEnabled?.() === true;
            sendJSON(res, 200, { entries: entries.map((entry, index) => ({
                ...projectProcessIndexBotControl(entry, enabled),
                ...(entry.type === 'chat' ? { executionMode: modes.get(jobs[index]) ?? null } : {}),
            })) });
        },
    });
}
