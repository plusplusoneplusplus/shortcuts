/**
 * Project usage (ProjectService.GetProjectUsage): token usage, PRs and files
 * of one project. Local chats are summed from each chat's stored cumulative
 * usage; threads on remote servers are asked with the same RPC (chat_ids)
 * on their own server. coc-native does the sums (`project_activity/usage.rs`).
 */

import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import {
    folderSize, mergeProjectUsage, ProjectChatsStore, summarizeProjectUsage, type ProjectUsage, type UsageChat,
} from '@plusplusoneplusplus/coc-native';
import type { StoredTokenUsageTurn } from '@plusplusoneplusplus/coc-native';
import { PullRequestState } from '@plusplusoneplusplus/coc-api';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import { CanvasStore } from '../canvas/canvas-store';
import { artifactKindOf } from '../artifacts/artifact-types';
import { projectFilesRoot } from './repo-group-workspace';

export type { ProjectUsage, ProjectUsageThread as UsageThread } from '@plusplusoneplusplus/coc-native';

/** Most chat ids one GetProjectUsage call takes. */
export const PROJECT_USAGE_MAX_CHAT_IDS = 500;

/** A project thread running on this server, in its own (sandbox) workspace. */
export interface LocalUsageThread {
    workspaceId: string;
    /** The sandbox thread link. */
    linkId?: string;
}

/** A project thread on another server. */
export interface RemoteUsageThread {
    linkId?: string;
    serverId: string;
    serverLabel?: string;
    /** Set while the server is reachable. */
    baseUrl?: string;
    processId?: string;
    title?: string;
    workspaceId: string;
    pullRequests?: number;
    /** Of pullRequests, the merged ones (from the sandbox listing). */
    mergedPullRequests?: number;
}

export interface ProjectUsageDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getAllProcesses' | 'getDatabase'>;
    localThreads?(projectId: string): Promise<LocalUsageThread[]>;
    remoteThreads?(projectId: string): Promise<RemoteUsageThread[]>;
    /**
     * The project chat's id. Only that chat is labeled the project chat; other
     * chats in the project folder are threads run in place. Without it, every
     * chat in the project folder counts as the project chat.
     */
    projectChatId?(projectId: string): string | undefined;
    /** Ask a remote server for the usage of some of its chats. */
    remoteUsage?(baseUrl: string, chatIds: string[], days: number): Promise<ProjectUsage>;
    /** The PRs a chat opened, with state and diff size as last read (ChatPullRequests). */
    pullRequests?: {
        forChat(chatId: string): Array<{ state: number; diffStats?: { additions: number; deletions: number } }>;
        refresh(): Promise<void>;
    };
    /** Artifacts in a workspace, each with the chat that published it. Default: the canvas store. */
    artifactsIn?(workspaceId: string): Array<{ processId?: string }>;
    now?: () => number;
}

/** The threads whose chats a project's usage counts, those on other servers with that server's answer. */
export interface ProjectUsageThreads {
    local: LocalUsageThread[];
    /** Without `usage`, the server could not be asked. */
    servers: Array<{ label: string; usage?: ProjectUsage; threads: RemoteUsageThread[] }>;
}

/** One of a chat's pull requests, as last read. */
export interface UsagePullRequest { merged: boolean; additions: number; deletions: number }

export interface ProjectUsageOps {
    /** For the Rust server's `GetProjectUsage` too (`front-projects.ts`), as is `pullRequests`. */
    threads(projectId: string, days: number): Promise<ProjectUsageThreads>;
    pullRequests(chatIds: string[]): Promise<Record<string, UsagePullRequest[]>>;
    projectUsage(projectId: string, days: number): Promise<ProjectUsage>;
    /** Usage of the given chats on this server (a home server asking for its remote threads). */
    chatsUsage(chatIds: string[], days: number): Promise<ProjectUsage>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a usage read waits for PR states to be re-read. */
const PR_REFRESH_WAIT_MS = 5_000;

function activityMs(p: AIProcess): number {
    const when = p.lastEventAt ?? p.endTime ?? p.startTime;
    const ms = when instanceof Date ? when.getTime() : new Date(when as unknown as string).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

/** PRs each chat opened, from pull_request_chat_bindings (any repo). */
function pullRequestCounts(store: ProjectUsageDeps['store'], chatIds: string[]): (chatId: string) => number {
    const db = store.getDatabase?.();
    const counts = db && chatIds.length > 0 ? new ProjectChatsStore(db).pullRequestCounts(chatIds.map(bareTaskIdForProcess)) : undefined;
    return chatId => counts?.get(bareTaskIdForProcess(chatId)) ?? 0;
}

const textOr = (value: unknown) => (typeof value === 'string' ? value : undefined);

export function createProjectUsageOps(deps: ProjectUsageDeps): ProjectUsageOps {
    const now = deps.now ?? Date.now;
    const cutoffOf = (days: number) => (days > 0 ? now() - days * DAY_MS : undefined);
    let canvases: CanvasStore | undefined;
    const artifactsIn = deps.artifactsIn ?? ((workspaceId: string) =>
        (canvases ??= new CanvasStore(deps.dataDir)).listArtifacts(workspaceId).filter(d => !!artifactKindOf(d)));

    /** Artifacts per chat in `workspaceIds`. */
    function artifactCounts(workspaceIds: Iterable<string>): Map<string, number> {
        const counts = new Map<string, number>();
        for (const workspaceId of new Set(workspaceIds)) {
            if (!workspaceId) continue;
            let list: Array<{ processId?: string }>;
            try { list = artifactsIn(workspaceId); } catch { continue; }
            for (const a of list) if (a.processId) counts.set(a.processId, (counts.get(a.processId) ?? 0) + 1);
        }
        return counts;
    }

    let pullRequestsWarm = false;
    /**
     * Give the PR reader a moment to fill in states before the first count.
     * Later reads use what it knows and refresh in the background: the
     * refresh asks GitHub / Azure DevOps about every open PR, and waiting on
     * it made each Usage read take up to the full wait.
     */
    async function freshPullRequests(): Promise<void> {
        if (!deps.pullRequests) return;
        if (pullRequestsWarm) {
            void deps.pullRequests.refresh().catch(() => undefined);
            return;
        }
        pullRequestsWarm = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            deps.pullRequests.refresh().catch(() => undefined),
            new Promise<void>(resolve => { timer = setTimeout(resolve, PR_REFRESH_WAIT_MS); timer.unref?.(); }),
        ]);
        if (timer) clearTimeout(timer);
    }

    const pullRequestsOf = (chatId: string): UsagePullRequest[] => (deps.pullRequests?.forChat(chatId) ?? []).map(pr => ({
        merged: pr.state === PullRequestState.MERGED,
        additions: pr.diffStats?.additions ?? 0,
        deletions: pr.diffStats?.deletions ?? 0,
    }));

    async function localThreadsOf(projectId: string): Promise<LocalUsageThread[]> {
        return await deps.localThreads?.(projectId).catch(() => []) ?? [];
    }

    /** The project's threads on other servers: one call per reachable server. */
    async function remoteServers(projectId: string, days: number): Promise<ProjectUsageThreads['servers']> {
        const remote = await deps.remoteThreads?.(projectId).catch(() => []) ?? [];
        const byServer = new Map<string, RemoteUsageThread[]>();
        for (const t of remote) if (t.processId) byServer.set(t.serverId, [...(byServer.get(t.serverId) ?? []), t]);
        return Promise.all([...byServer].map(async ([serverId, threads]) => {
            const label = threads[0].serverLabel || serverId;
            const baseUrl = threads.find(t => t.baseUrl)?.baseUrl;
            const usage = baseUrl
                ? await deps.remoteUsage?.(baseUrl, threads.map(t => t.processId!), days).catch(() => undefined)
                : undefined;
            return { label, usage, threads };
        }));
    }

    /** Usage of `processes` (already filtered), as threads of `projectId` when given. */
    function summarize(
        processes: AIProcess[],
        projectId: string | undefined,
        workspaceOf: Map<string, string> = new Map(),
        linkOf: Map<string, string> = new Map(),
        turnsOf: ReadonlyMap<string, StoredTokenUsageTurn[]> = new Map(),
    ): ProjectUsage {
        const wsOf = (p: AIProcess) => workspaceOf.get(p.id) ?? (p.metadata?.workspaceId as string | undefined) ?? '';
        const projectChatId = projectId !== undefined && deps.projectChatId ? deps.projectChatId(projectId) : undefined;
        const isProjectChat = (p: AIProcess) => projectId !== undefined && wsOf(p) === projectId
            && (!deps.projectChatId || p.id === projectChatId);
        const bound = pullRequestCounts(deps.store, processes.map(p => p.id));
        const artifacts = artifactCounts(processes.map(wsOf));
        return summarizeProjectUsage(processes.map((p): UsageChat => ({
            id: p.id,
            customTitle: p.customTitle,
            title: p.title,
            promptPreview: p.promptPreview,
            workspaceId: wsOf(p),
            projectChat: isProjectChat(p),
            startedAt: p.startTime ? new Date(p.startTime).getTime() : undefined,
            linkId: linkOf.get(wsOf(p)),
            model: textOr(p.metadata?.model),
            provider: textOr(p.metadata?.provider),
            usage: p.cumulativeTokenUsage,
            usageTurns: turnsOf.get(p.id),
            boundPullRequests: bound(p.id),
            pullRequests: pullRequestsOf(p.id),
            artifacts: artifacts.get(p.id) ?? 0,
        })));
    }

    async function turnsFor(processes: AIProcess[]) {
        const turns = await deps.store.getDatabase().getTokenUsageTurns(processes.map(process => process.id));
        const byProcess = new Map<string, typeof turns>();
        for (const turn of turns) {
            const processTurns = byProcess.get(turn.processId) ?? [];
            processTurns.push(turn);
            byProcess.set(turn.processId, processTurns);
        }
        return byProcess;
    }

    /** The chats in `workspaceIds` active since `cutoff`, and each one's workspace. */
    async function processesIn(workspaceIds: string[], cutoff: number | undefined): Promise<{ processes: AIProcess[]; workspaceOf: Map<string, string> }> {
        const lists = await Promise.all(workspaceIds.map(workspaceId =>
            deps.store.getAllProcesses({ workspaceId, exclude: ['conversation'] }).catch(() => [] as AIProcess[])));
        const workspaceOf = new Map<string, string>();
        const processes: AIProcess[] = [];
        lists.forEach((list, i) => {
            for (const p of list) {
                if (workspaceOf.has(p.id) || (cutoff !== undefined && activityMs(p) < cutoff)) continue;
                workspaceOf.set(p.id, workspaceIds[i]);
                processes.push(p);
            }
        });
        return { processes, workspaceOf };
    }

    return {
        async threads(projectId, days) {
            const [local, servers] = await Promise.all([localThreadsOf(projectId), remoteServers(projectId, days)]);
            return { local, servers };
        },

        async pullRequests(chatIds) {
            await freshPullRequests();
            return Object.fromEntries(chatIds.map(id => [id, pullRequestsOf(id)]));
        },

        async projectUsage(projectId, days) {
            const cutoff = cutoffOf(days);
            await freshPullRequests();
            const localThreads = await localThreadsOf(projectId);
            const workspaceIds = [projectId, ...new Set(localThreads.map(t => t.workspaceId).filter(id => id && id !== projectId))];
            const local = await processesIn(workspaceIds, cutoff);
            const turnsOf = await turnsFor(local.processes);
            const linkOf = new Map(localThreads.filter(t => t.linkId).map(t => [t.workspaceId, t.linkId!]));
            const summary = summarize(local.processes, projectId, local.workspaceOf, linkOf, turnsOf);
            const servers = await remoteServers(projectId, days);
            const files = await folderSize(projectFilesRoot(deps.dataDir, projectId));
            return mergeProjectUsage({ local: summary, servers, fileCount: files.count, fileBytes: files.bytes });
        },

        async chatsUsage(chatIds, days) {
            if (chatIds.length === 0) return summarizeProjectUsage([]);
            const cutoff = cutoffOf(days);
            await freshPullRequests();
            const wanted = new Set(chatIds);
            const processes = (await deps.store.getAllProcesses({ ids: chatIds, exclude: ['conversation'] }))
                .filter(p => wanted.has(p.id) && (cutoff === undefined || activityMs(p) >= cutoff));
            return summarize(processes, undefined, new Map(), new Map(), await turnsFor(processes));
        },
    };
}
