import { Code, ConnectError, createRouterTransport, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { createCocClient, SandboxService, SandboxState, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import type { SandboxChat, SandboxInfo, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import {
    applyModeJson, applyResultMessage, capacityMessage, closeCheckMessage, createSandboxRequestJson, pullRequestResultMessage,
    sandboxListMessage, sandboxMessage, sandboxOverviewMessage, sandboxThreadMessage,
} from '../sandboxes/sandbox-messages';
import type { FrontRegistration } from '../front-events';
import { answerRequests } from '@plusplusoneplusplus/coc-native';
import { SandboxError, type SandboxService as SandboxHost } from '../sandboxes/sandbox-service';
import type { FrontThreadListed, RemoteProjectChats, ThreadRunReport } from '../sandboxes/remote-project-chats';
import { serverMachineName } from '../sandboxes/machine-name';
import type { ChangeFeed } from './change-feed';
import { attachmentsPayload } from './chat-service';

/**
 * The sandbox host and the project-thread links, once the server made them
 * (both need a data dir and a process store). Filled in after routes are
 * registered, so the handlers read it on every call.
 */
export interface SandboxServiceDeps {
    host?: SandboxHost;
    /** Settles once `host` has recovered its sandboxes; never rejects. */
    recovered?: Promise<unknown>;
    threads?: RemoteProjectChats;
    /** A project's pinned threads (ISO pin time by thread id, `Project.pinned_threads`), for ListSandboxThreads. */
    pinnedThreads?: (projectId: string) => Readonly<Record<string, string>> | undefined;
}

const CODE: Record<number, Code> = {
    400: Code.InvalidArgument, 403: Code.PermissionDenied, 404: Code.NotFound, 409: Code.FailedPrecondition,
    429: Code.ResourceExhausted, 502: Code.Unavailable, 503: Code.Unavailable, 507: Code.ResourceExhausted,
};

/** A SandboxError's HTTP status becomes its Connect code; anything else is Internal. */
async function run<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw error;}
        if (error instanceof SandboxError) {throw new ConnectError(error.message, CODE[error.status] ?? Code.Internal);}
        throw new ConnectError(error instanceof Error ? error.message : String(error), Code.Internal);
    }
}

const sandboxId = (id: string) => {
    if (!/^[A-Za-z0-9]+$/.test(id)) {throw new ConnectError('a sandbox id is required', Code.InvalidArgument);}
    return id;
};

/**
 * `machineName` names this server in a local sandbox thread's run location
 * (its configured name or short host name).
 */
/** Without what only coc-server serves: moving threads to another computer. */
type NodeSandboxMethods = Omit<ServiceImpl<typeof SandboxService>, 'listThreadLocalFiles' | 'createThreadMove' | 'listThreadMoves' | 'deleteThreadMove'>;

export function createSandboxService(deps: SandboxServiceDeps, machineName: () => string = serverMachineName): NodeSandboxMethods {
    const host = () => {
        if (!deps.host) {throw new ConnectError('This server does not host sandboxes', Code.Unavailable);}
        return deps.host;
    };
    /** Reads another server's sandboxes: only while hosting is on. */
    const hosting = () => {
        const h = host();
        if (!h.enabled) {throw new ConnectError('This server does not host sandboxes', Code.PermissionDenied);}
        return h;
    };
    const threads = () => {
        if (!deps.threads) {throw new ConnectError('Sandbox threads are unavailable on this server', Code.Unavailable);}
        return deps.threads;
    };
    const machine = () => machineName();
    const projectId = (id: string) => {
        if (!id) {throw new ConnectError('a project id is required', Code.InvalidArgument);}
        return id;
    };

    /** A full sandbox plus who uses it (server label, project name), as the Admin list shows it. */
    const full = async (info: SandboxInfo) => {
        const message = sandboxMessage(info);
        const row = (await host().overview().catch(() => [])).find(r => r.id === info.id);
        if (row) {
            message.serverLabel = row.usedBy.serverLabel ?? '';
            message.projectName = row.usedBy.projectName ?? '';
            message.activityAt = sandboxOverviewMessage(row).activityAt;
        }
        return message;
    };

    return {
        listSandboxes: req => run(async () => req.origin
            ? { sandboxes: (await hosting().list(req.origin)).map(sandboxListMessage) }
            : { sandboxes: (await host().overview()).map(sandboxOverviewMessage) }),

        getSandboxCapacity: () => run(async () => capacityMessage(await host().status())),

        createSandbox: req => run(async () => ({
            sandbox: sandboxMessage(await host().create(createSandboxRequestJson(req))),
        })),

        getSandbox: req => run(async () => {
            const id = sandboxId(req.id);
            const sandbox = await host().get(id);
            // This server's own sandboxes stay readable while hosting is off.
            if (!sandbox?.local) {hosting();}
            if (!sandbox || sandbox.status === 'removed') {throw new ConnectError('Sandbox not found', Code.NotFound);}
            return {
                sandbox: sandboxMessage(sandbox),
                closeCheck: req.closeCheck ? closeCheckMessage(await host().closeCheck(id)) : undefined,
            };
        }),

        updateSandbox: req => run(async () => {
            const id = sandboxId(req.sandbox?.id ?? '');
            const paths = req.updateMask?.paths ?? [];
            if (paths.length !== 1 || !['state', 'repos'].includes(paths[0])) {
                throw new ConnectError('update_mask must name state or repos', Code.InvalidArgument);
            }
            if (paths[0] === 'repos') {
                const current = await host().get(id);
                if (!current || current.status === 'removed') {throw new ConnectError('Sandbox not found', Code.NotFound);}
                const wanted = req.sandbox!.repos;
                const have = current.repos.map(r => r.name);
                if (have.some(name => !wanted.includes(name))) {throw new ConnectError('repos can\'t be taken out of a sandbox', Code.InvalidArgument);}
                const added = wanted.filter(name => !have.includes(name));
                if (added.length === 0) {return { sandbox: await full(current) };}
                let sandbox = current;
                for (const repo of added) {sandbox = (await host().addRepo(id, repo)).sandbox;}
                return { sandbox: await full(sandbox) };
            }
            switch (req.sandbox!.state) {
                case SandboxState.READY: return { sandbox: await full(await host().restore(id)) };
                case SandboxState.PARKED: return { sandbox: sandboxMessage(await host().park(id, { stopChats: req.stopChats })) };
                default: throw new ConnectError('state can be set to SANDBOX_STATE_PARKED or SANDBOX_STATE_READY', Code.InvalidArgument);
            }
        }),

        createSandboxPullRequests: req => run(async () => {
            const { sandbox, results } = await host().createPullRequests(sandboxId(req.id), {
                ...(req.title ? { title: req.title } : {}), ...(req.body ? { body: req.body } : {}), ...(req.draft ? { draft: true } : {}),
            });
            return { sandbox: sandboxMessage(sandbox), results: results.map(pullRequestResultMessage) };
        }),

        deleteSandbox: req => run(async () => ({
            sandbox: sandboxMessage(await host().remove(sandboxId(req.id), { force: req.force, purge: req.purge })),
        })),

        listSandboxThreads: req => run(async () => {
            const id = projectId(req.projectId);
            const list = (await threads().list(id)).map(t => sandboxThreadMessage(t, machine()));
            return { threads: withThreadPins(list, deps.pinnedThreads?.(id)) };
        }),

        createSandboxThread: req => run(async () => {
            const body: StartRemoteProjectChatRequest = {
                content: req.content,
                ...(req.attachments.length > 0 ? { attachments: attachmentsPayload(req.attachments) } : {}),
                ...(req.mode === 'ask' || req.mode === 'autopilot' ? { mode: req.mode } : {}),
                ...(req.provider ? { provider: req.provider } : {}), ...(req.model ? { model: req.model } : {}),
                ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
                ...(req.effortTier ? { effortTier: req.effortTier } : {}), ...(req.title ? { title: req.title } : {}),
                ...(req.timeZone ? { timeZone: req.timeZone } : {}),
            };
            return { thread: sandboxThreadMessage(await threads().start(projectId(req.projectId), body), machine()) };
        }),

        restartSandboxThread: req => run(async () => ({
            thread: sandboxThreadMessage(await threads().restart(projectId(req.projectId), sandboxId(req.id)), machine()),
        })),

        applySandboxThread: req => run(async () => {
            const mode = applyModeJson(req.mode);
            const results = await threads().apply(projectId(req.projectId), sandboxId(req.id), mode ? { mode } : {});
            return { results: results.map(applyResultMessage) };
        }),

        deleteSandboxThread: req => run(async () => {
            if (!await threads().remove(projectId(req.projectId), sandboxId(req.id))) {
                throw new ConnectError('Remote chat not found', Code.NotFound);
            }
            return {};
        }),
    };
}

/**
 * Stamp each listed thread and sandbox chat with its project pin: a link row
 * is `sandbox:<link id>`, another chat in its sandbox `sandbox:<link id>:<chat id>`
 * (the Threads list's row ids, as in `Project.thread_marks`).
 */
export function withThreadPins(list: SandboxThread[], pins: Readonly<Record<string, string>> | undefined): SandboxThread[] {
    if (!pins || Object.keys(pins).length === 0) {return list;}
    const at = (key: string) => {
        const ms = Date.parse(pins[key] ?? '');
        return Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined;
    };
    for (const thread of list) {
        thread.pinnedAt = at(`sandbox:${thread.id}`);
        for (const chat of thread.sandboxChats) {chat.pinnedAt = at(`sandbox:${thread.id}:${chat.chatId}`);}
    }
    return list;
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
            /** Ask its server for the sandbox of a thread coc-server just stored; answers that server's refusal, if any. */
            'sandbox-thread-ask': async ({ projectId, id }) => {
                if (typeof projectId !== 'string' || typeof id !== 'string' || !deps.threads) {return undefined;}
                const refusal = await deps.threads.frontAsk(projectId, id);
                return refusal ? { status: refusal.status, message: refusal.message } : {};
            },
            /** What only this process knows of a project's threads (a `FrontThreadListing` as JSON text), for ListSandboxThreads. */
            'sandbox-threads': async ({ projectId }) => {
                if (typeof projectId !== 'string') {return undefined;}
                return deps.threads
                    ? { threads: true, listing: JSON.stringify({ machine: machineName(), ...await deps.threads.frontListing(projectId) }) }
                    : { threads: false };
            },
            /** coc-server answered a list made from `sandbox-threads`; `rows` is `FrontThreadListed[]` as JSON text. */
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
            /** Forget a thread coc-server removed; with `purge`, its server deletes the chats of its deleted sandbox. */
            'sandbox-thread-removed': async ({ projectId, id, serverId, sandboxId, purge }) => {
                if (![projectId, id, serverId, sandboxId].every(value => typeof value === 'string') || !deps.threads) {return undefined;}
                await deps.threads.frontRemoved(projectId as string, { id, serverId, sandboxId } as { id: string; serverId: string; sandboxId: string }, purge === true);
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

export function registerSandboxService(router: ConnectRouter, deps: SandboxServiceDeps, machineName?: () => string): void {
    router.service(SandboxService, createSandboxService(deps, machineName));
}

/** This server's own SandboxService as an in-process client, for tools that treat it like a remote's. */
export function createLocalSandboxClient(deps: SandboxServiceDeps, machineName?: () => string) {
    return createCocClient(SandboxService, createRouterTransport(router => registerSandboxService(router, deps, machineName)));
}
