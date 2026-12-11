/**
 * Repo sandbox host routes (see `sandbox-service.ts`).
 *
 *   GET    /api/sandboxes/capabilities   always answers; `enabled` is the flag
 *   POST   /api/sandboxes                 202 + the `preparing` sandbox
 *   GET    /api/sandboxes?origin=<key>    sandboxes that still exist
 *   GET    /api/sandboxes/:id             one sandbox, with its chats
 *   DELETE /api/sandboxes/:id?force=true  remove worktrees, branch, folder
 *
 * Everything but capabilities answers 403 while `sandboxes.hostEnabled` is off.
 * Chats are started with the normal `POST /api/queue` using the sandbox's
 * `workspaceId` once its status is `ready`.
 */

import type { CreateSandboxRequest } from '@plusplusoneplusplus/coc-client';
import { readJsonBody } from '../shared/router';
import { sendJSON, sendError } from '../core/api-handler';
import type { Route } from '../types';
import { SandboxError, type SandboxService } from './sandbox-service';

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
        handler: async (_req, res) => sendJSON(res, 200, service.capabilities()),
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
            if (!service.capabilities().enabled) {return sendError(res, 403, 'This server does not host sandboxes');}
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
            if (!service.capabilities().enabled) {return sendError(res, 403, 'This server does not host sandboxes');}
            const sandbox = await service.get(match![1]);
            if (!sandbox || sandbox.status === 'removed') {return sendError(res, 404, 'Sandbox not found');}
            sendJSON(res, 200, { sandbox });
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/sandboxes\/([A-Za-z0-9]+)$/,
        handler: async (req, res, match) => {
            const force = new URL(req.url ?? '/', 'http://localhost').searchParams.get('force') === 'true';
            try {
                sendJSON(res, 200, { sandbox: await service.remove(match![1], { force }) });
            } catch (error) {
                fail(res, error);
            }
        },
    });
}
