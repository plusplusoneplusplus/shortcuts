/**
 * `project_threads` — a project orchestrator's read-only view of its threads.
 *
 * Lists what the project's Threads tab lists: every chat the project owns
 * (started by the orchestrator, by the user, or by another thread, and chats
 * moved in from member repos), except the orchestrator itself, and the
 * project's sandbox chats with the chats they started. Each row says whether
 * it is resolved; open threads come in full, resolved ones as a count unless
 * asked for (paged). Archived chats (see `resolved-thread-archiver.ts`) are
 * left out of the list and only counted. Offered only on orchestrator turns.
 * The listing and its digest are native (`rust/core/src/llm_tools/threads.rs`).
 */

import type { Tool } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { RemoteProjectChat } from '@plusplusoneplusplus/coc-shared/coc';
import { callNativeTool, callNativeToolSync, nativeTool, type NativeToolBinding } from './native-tool';

export const PROJECT_THREADS_TOOL_NAME = 'project_threads';

/** Server-bound project thread capability (sandbox-backed threads). */
export interface ProjectThreadsCapability {
    /**
     * Start a thread in a fresh project sandbox. Resolves `undefined` when the
     * project runs its chats in the project folder and a sandbox is not required,
     * or when `mainWorkspaceId` is not one of its repos with a remote URL.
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
        /** Use a local sandbox when the project has no configured sandbox host. */
        requireSandbox?: boolean;
        /** Images (`img_…` ids) from the `parentProcessId` chat for the first message. */
        imageIds?: string[];
        /**
         * A repo the caller named (workspace id). A project repo with a remote
         * URL is checked out first; any other folder resolves `undefined`.
         */
        mainWorkspaceId?: string;
    }): Promise<RemoteProjectChat | undefined>;
    /** The project's sandbox chats, newest first. */
    list(projectId: string): Promise<RemoteProjectChat[]>;
    /**
     * The thread id when a chat (`serverId` `local` for this server's sandboxes)
     * is a project thread that reports each finished run back to
     * `parentProcessId`; undefined otherwise. Called as that chat sends the
     * thread a follow-up: a thread resolved since then reports again.
     */
    reportingThread?(projectId: string, target: { serverId: string; workspaceId: string; processId: string; parentProcessId: string }): string | undefined;
    /**
     * Where a thread of this project runs on another server, by its chat id
     * (`serverId` and `workspaceId` narrow the match); undefined when the
     * project has no such remote thread.
     */
    remoteThread?(projectId: string, target: { processId: string; serverId?: string; workspaceId?: string }): { serverId: string; workspaceId: string; processId: string } | undefined;
}

export interface ProjectThreadRow {
    title: string;
    /** Set once the thread's chat exists; use it with `get_conversation` / `send_message`. */
    processId?: string;
    /** Sandbox thread link id. */
    threadId?: string;
    /** The chat that started this one, when another chat did. */
    startedBy?: string;
    where: 'project folder' | 'sandbox';
    /** Sandbox threads: the server it runs on (`local` or a remote id) and its sandbox id, for manage_sandbox. */
    server?: string;
    sandbox?: string;
    status: string;
    resolved: boolean;
    /** Last activity (ISO), when known. */
    activityAt?: string;
    pullRequests?: RemoteProjectChat['pullRequests'];
    error?: string;
    /** Whether its finished runs are handed back to the chat that started it. */
    report?: RemoteProjectChat['report'];
}

/** The project's Projects-look bookkeeping: when it was adopted and per-thread Resolve / Reopen marks. */
export interface ProjectThreadMarks {
    adoptedAt?: string;
    threadMarks?: Record<string, { resolved: boolean; at: string }>;
    /** Chats a project pause stopped mid-turn: listed as paused, not as resolved. */
    pausedChats?: string[];
}

export interface ProjectThreadsDeps {
    projectId: string;
    orchestratorProcessId: string;
    store: ProcessStore;
    threads: Pick<ProjectThreadsCapability, 'list'>;
    /** The project's adoptedAt and thread marks; absent counts only explicit Resolve marks. */
    readMarks?: () => ProjectThreadMarks | undefined;
    /** Another local project, for `project`: undefined when it is not a project on this server. */
    otherProject?: (projectId: string) => Promise<{ orchestratorProcessId?: string; readMarks?: () => ProjectThreadMarks | undefined } | undefined>;
}

export interface ProjectThreadsArgs {
    /** Another project on this server (id from list_projects); read-only. */
    project?: string;
    include_resolved?: boolean;
    offset?: number;
    limit?: number;
}

function threadsBinding(deps: ProjectThreadsDeps): NativeToolBinding {
    const { projectId, orchestratorProcessId, store, threads } = deps;
    return {
        served: true,
        context: () => ({ projectId, orchestratorProcessId, can: { summaries: !!store.getProcessSummaries } }),
        host: {
            'chats.summaries': filter => store.getProcessSummaries!(filter),
            'chats.children': async parentProcessId => (await store.getAllProcesses({ parentProcessId, limit: 200 }))
                .map(({ id, status, startTime, promptPreview, customTitle, title, archived }) => ({ id, status, startTime, promptPreview, parentProcessId, customTitle, title, archived })),
            'threads.list': id => threads.list(id),
            // For `coc-server`, when the chat of `projects.other` has no record yet.
            'projects.orchestrator': async id => (await deps.otherProject?.(id))?.orchestratorProcessId,
        },
        invocationHost: () => {
            let { readMarks } = deps;
            return {
                'threads.marks': () => readMarks?.(),
                'projects.other': async id => {
                    const other = await deps.otherProject?.(id);
                    if (other) readMarks = other.readMarks;
                    return other && { orchestratorProcessId: other.orchestratorProcessId };
                },
            };
        },
    };
}

export function createProjectThreadsTool(deps: ProjectThreadsDeps): Tool<ProjectThreadsArgs> {
    return nativeTool<ProjectThreadsArgs>(PROJECT_THREADS_TOOL_NAME, threadsBinding(deps));
}

export function listProjectThreads(deps: ProjectThreadsDeps): Promise<ProjectThreadRow[]> {
    const { host, context } = threadsBinding(deps);
    return callNativeTool('threads.list', {}, { context, host: { ...host, 'threads.marks': () => deps.readMarks?.() } });
}

/**
 * Same rule as the Threads tab's Resolved stage: cancelled, or finished (done
 * or failed) with no activity after its cutoff, which is its own Resolve mark
 * (none after a Reopen), else the project's adoptedAt.
 */
export function isResolvedThread(
    state: { status: string; activityAt?: string; mark?: { resolved: boolean; at: string } },
    adoptedAt?: string,
): boolean {
    return callNativeToolSync('threads.isResolved', { ...state, adoptedAt });
}

/** One listed thread as the orchestrator last saw it (what a later turn diffs against). */
export interface ProjectThreadsDigestEntry {
    id: string;
    title: string;
    state: string;
}

/** What a digest of `rows` lists, for diffing the next turn's list against. */
export function projectThreadsDigestEntries(rows: readonly ProjectThreadRow[], now: number = Date.now()): ProjectThreadsDigestEntry[] {
    return callNativeToolSync('threads.digestEntries', { rows, now });
}

/** A short list of the project's threads for the start of an orchestrator turn; empty when there is nothing to list. */
export function formatProjectThreadsDigest(rows: readonly ProjectThreadRow[], now: number = Date.now()): string {
    return callNativeToolSync('threads.digest', { rows, now });
}

/** Only what changed in the thread list since `previous`, the list the chat already has; empty when nothing did. */
export function formatProjectThreadsDigestDelta(
    rows: readonly ProjectThreadRow[], previous: readonly ProjectThreadsDigestEntry[], now: number = Date.now(),
): string {
    return callNativeToolSync('threads.digestDelta', { rows, previous, now });
}
