/**
 * What coc-server asks this server for a project's usage
 * (`rust/server/src/services/project_usage.rs`): which chats its threads have,
 * what other servers answer for theirs, and the pull requests of a chat as last read.
 */

import { PullRequestState } from '@plusplusoneplusplus/coc-api';
import type { ProjectUsage } from '@plusplusoneplusplus/coc-native';

export type { ProjectUsage } from '@plusplusoneplusplus/coc-native';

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
    localThreads?(projectId: string): Promise<LocalUsageThread[]>;
    remoteThreads?(projectId: string): Promise<RemoteUsageThread[]>;
    /** Ask a remote server for the usage of some of its chats. */
    remoteUsage?(baseUrl: string, chatIds: string[], days: number): Promise<ProjectUsage>;
    /** The PRs a chat opened, with state and diff size as last read (ChatPullRequests). */
    pullRequests?: {
        forChat(chatId: string): Array<{ state: number; diffStats?: { additions: number; deletions: number } }>;
        refresh(): Promise<void>;
    };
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
    threads(projectId: string, days: number): Promise<ProjectUsageThreads>;
    pullRequests(chatIds: string[]): Promise<Record<string, UsagePullRequest[]>>;
}

/** How long a usage read waits for PR states to be re-read. */
const PR_REFRESH_WAIT_MS = 5_000;

export function createProjectUsageOps(deps: ProjectUsageDeps): ProjectUsageOps {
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

    return {
        async threads(projectId, days) {
            const [local, servers] = await Promise.all([localThreadsOf(projectId), remoteServers(projectId, days)]);
            return { local, servers };
        },

        async pullRequests(chatIds) {
            await freshPullRequests();
            return Object.fromEntries(chatIds.map(id => [id, pullRequestsOf(id)]));
        },
    };
}
