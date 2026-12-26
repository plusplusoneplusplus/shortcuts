/**
 * What coc-server asks this server about sandboxes, and tells it of them. The
 * SandboxService itself is only in coc-server
 * (`rust/server/src/services/sandbox_service.rs` in coc-native).
 */
import type { SandboxChat } from '@plusplusoneplusplus/coc-shared/coc';
import { answerRequests } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import type { SandboxService as SandboxHost } from '../sandboxes/sandbox-service';
import type { FrontThreadListed, RemoteProjectChats, ThreadRunReport } from '../sandboxes/remote-project-chats';
import type { ChangeFeed } from './change-feed';

/**
 * The sandbox host and the project-thread links, once the server made them
 * (both need a data dir and a process store). Filled in after routes are
 * registered, so the queries read it on every call.
 */
export interface SandboxServiceDeps {
    host?: SandboxHost;
    /** Settles once `host` has recovered its sandboxes; never rejects. */
    recovered?: Promise<unknown>;
    threads?: RemoteProjectChats;
}

/**
 * coc-server's `sandbox-context` query (`front-events.ts`): whether this
 * server has a sandbox host, and what only this process knows of the
 * sandboxes (`SandboxService.overviewContext`), with the labels of the servers named.
 * coc-server's `services/sandbox_service.rs` reads the rest from the chat database.
 */
export function createSandboxContextQuery(deps: SandboxServiceDeps) {
    return async ({ servers }: Record<string, unknown>): Promise<object | undefined> => {
        if (!Array.isArray(servers) || !servers.every(server => typeof server === 'string')) {return undefined;}
        return deps.host ? { host: true, ...deps.host.overviewContext(servers) } : { host: false };
    };
}

/** What coc-server asks about sandboxes (see `front-events.ts`). */
export function sandboxFrontRegistration(
    deps: SandboxServiceDeps,
    machineName: () => string,
    changes: Pick<ChangeFeed, 'notifyIn'>,
): FrontRegistration {
    return {
        events: {
            /** coc-server saved the record of a sandbox. */
            'sandbox-saved': { fields: ['workspaceId'], handle: ({ workspaceId }) => changes.notifyIn(workspaceId, 'sandboxes') },
            /** coc-server moved a thread on, or forgot it. */
            'sandbox-thread-changed': { fields: ['projectId', 'id'], handle: ({ projectId, id }) => deps.threads?.frontChanged(projectId, id) },
            /** coc-server's report pass listed the chat of a thread on another server (`chat` as JSON text). */
            'sandbox-thread-chat': {
                fields: ['projectId', 'id', 'serverId', 'chat'],
                handle: ({ projectId, id, serverId, chat }) => deps.threads?.frontChat({ projectId, id, serverId }, JSON.parse(chat) as SandboxChat),
            },
        },
        queries: {
            'sandbox-context': createSandboxContextQuery(deps),
            /** Answers once this server's sandboxes are recovered: coc-server's regular checks start then. */
            'sandbox-recovered': async () => {
                await deps.recovered;
                return { host: deps.host !== undefined };
            },
            /** Stop the chats of a sandbox coc-server is about to close. */
            'sandbox-stop-chats': async ({ id }) => {
                if (typeof id !== 'string' || !deps.host) {return undefined;}
                await deps.host.stopChats(id);
                return {};
            },
            /** Delete the chats of a sandbox coc-server deleted. */
            'sandbox-purge-chats': async ({ id }) => {
                if (typeof id !== 'string' || !deps.host) {return undefined;}
                await deps.host.purgeChats(id);
                return {};
            },
            /** The ignored files a local sandbox copies in with a repo it adds. */
            'sandbox-copy-source': async ({ id, repo }) => {
                if (typeof id !== 'string' || typeof repo !== 'string' || !deps.host) {return undefined;}
                return { copy: await deps.host.copySourceFor(id, repo) };
            },
            /** What coc-server needs of the server a thread it starts will run on (`frontHost`, as JSON text). */
            'sandbox-thread-host': async ({ serverId }) => {
                if (typeof serverId !== 'string') {return undefined;}
                return deps.threads
                    ? { threads: true, machine: machineName(), host: JSON.stringify(deps.threads.frontHost(serverId) ?? null) }
                    : { threads: false };
            },
            /** The plugins, skills and MCP servers a thread takes to another server (as JSON text), or why they can't go. */
            'sandbox-thread-extras': async ({ projectId }) => {
                if (typeof projectId !== 'string' || !deps.threads) {return undefined;}
                try {
                    return { extras: JSON.stringify(await deps.threads.remoteExtras(projectId)) };
                } catch (error) {
                    return { error: error instanceof Error ? error.message : String(error) };
                }
            },
            /** What coc-server showed of a project's threads (`FrontThreadListed[]` as JSON text). */
            'sandbox-threads-listed': async ({ projectId, rows }) => {
                if (typeof projectId !== 'string' || typeof rows !== 'string' || !deps.threads) {return undefined;}
                deps.threads.frontListed(projectId, JSON.parse(rows) as FrontThreadListed[]);
                return {};
            },
            /** Hand a run or event coc-server's report pass found to the chat that started the thread; `report` and `outcome` are JSON text. */
            'sandbox-thread-report': async ({ report }) => {
                if (typeof report !== 'string' || !deps.threads) {return undefined;}
                return { outcome: JSON.stringify(await deps.threads.frontReport(JSON.parse(report) as ThreadRunReport)) };
            },
            /** coc-server's report pass ended: post the results held for chats with no thread still at work. */
            'sandbox-thread-reports-end': async ({ running }) => {
                if (!Array.isArray(running) || !running.every(key => typeof key === 'string') || !deps.threads) {return undefined;}
                await deps.threads.frontEndPass(running as string[]);
                return {};
            },
            /** One operation the sandbox engine in coc-server needs of this server (`openSandboxManager`). */
            'sandbox-host': async ({ request }) => {
                const engineHost = deps.host?.engineHost;
                return typeof request === 'string' && engineHost ? answerRequests(engineHost)(request) : undefined;
            },
        },
    };
}
