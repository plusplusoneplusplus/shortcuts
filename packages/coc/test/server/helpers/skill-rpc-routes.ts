/**
 * The old skill REST routes (`/api/skills/*`, `/api/workspaces/:id/skills*`,
 * `/api/workspaces/:id/skills-config`) as test-only routes that answer through
 * ExtensionService over `createSkillOps`, in the old wire's statuses and
 * shapes (via coc-api's `createSkillsFacade`).
 *
 * The REST skill routes are gone; this keeps the skill suites' scenarios
 * running end to end over the RPC.
 */

import { createClient, createRouterTransport, Code, ConnectError } from '@connectrpc/connect';
import { ExtensionService, createCocClient, createCocTransport, createSkillsFacade } from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createExtensionService } from '../../../src/server/rpc/extension-service';
import { createSkillOps, type SkillConfigAccess } from '../../../src/server/skills/skill-ops';
import type { SkillFolderOptions } from '../../../src/server/executors/skill-config-resolver';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Route } from '../../../src/server/types';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
};

/** A config access that serves fixed folder options (tests that injected a reader). */
export function configAccessFrom(read: () => SkillFolderOptions | string[]): SkillConfigAccess {
    return {
        loadConfigFile: () => {
            const v = read();
            return { skills: Array.isArray(v) ? { globalExtraFolders: v } : v } as CLIConfig;
        },
        writeConfigFile: () => { /* read-only in these tests */ },
        getConfigFilePath: () => '',
    };
}

function facadeFor(store: ProcessStore, dataDir: string, config?: SkillConfigAccess) {
    const skills = createSkillOps({ store, dataDir, config });
    const transport = createRouterTransport(router => {
        router.service(ExtensionService, createExtensionService({ dataDir, isEnabled: () => false, skills }));
    });
    return createSkillsFacade(createClient(ExtensionService, transport));
}

const strings = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');

type Facade = ReturnType<typeof createSkillsFacade>;
type Answer = [number, unknown?];
interface Wire { method: string; pattern: RegExp; run: (facade: Facade, m: RegExpMatchArray, body: any, url: URL, store?: ProcessStore) => Promise<Answer> }

const id = (m: RegExpMatchArray, i = 1) => decodeURIComponent(m[i]);
const bad = (message: string): Answer => [400, { error: message }];
const known = async (store: ProcessStore | undefined, wsId: string) => !store || (await store.getWorkspaces()).some(w => w.id === wsId);

const WIRE: Wire[] = [
    { method: 'GET', pattern: /^\/api\/skills$/, run: async f => [200, { skills: await f.listGlobal() }] },
    { method: 'GET', pattern: /^\/api\/skills\/bundled$/, run: async f => [200, { skills: await f.listBundledGlobal() }] },
    { method: 'POST', pattern: /^\/api\/skills\/scan$/, run: async (f, _m, b) => typeof b.url === 'string' && b.url ? [200, await f.scanGlobal({ url: b.url })] : bad('`url` is required') },
    { method: 'POST', pattern: /^\/api\/skills\/install$/, run: async (f, _m, b) => b.source !== 'bundled' && !(typeof b.url === 'string' && b.url) ? bad('`url` is required for non-bundled installs') : [200, await f.installGlobal(b)] },
    { method: 'GET', pattern: /^\/api\/skills\/config$/, run: async f => [200, await f.getGlobalConfig()] },
    {
        method: 'PUT', pattern: /^\/api\/skills\/config$/, run: async (f, _m, b) => {
            if (!('globalDisabledSkills' in b)) {return bad('`globalDisabledSkills` is required');}
            if (!strings(b.globalDisabledSkills)) {return bad('`globalDisabledSkills` must be an array of strings');}
            if ('globalExtraFolders' in b && !strings(b.globalExtraFolders)) {return bad('`globalExtraFolders` must be an array of strings');}
            if ('autoDetectDefaultFolders' in b && typeof b.autoDetectDefaultFolders !== 'boolean') {return bad('`autoDetectDefaultFolders` must be a boolean');}
            return [200, await f.updateGlobalConfig(b)];
        },
    },
    {
        method: 'GET', pattern: /^\/api\/skills\/effective-paths$/, run: async (f, _m, _b, url, store) => {
            const ws = url.searchParams.get('workspaceId') ?? undefined;
            return [200, await f.getEffectivePaths(ws && store && await known(store, ws) ? ws : undefined)];
        },
    },
    { method: 'GET', pattern: /^\/api\/skills\/([^/]+)$/, run: async (f, m) => [200, await f.detailGlobal(id(m))] },
    { method: 'DELETE', pattern: /^\/api\/skills\/([^/]+)$/, run: async (f, m) => { await f.deleteGlobal(id(m)); return [204]; } },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/all$/, run: async (f, m) => [200, await f.listAllWorkspace(id(m))] },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills$/, run: async (f, m) => [200, { skills: await f.listWorkspace(id(m)) }] },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/bundled$/, run: async (f, m) => [200, { skills: await f.listBundledWorkspace(id(m)) }] },
    {
        method: 'POST', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/scan$/, run: async (f, m, b) => {
            await f.listWorkspace(id(m));
            return typeof b.url === 'string' && b.url ? [200, await f.scanWorkspace(id(m), { url: b.url })] : bad('`url` is required');
        },
    },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills-path$/, run: async (f, m) => { await f.listWorkspace(id(m)); return [200, await f.getWorkspacePath(id(m))]; } },
    {
        method: 'POST', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/install$/, run: async (f, m, b) => {
            await f.listWorkspace(id(m));
            return b.source !== 'bundled' && !(typeof b.url === 'string' && b.url) ? bad('`url` is required for non-bundled installs') : [200, await f.installWorkspace(id(m), b)];
        },
    },
    {
        method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)\/file$/, run: async (f, m, _b, url) => {
            const rel = url.searchParams.get('path');
            if (!rel) {return bad('`path` query parameter is required');}
            return [200, await f.readWorkspaceSkillFile(id(m), id(m, 2), rel)];
        },
    },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)$/, run: async (f, m) => [200, await f.detailWorkspace(id(m), id(m, 2))] },
    { method: 'DELETE', pattern: /^\/api\/workspaces\/([^/]+)\/skills\/([^/]+)$/, run: async (f, m) => { await f.deleteWorkspace(id(m), id(m, 2)); return [204]; } },
    { method: 'GET', pattern: /^\/api\/workspaces\/([^/]+)\/skills-config$/, run: async (f, m) => [200, await f.getWorkspaceConfig(id(m))] },
    {
        method: 'PUT', pattern: /^\/api\/workspaces\/([^/]+)\/skills-config$/, run: async (f, m, b, _u, store) => {
            if (!('disabledSkills' in b)) {return bad('Missing required fields: disabledSkills');}
            if (!strings(b.disabledSkills)) {return bad('`disabledSkills` must be an array of strings');}
            if ('extraSkillFolders' in b && !strings(b.extraSkillFolders)) {return bad('`extraSkillFolders` must be an array of strings');}
            await f.updateWorkspaceConfig(id(m), b);
            return [200, { workspace: store ? (await store.getWorkspaces()).find(w => w.id === id(m)) : { id: id(m) } }];
        },
    },
];

async function answer(facade: Facade, store: ProcessStore | undefined, wire: Wire, m: RegExpMatchArray, body: any, url: URL): Promise<Answer> {
    try {
        return await wire.run(facade, m, body ?? {}, url, store);
    } catch (err) {
        const e = ConnectError.from(err);
        return [STATUS[e.code] ?? 500, { error: e.rawMessage }];
    }
}

/** Push the old skill routes onto `routes`, answered by an in-process ExtensionService. */
export function registerSkillRpcRoutes(routes: Route[], store: ProcessStore, dataDir: string, config?: SkillConfigAccess): void {
    const facade = facadeFor(store, dataDir, config);
    for (const wire of WIRE) {
        routes.push({
            method: wire.method, pattern: wire.pattern,
            handler: async (req, res, match) => {
                let body: any = {};
                if (wire.method === 'POST' || wire.method === 'PUT') {
                    body = await parseBodyOrReject(req, res);
                    if (body === null) {return;}
                }
                const [status, out] = await answer(facade, store, wire, match!, body, new URL(req.url ?? '', 'http://localhost'));
                if (out === undefined) { res.writeHead(status); res.end(); return; }
                sendJSON(res, status, out);
            },
        });
    }
}

/** Whether a URL names the old skill wire. */
export function isSkillUrl(url: string, method = 'GET'): boolean {
    const pathname = new URL(url).pathname;
    return WIRE.some(w => w.method === method.toUpperCase() && w.pattern.test(pathname));
}

/** Run an old-wire skill request against a running server's ExtensionService; answers `{ status, body }` like the old route. */
export async function skillRequest(url: string, options: { method?: string; body?: string } = {}): Promise<{ status: number; body: string }> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    for (const wire of WIRE) {
        const m = wire.method === method ? wire.pattern.exec(parsed.pathname) : null;
        if (!m) {continue;}
        const facade = createSkillsFacade(createCocClient(ExtensionService, createCocTransport({ baseUrl: parsed.origin })));
        const [status, out] = await answer(facade, undefined, wire, m, options.body ? JSON.parse(options.body) : {}, parsed);
        return { status, body: out === undefined ? '' : JSON.stringify(out) };
    }
    return { status: 404, body: JSON.stringify({ error: 'Not found' }) };
}

/** The old `registerSkillRoutes(routes, store, dataDir?, readSkillFolderOptions?)`; no dataDir = an empty one. */
export function registerSkillRoutes(routes: Route[], store: ProcessStore, dataDir?: string, read?: () => SkillFolderOptions | string[]): void {
    const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'skill-rpc-'));
    registerSkillRpcRoutes(routes, store, dir, configAccessFrom(read ?? (() => [])));
}

/** The old `registerGlobalSkillRoutes(routes, store, dataDir, configAccess?)`. */
export function registerGlobalSkillRoutes(routes: Route[], store: ProcessStore, dataDir: string, config?: SkillConfigAccess): void {
    registerSkillRpcRoutes(routes, store, dataDir, config);
}
