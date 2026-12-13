/**
 * GET /api/workspaces/:id/pinned: a workspace's pinned chats. Pinning,
 * archiving and resolving are ChatService.UpdateChat (processes/chat-updates.ts).
 */

import { sendJSON } from '../core/api-handler';
import type { Route } from '../types';
import type { ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import { projectProcessIndexBotControl } from './bot-control-read-model';
import { projectQueueJobModes } from '../shared/queue-job-mode';

// ============================================================================
// Types
// ============================================================================

/** Narrow interface for the pinned-list store methods. */
export interface PinArchiveStore extends Pick<ProcessStore, 'getDatabase'> {
    getPinnedProcesses(workspaceId: string): ProcessIndexEntry[];
}

// ============================================================================
// Route registration
// ============================================================================

export function registerPinArchiveRoutes(
    routes: Route[], store: PinArchiveStore, getBotManagedConversationsEnabled?: () => boolean,
): void {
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
