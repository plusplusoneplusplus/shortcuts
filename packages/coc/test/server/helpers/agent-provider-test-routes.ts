/**
 * The old `/api/agent-providers*` REST wire, served for tests only over the
 * provider ops ProviderService uses (agent-providers-routes.ts). The server has
 * no such routes now; suites written against them keep their requests and
 * check the same logic. Connect error codes map back to the old statuses.
 */

import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { ProviderService, createProviderQuotaFacade } from '@plusplusoneplusplus/coc-api';
import { registerProviderService } from '../../../src/server/rpc/provider-service';
import { AgentProvidersQuotaCache } from '../../../src/server/agent-providers/quota-cache';
import type { Route } from '../../../src/server/types';
import { sendJson } from '../../../src/server/shared/router';
import {
    buildAgentProvidersResponse,
    clearProviderModelCache,
    getProviderEffortTiers,
    getProviderModelEfforts,
    getProviderModelSettings,
    listProviderModelsWithEnabled,
    queryProviderModel,
    replaceProviderEffortTiers,
    setProviderEnabledModels,
    setProviderModelEffort,
    type AgentProvidersRouteContext,
    type EffortTiersMap,
} from '../../../src/server/agent-providers/agent-providers-routes';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.FailedPrecondition]: 400,
    [Code.Unavailable]: 503,
    [Code.Unknown]: 502,
    [Code.AlreadyExists]: 409,
};

function readBody(req: import('http').IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
        let text = '';
        req.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        req.on('end', () => resolve(text ? JSON.parse(text) : {}));
    });
}

const providerOf = (match: RegExpMatchArray | null | undefined) => decodeURIComponent(match?.[1] ?? '');

/**
 * The old `GET /api/agent-providers/quota` route, for tests only, answered by
 * ProviderService.ListProviders (`quota`) through the dashboard's facade. One
 * quota cache per registration, like the server's.
 */
export function registerProviderQuotaTestRoute(routes: Route[], ctx: AgentProvidersRouteContext): void {
    const agentProviders = { ...ctx, quotaCache: ctx.quotaCache ?? new AgentProvidersQuotaCache(ctx) };
    const transport = createRouterTransport(router => registerProviderService(router, { agentProviders, getDefaultProvider: () => 'copilot' }));
    const quota = createProviderQuotaFacade(createClient(ProviderService, transport));
    routes.push({
        method: 'GET',
        pattern: '/api/agent-providers/quota',
        handler: async (req, res) => {
            const url = new URL(req.url ?? '/api/agent-providers/quota', 'http://localhost');
            sendJson(res, await quota.getAgentProvidersQuota({ force: url.searchParams.get('force') === '1' }));
        },
    });
}

/** Registers the quota route plus REST-shaped test routes over the provider ops. */
export function registerAgentProviderTestRoutes(routes: Route[], ctx: AgentProvidersRouteContext): void {
    // Each test brings its own SDK services; never answer from another test's model list.
    clearProviderModelCache();
    registerProviderQuotaTestRoute(routes, ctx);
    const route = (method: string, pattern: RegExp | string, run: (provider: string, body: Record<string, unknown>) => Promise<unknown>) => {
        routes.push({
            method,
            pattern,
            handler: async (req, res, match) => {
                const provider = providerOf(match);
                try {
                    const body = method === 'GET' ? {} : await readBody(req);
                    sendJson(res, await run(provider, body));
                } catch (err) {
                    const code = err instanceof ConnectError ? err.code : Code.Internal;
                    const message = err instanceof ConnectError ? err.rawMessage : err instanceof Error ? err.message : String(err);
                    const queryFailure = /\/models\/query/.test(req.url ?? '');
                    sendJson(res, queryFailure ? { success: false, provider, error: message } : { error: message }, STATUS[code] ?? 500);
                }
            },
        });
    };

    route('GET', '/api/agent-providers', async () => buildAgentProvidersResponse(ctx));
    route('GET', /^\/api\/agent-providers\/([^/]+)\/models$/, async provider => ({ provider, models: await listProviderModelsWithEnabled(ctx, provider) }));
    route('GET', /^\/api\/agent-providers\/([^/]+)\/models\/enabled$/, async provider => {
        getProviderModelEfforts(ctx, provider); // checks the provider
        return { provider, enabledModels: getProviderModelSettings(ctx.loadConfigFile(ctx.configPath), provider).enabled };
    });
    route('PUT', /^\/api\/agent-providers\/([^/]+)\/models\/enabled$/, async (provider, body) => {
        if (!Array.isArray(body.enabledModels) || !body.enabledModels.every(x => typeof x === 'string')) {
            throw new ConnectError('enabledModels must be an array of strings', Code.InvalidArgument);
        }
        return { provider, enabledModels: setProviderEnabledModels(ctx, provider, body.enabledModels as string[]) };
    });
    route('GET', /^\/api\/agent-providers\/([^/]+)\/models\/reasoning-efforts$/, async provider => ({ provider, reasoningEfforts: getProviderModelEfforts(ctx, provider) }));
    route('PUT', /^\/api\/agent-providers\/([^/]+)\/models\/reasoning-efforts$/, async (provider, body) => {
        if (typeof body.effort !== 'string') {throw new ConnectError('effort must be a string (or empty string to clear)', Code.InvalidArgument);}
        return { provider, reasoningEfforts: setProviderModelEffort(ctx, provider, typeof body.modelId === 'string' ? body.modelId : '', body.effort) };
    });
    route('GET', /^\/api\/agent-providers\/([^/]+)\/effort-tiers$/, async provider => ({ provider, ...getProviderEffortTiers(ctx, provider) }));
    route('PUT', /^\/api\/agent-providers\/([^/]+)\/effort-tiers$/, async (provider, body) => {
        let tiers: EffortTiersMap;
        if (typeof body.tier === 'string') {
            // The old single-tier upsert: merge into the tiers the user saved.
            const saved = Object.fromEntries(Object.entries(getProviderEffortTiers(ctx, provider).effortTiers)
                .filter(([, entry]) => entry?.source === 'config')
                .map(([key, entry]) => [key, { model: entry!.model, reasoningEffort: entry!.reasoningEffort }]));
            tiers = { ...saved, [body.tier]: { model: body.model, reasoningEffort: body.reasoningEffort } } as EffortTiersMap;
        } else if (body.effortTiers && typeof body.effortTiers === 'object') {
            tiers = body.effortTiers as EffortTiersMap;
        } else {
            throw new ConnectError('Request must include either "tier" (single upsert) or "effortTiers" (full map)', Code.InvalidArgument);
        }
        return { provider, ...await replaceProviderEffortTiers(ctx, provider, tiers) };
    });
    route('POST', /^\/api\/agent-providers\/([^/]+)\/models\/query$/, async (provider, body) => ({
        success: true,
        provider,
        ...await queryProviderModel(ctx, provider, {
            prompt: typeof body.prompt === 'string' ? body.prompt : '',
            model: typeof body.model === 'string' ? body.model : undefined,
            timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
        }),
    }));
}
