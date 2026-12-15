/**
 * The old sandbox REST routes, kept for server suites that drive the sandbox
 * host and project threads over HTTP. The server itself serves them only as
 * SandboxService RPCs (`src/server/rpc/sandbox-service.ts`).
 *
 *   GET    /api/sandboxes/capabilities   always answers; `enabled` is the flag
 *   GET    /api/sandboxes/overview       every sandbox here with who uses it (Admin); always answers
 *   POST   /api/sandboxes                 202 + the `preparing` sandbox
 *   GET    /api/sandboxes?origin=<key>    sandboxes that still exist
 *   GET    /api/sandboxes/:id             one sandbox, with its chats
 *   POST   /api/sandboxes/:id/pr          push + open a PR per writable repo
 *   POST   /api/sandboxes/:id/repos       check out an available repo ({ repo: name or URL })
 *   GET    /api/sandboxes/:id/close-check what closing would cut short (running chats, unsaved work)
 *   POST   /api/sandboxes/:id/park        close: worktrees go, branch kept; a chat message restores it
 *                                         ({ stopChats: true } stops running chats first)
 *   POST   /api/sandboxes/:id/restore     bring a parked sandbox back
 *   DELETE /api/sandboxes/:id?force=true  remove worktrees, branch, folder
 *   DELETE /api/sandboxes/:id?purge=true  also delete its chats and their data (nothing links to them any more)
 *
 * Everything but capabilities answers 403 while `sandboxes.hostEnabled` is off.
 * Chats are started with the normal ChatService.CreateChat (`task`) using the sandbox's
 * `workspaceId` once its status is `ready`.
 */

import type { AddSandboxRepoRequest, ApplySandboxRequest, ParkSandboxRequest, CreateSandboxPullRequestsRequest, CreateSandboxRequest, StartRemoteProjectChatRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { readJsonBody } from '../../../src/server/shared/router';
import { sendJSON, sendError } from '../../../src/server/core/api-handler';
import type { Route } from '../../../src/server/types';
import { SandboxError, type SandboxService } from '../../../src/server/sandboxes/sandbox-service';

const MAX_BODY_BYTES = 256 * 1024;

function fail(res: Parameters<Route['handler']>[1], error: unknown): void {
    if (error instanceof SandboxError) {
        sendError(res, error.status, error.message);
        return;
    }
    sendError(res, 500, error instanceof Error ? error.message : String(error));
}

export function registerSandboxRoutes(routes: Route[], service: SandboxService): void {
    routes.push({
        method: 'GET',
        pattern: '/api/sandboxes/capabilities',
        handler: async (_req, res) => sendJSON(res, 200, await service.capabilities()),
    });

    routes.push({
        method: 'GET',
        pattern: '/api/sandboxes/status',
        handler: async (_req, res) => {
            try {
                sendJSON(res, 200, await service.status());
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/sandboxes/overview',
        handler: async (_req, res) => {
            try {
                sendJSON(res, 200, { sandboxes: await service.overview() });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: '/api/sandboxes',
        handler: async (req, res) => {
            let body: CreateSandboxRequest;
            try {
                body = await readJsonBody<CreateSandboxRequest>(req, MAX_BODY_BYTES);
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            try {
                const sandbox = await service.create(body ?? ({} as CreateSandboxRequest));
                sendJSON(res, 202, { sandbox });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/sandboxes',
        handler: async (req, res) => {
            if (!service.enabled) {return sendError(res, 403, 'This server does not host sandboxes');}
            const origin = new URL(req.url ?? '/', 'http://localhost').searchParams.get('origin') ?? undefined;
            try {
                sendJSON(res, 200, { sandboxes: await service.list(origin || undefined) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)$/,
        handler: async (_req, res, match) => {
            if (!service.enabled) {return sendError(res, 403, 'This server does not host sandboxes');}
            const sandbox = await service.get(match![1]);
            if (!sandbox || sandbox.status === 'removed') {return sendError(res, 404, 'Sandbox not found');}
            sendJSON(res, 200, { sandbox });
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)\/pr$/,
        handler: async (req, res, match) => {
            let body: CreateSandboxPullRequestsRequest;
            try {
                body = await readJsonBody<CreateSandboxPullRequestsRequest>(req, MAX_BODY_BYTES);
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            try {
                sendJSON(res, 200, await service.createPullRequests(match![1], body ?? {}));
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)\/repos$/,
        handler: async (req, res, match) => {
            let body: AddSandboxRepoRequest;
            try {
                body = await readJsonBody<AddSandboxRepoRequest>(req, MAX_BODY_BYTES);
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            try {
                const { sandbox, repo, added } = await service.addRepo(match![1], typeof body?.repo === 'string' ? body.repo : '');
                sendJSON(res, added ? 201 : 200, { sandbox, repo });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)\/close-check$/,
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, await service.closeCheck(match![1]));
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)\/park$/,
        handler: async (req, res, match) => {
            let body: ParkSandboxRequest | undefined;
            try {
                body = await readJsonBody<ParkSandboxRequest>(req, MAX_BODY_BYTES);
            } catch {
                body = undefined;
            }
            try {
                sendJSON(res, 200, { sandbox: await service.park(match![1], { stopChats: body?.stopChats === true }) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)\/restore$/,
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, { sandbox: await service.restore(match![1]) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)$/,
        handler: async (req, res, match) => {
            const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
            const force = params.get('force') === 'true';
            const purge = params.get('purge') === 'true';
            try {
                sendJSON(res, 200, { sandbox: await service.remove(match![1], { force, purge }) });
            } catch (error) {
                fail(res, error);
            }
        },
    });
}

/**
 * Local project chats that run in a remote sandbox (see `remote-project-chats.ts`):
 *
 *   GET    /api/repo-groups/:id/remote-chats           links + live remote state
 *   POST   /api/repo-groups/:id/remote-chats           {content, mode?, provider?, model?, title?} → 202
 *   POST   /api/repo-groups/:id/remote-chats/:chatId/apply  {mode?} → {results}: local sandbox into the member folders
 *   DELETE /api/repo-groups/:id/remote-chats/:chatId   forget a link; a deleted sandbox's chats are purged on its host
 */
export function registerRemoteProjectChatRoutes(routes: Route[], chats: RemoteProjectChats): void {
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/remote-chats$/,
        handler: async (_req, res, match) => {
            try {
                sendJSON(res, 200, { chats: await chats.list(decodeURIComponent(match![1])) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/repo-groups\/([^/]+)\/remote-chats$/,
        handler: async (req, res, match) => {
            let body: StartRemoteProjectChatRequest;
            try {
                body = await readJsonBody<StartRemoteProjectChatRequest>(req, MAX_BODY_BYTES);
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            try {
                sendJSON(res, 202, { chat: await chats.start(decodeURIComponent(match![1]), body ?? ({} as StartRemoteProjectChatRequest)) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/repo-groups\/([^/]+)\/remote-chats\/([A-Za-z0-9]+)\/apply$/,
        handler: async (req, res, match) => {
            let body: ApplySandboxRequest;
            try {
                body = await readJsonBody<ApplySandboxRequest>(req, MAX_BODY_BYTES);
            } catch {
                return sendError(res, 400, 'Invalid JSON body');
            }
            try {
                sendJSON(res, 200, { results: await chats.apply(decodeURIComponent(match![1]), match![2], body ?? {}) });
            } catch (error) {
                fail(res, error);
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/repo-groups\/([^/]+)\/remote-chats\/([A-Za-z0-9]+)$/,
        handler: async (_req, res, match) => {
            if (!await chats.remove(decodeURIComponent(match![1]), match![2])) return sendError(res, 404, 'Remote chat not found');
            sendJSON(res, 200, { removed: true });
        },
    });
}
