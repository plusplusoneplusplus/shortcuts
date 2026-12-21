/**
 * Project usage (ProjectService.GetProjectUsage): token usage, PRs and files
 * of one project. Local chats are summed from each chat's stored cumulative
 * usage; threads on remote servers are asked with the same RPC (chat_ids)
 * on their own server.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { aggregateChatUsage, sumTokenUsage } from '@plusplusoneplusplus/coc-native';
import type { TokenUsage } from '../../agents';
import { PullRequestState } from '@plusplusoneplusplus/coc-api';
import { bareTaskIdForProcess } from '../processes/record-pull-request-binding';
import { CanvasStore } from '../canvas/canvas-store';
import { artifactKindOf } from '../artifacts/artifact-types';
import { projectFilesRoot } from './repo-group-workspace';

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

export interface UsageThread {
    chatId: string;
    title: string;
    workspaceId: string;
    serverId: string;
    serverLabel: string;
    projectChat: boolean;
    model: string;
    usage: TokenUsage;
    pullRequests: number;
    mergedPullRequests: number;
    linesAdded: number;
    linesRemoved: number;
    artifacts: number;
    startedAt?: Date;
    /** Sandbox thread link the chat belongs to. */
    linkId?: string;
}

export interface ProjectUsage {
    total: TokenUsage;
    models: Array<{ model: string; usage: TokenUsage }>;
    threads: UsageThread[];
    threadCount: number;
    pullRequests: number;
    mergedPullRequests: number;
    linesAdded: number;
    linesRemoved: number;
    artifacts: number;
    uncountedServers: string[];
    fileCount: number;
    fileBytes: number;
}

export interface ProjectUsageDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getAllProcesses'> & { getDatabase?: ProcessStore['getDatabase'] };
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

export interface ProjectUsageOps {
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

function titleOf(p: AIProcess): string {
    return (p.customTitle || p.title || p.promptPreview || p.id).trim();
}

/** PRs each chat opened, from pull_request_chat_bindings (any repo). */
function pullRequestCounts(store: ProjectUsageDeps['store'], chatIds: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    const db = store.getDatabase?.();
    if (!db || chatIds.length === 0) return counts;
    const taskToChat = new Map(chatIds.map(id => [bareTaskIdForProcess(id), id]));
    const tasks = [...taskToChat.keys()];
    for (let i = 0; i < tasks.length; i += 500) {
        const batch = tasks.slice(i, i + 500);
        const rows = db.prepare(
            `SELECT task_id, COUNT(DISTINCT pr_id) AS n FROM pull_request_chat_bindings WHERE task_id IN (${batch.map(() => '?').join(',')}) GROUP BY task_id`,
        ).all(...batch) as Array<{ task_id: string; n: number }>;
        for (const row of rows) {
            const chat = taskToChat.get(row.task_id);
            if (chat) counts.set(chat, (counts.get(chat) ?? 0) + Number(row.n));
        }
    }
    return counts;
}

/** Number and total size of the files under `dir` (0 when it is missing). */
export function folderSize(dir: string): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    const walk = (d: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) {
                count++;
                try { bytes += fs.statSync(full).size; } catch { /* removed meanwhile */ }
            }
        }
    };
    walk(dir);
    return { count, bytes };
}

function emptyUsage(): ProjectUsage {
    return {
        total: sumTokenUsage([]), models: [], threads: [], threadCount: 0, pullRequests: 0,
        mergedPullRequests: 0, linesAdded: 0, linesRemoved: 0, artifacts: 0,
        uncountedServers: [], fileCount: 0, fileBytes: 0,
    };
}

const sumOf = (rows: UsageThread[], key: 'pullRequests' | 'mergedPullRequests' | 'linesAdded' | 'linesRemoved' | 'artifacts') =>
    rows.reduce((n, r) => n + (r[key] ?? 0), 0);

/** Sum per-model rows from several answers. */
function mergeModels(lists: Array<Array<{ model: string; usage: TokenUsage }>>): Array<{ model: string; usage: TokenUsage }> {
    const byModel = new Map<string, TokenUsage[]>();
    for (const list of lists) for (const row of list) byModel.set(row.model, [...(byModel.get(row.model) ?? []), row.usage]);
    return [...byModel].map(([model, usages]) => ({ model, usage: sumTokenUsage(usages) }))
        .sort((a, b) => b.usage.totalTokens - a.usage.totalTokens);
}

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

    /** Merged PRs and lines changed per chat, as the PR reader last saw them. */
    function prStats(chatId: string): { merged: number; added: number; removed: number } {
        const stats = { merged: 0, added: 0, removed: 0 };
        for (const pr of deps.pullRequests?.forChat(chatId) ?? []) {
            if (pr.state === PullRequestState.MERGED) stats.merged++;
            stats.added += pr.diffStats?.additions ?? 0;
            stats.removed += pr.diffStats?.deletions ?? 0;
        }
        return stats;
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

    /** Usage of `processes` (already filtered), as threads of `projectId` when given. */
    function summarize(processes: AIProcess[], projectId: string | undefined, workspaceOf: Map<string, string> = new Map(), linkOf: Map<string, string> = new Map()): ProjectUsage {
        const wsOf = (p: AIProcess) => workspaceOf.get(p.id) ?? (p.metadata?.workspaceId as string | undefined) ?? '';
        const projectChatId = projectId !== undefined && deps.projectChatId ? deps.projectChatId(projectId) : undefined;
        const isProjectChat = (p: AIProcess) => projectId !== undefined && wsOf(p) === projectId
            && (!deps.projectChatId || p.id === projectChatId);
        const byId = new Map(processes.map(p => [p.id, p]));
        const agg = aggregateChatUsage(processes);
        const prs = pullRequestCounts(deps.store, processes.map(p => p.id));
        const artifacts = artifactCounts(processes.map(wsOf));
        const threads: UsageThread[] = agg.chats.map(chat => {
            const p = byId.get(chat.id)!;
            const stats = prStats(chat.id);
            return {
                chatId: chat.id,
                title: titleOf(p),
                workspaceId: wsOf(p),
                serverId: '',
                serverLabel: '',
                projectChat: isProjectChat(p),
                model: chat.model,
                usage: chat.usage,
                pullRequests: Math.max(prs.get(chat.id) ?? 0, deps.pullRequests?.forChat(chat.id).length ?? 0),
                mergedPullRequests: stats.merged,
                linesAdded: stats.added,
                linesRemoved: stats.removed,
                artifacts: artifacts.get(chat.id) ?? 0,
                ...(p.startTime ? { startedAt: new Date(p.startTime) } : {}),
                ...(linkOf.get(wsOf(p)) ? { linkId: linkOf.get(wsOf(p)) } : {}),
            };
        });
        return {
            total: agg.total,
            models: Object.entries(agg.byModel).map(([model, usage]) => ({ model, usage })).sort((a, b) => b.usage.totalTokens - a.usage.totalTokens),
            threads,
            // The rows listed, less the project chat: the tile and the list count the same chats.
            threadCount: threads.filter(t => !t.projectChat).length,
            pullRequests: sumOf(threads, 'pullRequests'),
            mergedPullRequests: sumOf(threads, 'mergedPullRequests'),
            linesAdded: sumOf(threads, 'linesAdded'),
            linesRemoved: sumOf(threads, 'linesRemoved'),
            artifacts: sumOf(threads, 'artifacts'),
            uncountedServers: [],
            fileCount: 0,
            fileBytes: 0,
        };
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
        async projectUsage(projectId, days) {
            const cutoff = cutoffOf(days);
            await freshPullRequests();
            const localThreads = await deps.localThreads?.(projectId).catch(() => []) ?? [];
            const workspaceIds = [projectId, ...new Set(localThreads.map(t => t.workspaceId).filter(id => id && id !== projectId))];
            const local = await processesIn(workspaceIds, cutoff);
            const linkOf = new Map(localThreads.filter(t => t.linkId).map(t => [t.workspaceId, t.linkId!]));
            const result = summarize(local.processes, projectId, local.workspaceOf, linkOf);

            // Remote threads: one call per reachable server.
            const remote = await deps.remoteThreads?.(projectId).catch(() => []) ?? [];
            const byServer = new Map<string, RemoteUsageThread[]>();
            for (const t of remote) if (t.processId) byServer.set(t.serverId, [...(byServer.get(t.serverId) ?? []), t]);
            const answers = await Promise.all([...byServer].map(async ([serverId, threads]) => {
                const label = threads[0].serverLabel || serverId;
                const baseUrl = threads.find(t => t.baseUrl)?.baseUrl;
                if (!baseUrl || !deps.remoteUsage) return { label, usage: undefined, threads };
                const usage = await deps.remoteUsage(baseUrl, threads.map(t => t.processId!), days).catch(() => undefined);
                return { label, usage, threads };
            }));
            const remoteRows: UsageThread[] = [];
            for (const { label, usage, threads } of answers) {
                if (!usage) {
                    result.uncountedServers.push(label);
                    continue;
                }
                const linkOf = new Map(threads.map(t => [t.processId!, t]));
                for (const row of usage.threads) {
                    const link = linkOf.get(row.chatId);
                    remoteRows.push({
                        ...row,
                        title: row.title || link?.title || row.chatId,
                        serverId: link?.serverId ?? '',
                        serverLabel: label,
                        projectChat: false,
                        ...(link?.linkId ? { linkId: link.linkId } : {}),
                        // The sandbox listing knows the PRs the remote thread opened.
                        pullRequests: Math.max(row.pullRequests, link?.pullRequests ?? 0),
                        mergedPullRequests: Math.max(row.mergedPullRequests ?? 0, link?.mergedPullRequests ?? 0),
                        linesAdded: row.linesAdded ?? 0,
                        linesRemoved: row.linesRemoved ?? 0,
                        artifacts: row.artifacts ?? 0,
                    });
                }
            }
            const remoteAnswers = answers.filter(a => a.usage).map(a => a.usage!);
            const files = folderSize(projectFilesRoot(deps.dataDir, projectId));
            const threads = [...result.threads, ...remoteRows];
            return {
                total: sumTokenUsage([result.total, ...remoteAnswers.map(a => a.total)]),
                models: mergeModels([result.models, ...remoteAnswers.map(a => a.models)]),
                threads: threads.sort((a, b) => b.usage.totalTokens - a.usage.totalTokens),
                threadCount: result.threadCount + remoteRows.length,
                pullRequests: sumOf(threads, 'pullRequests'),
                mergedPullRequests: sumOf(threads, 'mergedPullRequests'),
                linesAdded: sumOf(threads, 'linesAdded'),
                linesRemoved: sumOf(threads, 'linesRemoved'),
                artifacts: sumOf(threads, 'artifacts'),
                uncountedServers: result.uncountedServers.sort(),
                fileCount: files.count,
                fileBytes: files.bytes,
            };
        },

        async chatsUsage(chatIds, days) {
            if (chatIds.length === 0) return emptyUsage();
            const cutoff = cutoffOf(days);
            await freshPullRequests();
            const wanted = new Set(chatIds);
            const processes = (await deps.store.getAllProcesses({ ids: chatIds, exclude: ['conversation'] }))
                .filter(p => wanted.has(p.id) && (cutoff === undefined || activityMs(p) >= cutoff));
            return summarize(processes, undefined);
        },
    };
}
