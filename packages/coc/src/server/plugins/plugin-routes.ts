/**
 * Plugins API (behind `plugins.enabled`, default off: every route 404s when off).
 *
 * GET    /api/plugins                                  installed, marketplaces, enablement, settings
 * GET    /api/plugins/catalog?marketplace=             catalog entries (all marketplaces when omitted)
 * POST   /api/plugins/marketplaces                     { source } -> marketplace
 * POST   /api/plugins/marketplaces/:name/refresh       re-read the catalog
 * PUT    /api/plugins/marketplaces/:name/auto-update   { autoUpdate: true|false|null }
 * DELETE /api/plugins/marketplaces/:name?force=1       remove (force also removes its plugins)
 * POST   /api/plugins/install                          { spec } -> installed plugin
 * POST   /api/plugins/check-updates                    { apply? } -> results
 * PUT    /api/plugins/settings                         { autoUpdate }
 * POST   /api/plugins/:id/update                       install the newest version now
 * PUT    /api/plugins/:id/enabled                      { scope, key?, enabled: true|false|null }
 * DELETE /api/plugins/:id?deleteData=1                 remove
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { Route } from '../types';
import { readJsonBody, send400, send404, send500, sendJson } from '../router';
import { AccountNotSignedInError } from '../accounts/accounts-service';
import { PluginSourceAccessError } from './github-source';
import { PluginInputError, PluginNotFoundError, type EnablementScope, type PluginService } from './plugin-service';
import { getPluginService } from './index';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

type Handler = (req: IncomingMessage, res: ServerResponse, match: RegExpMatchArray | null | undefined, service: PluginService) => Promise<void>;

export function registerPluginRoutes(routes: Route[], options: {
    dataDir: string;
    isEnabled: () => boolean;
    service?: PluginService;
}): void {
    const service = () => options.service ?? getPluginService(options.dataDir);
    const guard = (fn: Handler): Route['handler'] => async (req, res, match) => {
        if (!options.isEnabled()) return send404(res, 'Not found');
        try {
            await fn(req, res, match, service());
        } catch (error) {
            if (error instanceof PluginNotFoundError) return send404(res, error.message);
            if (error instanceof PluginSourceAccessError || error instanceof AccountNotSignedInError) {
                return sendJson(res, { error: error.message }, 400);
            }
            if (error instanceof PluginInputError) return send400(res, error.message);
            send500(res, errorMessage(error));
        }
    };
    const query = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://localhost').searchParams;
    const id = (match: RegExpMatchArray | null | undefined) => decodeURIComponent(match![1]);

    routes.push({
        method: 'GET', pattern: '/api/plugins',
        handler: guard(async (_req, res, _m, s) => {
            sendJson(res, { plugins: await s.list(), marketplaces: (await s.listMarketplaces()).map(({ catalog, ...m }) => ({ ...m, plugins: catalog.length })), enablement: await s.enablement(), settings: await s.settings() });
        }),
    });

    routes.push({
        method: 'GET', pattern: /^\/api\/plugins\/catalog$/,
        handler: guard(async (req, res, _m, s) => sendJson(res, { plugins: await s.browse(query(req).get('marketplace') ?? undefined) })),
    });

    routes.push({
        method: 'POST', pattern: '/api/plugins/marketplaces',
        handler: guard(async (req, res, _m, s) => {
            const body = await readJsonBody<{ source?: unknown }>(req);
            const source = str(body.source);
            if (!source) return send400(res, 'source is required');
            sendJson(res, await s.addMarketplace(source), 201);
        }),
    });

    routes.push({
        method: 'POST', pattern: /^\/api\/plugins\/marketplaces\/([^/?]+)\/refresh$/,
        handler: guard(async (_req, res, match, s) => sendJson(res, await s.refreshMarketplace(id(match)))),
    });

    routes.push({
        method: 'PUT', pattern: /^\/api\/plugins\/marketplaces\/([^/?]+)\/auto-update$/,
        handler: guard(async (req, res, match, s) => {
            const body = await readJsonBody<{ autoUpdate?: unknown }>(req);
            if (body.autoUpdate !== null && typeof body.autoUpdate !== 'boolean') return send400(res, 'autoUpdate must be true, false or null');
            await s.setMarketplaceAutoUpdate(id(match), body.autoUpdate);
            sendJson(res, { ok: true });
        }),
    });

    routes.push({
        method: 'DELETE', pattern: /^\/api\/plugins\/marketplaces\/([^/?]+)$/,
        handler: guard(async (req, res, match, s) => {
            await s.removeMarketplace(id(match), { force: query(req).get('force') === '1' });
            sendJson(res, { ok: true });
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/plugins/install',
        handler: guard(async (req, res, _m, s) => {
            const body = await readJsonBody<{ spec?: unknown }>(req);
            const spec = str(body.spec);
            if (!spec) return send400(res, 'spec is required');
            sendJson(res, await s.install(spec), 201);
        }),
    });

    routes.push({
        method: 'POST', pattern: '/api/plugins/check-updates',
        handler: guard(async (req, res, _m, s) => {
            const body = await readJsonBody<{ apply?: unknown }>(req).catch(() => ({} as { apply?: unknown }));
            sendJson(res, { results: await s.checkUpdates({ apply: body.apply === true }) });
        }),
    });

    routes.push({
        method: 'PUT', pattern: '/api/plugins/settings',
        handler: guard(async (req, res, _m, s) => {
            const body = await readJsonBody<{ autoUpdate?: unknown }>(req);
            if (typeof body.autoUpdate !== 'boolean') return send400(res, 'autoUpdate must be a boolean');
            await s.setAutoUpdate(body.autoUpdate);
            sendJson(res, await s.settings());
        }),
    });

    routes.push({
        method: 'POST', pattern: /^\/api\/plugins\/([^/?]+)\/update$/,
        handler: guard(async (_req, res, match, s) => sendJson(res, { result: await s.update(id(match)) })),
    });

    routes.push({
        method: 'PUT', pattern: /^\/api\/plugins\/([^/?]+)\/enabled$/,
        handler: guard(async (req, res, match, s) => {
            const body = await readJsonBody<{ scope?: unknown; key?: unknown; enabled?: unknown }>(req);
            const scope = body.scope as EnablementScope;
            if (!['global', 'project', 'chat'].includes(scope)) return send400(res, 'scope must be global, project or chat');
            if (body.enabled !== null && typeof body.enabled !== 'boolean') return send400(res, 'enabled must be true, false or null');
            if (scope !== 'global' && !str(body.key)) return send400(res, 'key is required for project and chat scope');
            await s.setEnabled(id(match), scope, body.enabled, str(body.key));
            sendJson(res, { ok: true });
        }),
    });

    routes.push({
        method: 'DELETE', pattern: /^\/api\/plugins\/([^/?]+)$/,
        handler: guard(async (req, res, match, s) => {
            await s.remove(id(match), { deleteData: query(req).get('deleteData') === '1' });
            sendJson(res, { ok: true });
        }),
    });
}
