/**
 * Connected accounts API. Tokens never leave the server.
 *
 * GET    /api/accounts                         accounts, rules, bindings, githubSignIn
 * POST   /api/accounts/github/sign-in          { host? } -> sign-in session (device code)
 * POST   /api/accounts/github/token            { token, host? } -> account
 * POST   /api/accounts/github/import-gh-cli    copy every gh sign-in -> { imported, failed }
 * GET    /api/accounts/ado/cli-accounts        accounts the Azure CLI holds
 * POST   /api/accounts/ado                     { upn, tenant } -> account
 * POST   /api/accounts/ado/sign-in             runs az login --use-device-code -> session
 * GET    /api/accounts/sign-in/:id             session status
 * DELETE /api/accounts/sign-in/:id             cancel
 * POST   /api/accounts/verify                  re-check GitHub tokens
 * PUT    /api/accounts/rules                   { rules: [{ pattern, login }] }
 * PUT    /api/accounts/bindings                { scope, key, host, login|null }
 * POST   /api/accounts/:id/default             make it the host default
 * DELETE /api/accounts/:id                     remove (and its token)
 */

import type { Route } from '../types';
import { readJsonBody, send400, send404, send500, sendJson } from '../router';
import { GitHubAuthError } from '@plusplusoneplusplus/coc-git-providers';
import { getAccountsService, type AccountsService } from './accounts-service';
import { readProvidersConfig } from '../providers/providers-config';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function registerAccountsRoutes(routes: Route[], dataDir: string, accounts?: AccountsService): void {
    const service = () => accounts ?? getAccountsService(dataDir);
    const guard = (fn: (req: Parameters<Route['handler']>[0], res: Parameters<Route['handler']>[1], match: RegExpMatchArray | null | undefined) => Promise<void>): Route['handler'] =>
        async (req, res, match) => {
            try {
                await fn(req, res, match);
            } catch (error) {
                if (error instanceof GitHubAuthError) return sendJson(res, { error: error.message }, error.status === 401 ? 400 : 502);
                send500(res, errorMessage(error));
            }
        };

    routes.push({
        method: 'GET', pattern: '/api/accounts',
        handler: guard(async (_req, res) => {
            await service().importLegacyGitHubToken(async () => (await readProvidersConfig(dataDir)).providers.github?.token);
            sendJson(res, await service().list());
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/github/sign-in',
        handler: guard(async (req, res) => {
            const body = await readJsonBody<{ host?: unknown }>(req).catch(() => ({} as { host?: unknown }));
            sendJson(res, await service().startGitHubSignIn(str(body.host)?.toLowerCase()));
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/github/token',
        handler: guard(async (req, res) => {
            const body = await readJsonBody<{ token?: unknown; host?: unknown }>(req);
            const token = str(body.token);
            if (!token) return send400(res, 'token must be a non-empty string');
            sendJson(res, await service().addGitHubToken(token, str(body.host)?.toLowerCase()));
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/github/import-gh-cli',
        handler: guard(async (_req, res) => {
            sendJson(res, await service().importGitHubCliAccounts());
        }),
    });

    routes.push({
        method: 'GET', pattern: '/api/accounts/ado/cli-accounts',
        handler: guard(async (_req, res) => {
            try {
                sendJson(res, { accounts: await service().listAzureCliAccounts() });
            } catch (error) {
                sendJson(res, { accounts: [], error: `Could not run the Azure CLI: ${errorMessage(error)}` });
            }
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/ado',
        handler: guard(async (req, res) => {
            const body = await readJsonBody<{ upn?: unknown; tenant?: unknown }>(req);
            const upn = str(body.upn);
            const tenant = str(body.tenant);
            if (!upn || !tenant) return send400(res, 'upn and tenant are required');
            sendJson(res, await service().addAzureCliAccount(upn, tenant));
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/ado/sign-in',
        handler: guard(async (_req, res) => sendJson(res, service().startAzureCliSignIn())),
    });

    routes.push({
        method: 'GET', pattern: /^\/api\/accounts\/sign-in\/([^/]+)$/,
        handler: guard(async (_req, res, match) => {
            const session = service().getSignIn(decodeURIComponent(match![1]));
            return session ? sendJson(res, session) : send404(res, 'Unknown sign-in');
        }),
    });

    routes.push({
        method: 'DELETE', pattern: /^\/api\/accounts\/sign-in\/([^/]+)$/,
        handler: guard(async (_req, res, match) => {
            if (!service().cancelSignIn(decodeURIComponent(match![1]))) return send404(res, 'Unknown sign-in');
            res.writeHead(204); res.end();
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/accounts/verify',
        handler: guard(async (_req, res) => {
            await service().verifyGitHubAccounts();
            sendJson(res, await service().list());
        }),
    });

    routes.push({
        method: 'PUT', pattern: '/api/accounts/rules',
        handler: guard(async (req, res) => {
            const body = await readJsonBody<{ rules?: unknown }>(req);
            if (!Array.isArray(body.rules)) return send400(res, 'rules must be an array');
            const rules = body.rules.map(r => ({ pattern: String((r as { pattern?: unknown })?.pattern ?? ''), login: String((r as { login?: unknown })?.login ?? '') }));
            const { invalid } = await service().setRules(rules);
            if (invalid.length) return sendJson(res, { error: 'Invalid rule patterns', invalid }, 400);
            sendJson(res, await service().list());
        }),
    });

    routes.push({
        method: 'PUT', pattern: '/api/accounts/bindings',
        handler: guard(async (req, res) => {
            const body = await readJsonBody<{ scope?: unknown; key?: unknown; host?: unknown; login?: unknown }>(req);
            const scope = body.scope === 'repo' || body.scope === 'project' ? body.scope : undefined;
            const key = str(body.key);
            const host = str(body.host);
            if (!scope || !key || !host) return send400(res, 'scope (repo|project), key and host are required');
            await service().setBinding(scope, key, host, str(body.login) ?? null);
            sendJson(res, await service().list());
        }),
    });

    routes.push({
        method: 'POST', pattern: /^\/api\/accounts\/([^/]+)\/default$/,
        handler: guard(async (_req, res, match) => {
            if (!await service().setDefault(decodeURIComponent(match![1]))) return send404(res, 'Unknown account');
            sendJson(res, await service().list());
        }),
    });

    routes.push({
        method: 'DELETE', pattern: /^\/api\/accounts\/([^/]+)$/,
        handler: guard(async (_req, res, match) => {
            if (!await service().remove(decodeURIComponent(match![1]))) return send404(res, 'Unknown account');
            res.writeHead(204); res.end();
        }),
    });
}
