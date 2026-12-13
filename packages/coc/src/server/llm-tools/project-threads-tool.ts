/**
 * `project_threads` — a project orchestrator's read-only view of its threads.
 *
 * Lists the chats the orchestrator started in the project folder (its
 * `parent_process_id` children) and the project's sandbox chats (one fresh
 * worktree set per thread). Offered only on orchestrator turns.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-client';

export const PROJECT_THREADS_TOOL_NAME = 'project_threads';

/** Server-bound project thread capability (sandbox-backed threads). */
export interface ProjectThreadsCapability {
    /**
     * Start a thread in a fresh project sandbox. Resolves `undefined` when the
     * project runs its chats in the project folder instead.
     */
    start(input: {
        projectId: string;
        /** Orchestrator chat starting the thread; absent for outside MCP clients. */
        parentProcessId?: string;
        content: string;
        mode: 'ask' | 'autopilot';
        provider?: string;
        model?: string;
        reasoningEffort?: string;
        effortTier?: string;
        title?: string;
        /** Repo URLs instead of the project's members. */
        repos?: Array<{ url: string; baseRef?: string; readOnly?: boolean }>;
        /** `local` or a remote server id instead of the project's "Run chats on". */
        serverId?: string;
    }): Promise<RemoteProjectChat | undefined>;
    /** The project's sandbox chats, newest first. */
    list(projectId: string): Promise<RemoteProjectChat[]>;
}

export interface ProjectThreadRow {
    title: string;
    /** Set once the thread's chat exists; use it with `get_conversation` / `send_message`. */
    processId?: string;
    /** Sandbox thread link id. */
    threadId?: string;
    where: 'project folder' | 'sandbox';
    status: string;
    pullRequests?: RemoteProjectChat['pullRequests'];
    error?: string;
}

export function createProjectThreadsTool(deps: {
    projectId: string;
    orchestratorProcessId: string;
    store: ProcessStore;
    threads: Pick<ProjectThreadsCapability, 'list'>;
}): Tool<Record<string, never>> {
    return defineTool<Record<string, never>>(PROJECT_THREADS_TOOL_NAME, {
        description: 'List this project\'s threads (the chats you started) with their state, processId and pull requests. Read-only.',
        parameters: { type: 'object', properties: {} },
        handler: async (): Promise<{ threads: ProjectThreadRow[] } | { error: string }> => {
            try {
                return { threads: await listProjectThreads(deps) };
            } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
            }
        },
    });
}

export async function listProjectThreads(deps: {
    projectId: string;
    orchestratorProcessId: string;
    store: ProcessStore;
    threads: Pick<ProjectThreadsCapability, 'list'>;
}): Promise<ProjectThreadRow[]> {
    const rows: ProjectThreadRow[] = [];
    const local = await deps.store.getAllProcesses({ parentProcessId: deps.orchestratorProcessId, limit: 200 });
    for (const proc of local) {
        rows.push({
            title: proc.customTitle || proc.promptPreview || proc.id,
            processId: proc.id,
            where: 'project folder',
            status: proc.status,
        });
    }
    for (const link of await deps.threads.list(deps.projectId)) {
        rows.push({
            title: link.title,
            threadId: link.id,
            ...(link.processId ? { processId: link.processId } : {}),
            where: 'sandbox',
            status: link.pendingAskUserCount ? 'waiting for the user' : link.chatStatus ?? link.state,
            ...(link.pullRequests?.length ? { pullRequests: link.pullRequests } : {}),
            ...(link.error ? { error: link.error } : {}),
        });
        // Chats the thread started inside its sandbox.
        for (const chat of link.sandboxChats ?? []) {
            rows.push({
                title: chat.title || chat.promptPreview || chat.processId,
                threadId: link.id,
                processId: chat.processId,
                where: 'sandbox',
                status: chat.pendingAskUserCount ? 'waiting for the user' : chat.status,
            });
        }
    }
    return rows;
}
