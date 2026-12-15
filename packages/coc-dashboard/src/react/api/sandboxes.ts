/**
 * Sandboxes and project sandbox threads over `SandboxService`.
 *
 * `sandboxesApi(target)` keeps the shapes the old `/api/sandboxes` and
 * `/api/repo-groups/:id/remote-chats` routes answered (`RemoteProjectChat`,
 * `SandboxCloseCheck`, `SandboxManagerStatus`, ...), so the project shell and
 * Admin keep their result handling. A sandbox call goes to the server that
 * runs the sandbox (`rpcTargetForBaseUrl(chat.baseUrl)`); thread calls go to
 * the server that owns the project. Connect errors throw as plain `Error`s
 * with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import {
    applyModeMessage, applyResultJson, capacityJson, closeCheckJson, pullRequestResultJson, sandboxJson, sandboxThreadJson,
    SandboxService, SandboxState,
} from '@plusplusoneplusplus/coc-api';
import type { RemoteProjectChat, SandboxApplyResult, SandboxCloseCheck, SandboxInfo, SandboxManagerStatus, SandboxPullRequestResult, SandboxRepo, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient, rpcTargetForBaseUrl } from './rpc';

type RpcTarget = Parameters<typeof createRpcClient>[1];

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

/** SandboxService on one server: a REST-style target, or the server behind `baseUrl` (omit for the connected one). */
export function sandboxesApi(target: RpcTarget | string | undefined = undefined) {
    const rpc = createRpcClient(SandboxService, typeof target === 'object' ? target : rpcTargetForBaseUrl(target));
    return {
        /** A project's threads running in sandboxes, with their live state. */
        listThreads: (projectId: string) => call(async () =>
            (await rpc.listSandboxThreads({ projectId })).threads.map(t => sandboxThreadJson(t) as RemoteProjectChat)),
        /** Start a project thread in a fresh sandbox where the project runs its chats. */
        startThread: (projectId: string, body: StartRemoteProjectChatRequest) => call(async () => {
            const { thread } = await rpc.createSandboxThread({
                projectId, content: body.content, mode: body.mode ?? '', provider: body.provider ?? '', model: body.model ?? '',
                reasoningEffort: body.reasoningEffort ?? '', effortTier: body.effortTier ?? '', title: body.title ?? '',
            });
            return sandboxThreadJson(thread!) as RemoteProjectChat;
        }),
        /** Forget a thread link (a deleted sandbox's chats are purged on its host). */
        deleteThread: (projectId: string, id: string) => call(async () => { await rpc.deleteSandboxThread({ projectId, id }); }),
        /** Bring a local sandbox thread's commits into the project's own folders. */
        applyThread: (projectId: string, id: string, mode: 'squash' | 'merge' = 'squash') => call(async () =>
            (await rpc.applySandboxThread({ projectId, id, mode: applyModeMessage(mode) })).results.map(r => applyResultJson(r) as SandboxApplyResult)),

        restore: (id: string) => call(async () => sandboxJson((await rpc.updateSandbox({
            sandbox: { id, state: SandboxState.READY }, updateMask: { paths: ['state'] },
        })).sandbox!) as SandboxInfo),
        /** Push each writable repo's branch and open its pull request. */
        createPullRequests: (id: string) => call(async () =>
            (await rpc.createSandboxPullRequests({ id })).results.map(r => pullRequestResultJson(r) as SandboxPullRequestResult)),
        /** Check out one more of the project's repos; answers that repo. */
        addRepo: (id: string, repo: string) => call(async () => {
            const { sandbox: current } = await rpc.getSandbox({ id });
            const repos = [...new Set([...(current?.repos ?? []), repo])];
            const sandbox = sandboxJson((await rpc.updateSandbox({ sandbox: { id, repos }, updateMask: { paths: ['repos'] } })).sandbox!) as SandboxInfo;
            const added = sandbox.repos.find(r => r.name === repo || r.url === repo);
            return { sandbox, repo: (added ?? { name: repo }) as SandboxRepo };
        }),
        /** What closing would cut short: running and waiting chats, unsaved work. */
        closeCheck: (id: string) => call(async () => {
            const { closeCheck } = await rpc.getSandbox({ id, closeCheck: true });
            return closeCheck ? closeCheckJson(closeCheck) as SandboxCloseCheck : null;
        }),
        park: (id: string, stopChats = false) => call(async () => sandboxJson((await rpc.updateSandbox({
            sandbox: { id, state: SandboxState.PARKED }, updateMask: { paths: ['state'] }, stopChats,
        })).sandbox!) as SandboxInfo),
        /** Capacity, disk, warm cache and Git sign-ins. */
        status: () => call(async () => capacityJson(await rpc.getSandboxCapacity({})) as SandboxManagerStatus),
    };
}
