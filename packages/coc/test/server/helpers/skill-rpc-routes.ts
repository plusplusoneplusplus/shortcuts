/**
 * The old skill REST routes (`/api/skills/*`, `/api/workspaces/:id/skills*`,
 * `/api/workspaces/:id/skills-config`) as test-only routes that answer through
 * ExtensionService over `createSkillOps`, in the old wire's statuses and
 * shapes.
 *
 * The REST skill routes are gone and the dashboard reads ExtensionService's
 * answers directly; this keeps the skill suites' scenarios running end to end
 * over the RPC.
 */

import { createClient, createRouterTransport, Code, ConnectError, type Client } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionService, ExtensionSetting, InstallAction, SkillFolderStatus, SkillOrigin, createCocClient, createCocTransport,
    type Extension,
} from '@plusplusoneplusplus/coc-api';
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

type Rec = Record<string, unknown>;

interface InstallSkillsInput {
    source?: string;
    url?: string;
    skills?: string[];
    skillsToInstall?: { name: string }[];
    replace?: boolean;
}

const SKILL_SOURCE: Record<SkillOrigin, string | undefined> = {
    [SkillOrigin.UNSPECIFIED]: undefined,
    [SkillOrigin.GLOBAL]: 'global',
    [SkillOrigin.REPO]: 'repo',
    [SkillOrigin.BUNDLED]: 'bundled',
    [SkillOrigin.LINKED_REPO]: 'linked-repo',
    [SkillOrigin.PROJECT_REPO]: 'repo-group-member',
    [SkillOrigin.EXTRA_FOLDER]: 'extra-folder',
    [SkillOrigin.GLOBAL_EXTRA_FOLDER]: 'global-extra-folder',
    [SkillOrigin.AUTO_DETECTED]: 'global-extra-folder',
};

const PATH_SOURCE: Record<SkillOrigin, string> = {
    [SkillOrigin.UNSPECIFIED]: 'configured',
    [SkillOrigin.GLOBAL]: 'managed-global',
    [SkillOrigin.REPO]: 'repo',
    [SkillOrigin.BUNDLED]: 'bundled',
    [SkillOrigin.LINKED_REPO]: 'repo',
    [SkillOrigin.PROJECT_REPO]: 'repo-group-member',
    [SkillOrigin.EXTRA_FOLDER]: 'repo-extra',
    [SkillOrigin.GLOBAL_EXTRA_FOLDER]: 'configured',
    [SkillOrigin.AUTO_DETECTED]: 'auto-detected',
};

const FOLDER_STATUS: Record<SkillFolderStatus, string> = {
    [SkillFolderStatus.UNSPECIFIED]: 'missing',
    [SkillFolderStatus.AVAILABLE]: 'available',
    [SkillFolderStatus.NO_SKILLS]: 'no-skills',
    [SkillFolderStatus.MISSING]: 'missing',
    [SkillFolderStatus.SKIPPED]: 'skipped',
};

const ACTION: Record<InstallAction, 'installed' | 'replaced' | 'skipped' | 'failed'> = {
    [InstallAction.UNSPECIFIED]: 'failed',
    [InstallAction.INSTALLED]: 'installed',
    [InstallAction.REPLACED]: 'replaced',
    [InstallAction.SKIPPED]: 'skipped',
    [InstallAction.FAILED]: 'failed',
};

const some = <T>(v: T[]) => (v.length ? v : undefined);
const str = (v: string) => v || undefined;

/** An Extension of kind SKILL in the REST SkillInfo shape. */
function skillToRecord(x: Extension, detail = false): Rec {
    const rec: Rec = {
        name: x.name,
        description: str(x.description),
        version: str(x.version),
        variables: some(x.variables),
        output: some(x.output),
        references: [...x.references],
        scripts: [...x.scripts],
        source: SKILL_SOURCE[x.origin],
        sourceRepoId: str(x.originRepoId),
        folderPath: str(x.path),
        folderLabel: str(x.source),
    };
    if (detail) {
        rec.promptBody = x.body;
        rec.relativePath = str(x.relativePath);
    }
    return Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined));
}

function discovered(x: Extension): Rec {
    return { name: x.name, ...(x.description ? { description: x.description } : {}), path: x.path, alreadyExists: x.installed };
}

function folderToPath(x: Extension): Rec {
    return {
        source: PATH_SOURCE[x.origin],
        scope: x.global ? 'global' : 'workspace',
        status: FOLDER_STATUS[x.folderStatus],
        path: x.path,
        ...(x.folderStatus === SkillFolderStatus.AVAILABLE || x.folderStatus === SkillFolderStatus.NO_SKILLS ? { skillCount: x.skillCount } : {}),
        ...(x.note ? { note: x.note } : {}),
        ...(x.originRepoId ? { sourceRepoId: x.originRepoId } : {}),
        ...(x.originRepoName ? { sourceRepoName: x.originRepoName } : {}),
    };
}

const unique = (values: string[]) => [...new Set(values)];

/** ExtensionService's skill answers in the old REST shapes. */
function createSkillsFacade(rpc: Client<typeof ExtensionService>) {
    /** Every skill entry, including names turned off that are not installed. */
    const entries = async (repoId: string) => (await rpc.listExtensions({ kinds: [ExtensionKind.SKILL], repoId })).extensions;
    const skills = async (repoId: string) => (await entries(repoId)).filter(s => s.installed);
    const folders = (repoId: string) => rpc.listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER], repoId });
    const detail = async (repoId: string, name: string) =>
        ({ skill: skillToRecord((await rpc.getExtension({ id: `skill:${name}`, repoId })).extension!, true) });
    const bundled = async (repoId: string) => {
        const found = (await rpc.installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId, dryRun: true })).extensions;
        return found.map(discovered);
    };
    const scan = async (repoId: string, url: string) => {
        try {
            const found = (await rpc.installExtension({ kind: ExtensionKind.SKILL, source: url, repoId, dryRun: true })).extensions;
            return { success: true, skills: found.map(discovered) };
        } catch (err) {
            return { success: false, error: err instanceof Error ? err.message.replace(/^\[\w+\] /, '') : String(err), skills: [] as Rec[] };
        }
    };
    const install = async (repoId: string, req: InstallSkillsInput) => {
        const names = req.source === 'bundled' ? req.skills ?? [] : (req.skillsToInstall ?? []).map(s => s.name);
        const res = await rpc.installExtension({
            kind: ExtensionKind.SKILL, source: req.source === 'bundled' ? 'bundled' : req.url ?? '', repoId, names, replace: req.replace === true,
        });
        const details = res.results.map(r => ({
            name: r.name, success: r.action === InstallAction.INSTALLED || r.action === InstallAction.REPLACED,
            action: ACTION[r.action], ...(r.reason ? { reason: r.reason } : {}),
        }));
        return {
            installed: details.filter(d => d.success).length,
            skipped: details.filter(d => d.action === 'skipped').length,
            failed: details.filter(d => d.action === 'failed').length,
            details,
        };
    };
    const remove = async (repoId: string, name: string) => { await rpc.deleteExtension({ id: `skill:${name}`, repoId }); };
    /** Turn skills off (and the rest of `known` back on) at one scope, one call per change. */
    const setDisabled = async (repoId: string, next: string[]) => {
        const list = await entries(repoId);
        const field = repoId ? 'repoSetting' : 'globalSetting';
        const now = new Set(list.filter(s => s[field] === ExtensionSetting.OFF).map(s => s.name));
        const want = new Set(next);
        const changes = unique([...list.map(s => s.name), ...next]).filter(n => now.has(n) !== want.has(n));
        for (const name of changes) {
            await rpc.updateExtension({
                extension: { id: `skill:${name}`, [field]: want.has(name) ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED },
                updateMask: { paths: [repoId ? 'repo_setting' : 'global_setting'] }, repoId,
            });
        }
    };
    const configured = async (repoId: string) => {
        const res = await folders(repoId);
        const origin = repoId ? SkillOrigin.EXTRA_FOLDER : SkillOrigin.GLOBAL_EXTRA_FOLDER;
        return { res, list: unique(res.extensions.filter(f => f.origin === origin && f.configured).map(f => f.configured)) };
    };
    const setFolders = async (repoId: string, next: string[]) => {
        const { list } = await configured(repoId);
        for (const gone of list.filter(f => !next.includes(f))) {await rpc.deleteExtension({ id: `skill-folder:${gone}`, repoId });}
        for (const added of next.filter(f => !list.includes(f))) {await rpc.installExtension({ kind: ExtensionKind.SKILL_FOLDER, source: added, repoId });}
    };
    const globalConfig = async () => {
        const [list, { res, list: extra }] = await Promise.all([entries(''), configured('')]);
        return {
            globalDisabledSkills: list.filter(s => s.globalSetting === ExtensionSetting.OFF).map(s => s.name),
            globalSkillsDir: res.extensions.find(f => f.origin === SkillOrigin.GLOBAL)?.path ?? '',
            globalExtraFolders: extra,
            autoDetectDefaultFolders: res.autoDetect,
        };
    };

    return {
        async listGlobal() { return (await skills('')).map(s => skillToRecord(s)); },
        listBundledGlobal: () => bundled(''),
        detailGlobal: (name: string) => detail('', name),
        scanGlobal: (req: { url: string }) => scan('', req.url),
        installGlobal: (req: InstallSkillsInput) => install('', req),
        getGlobalConfig: globalConfig,
        async updateGlobalConfig(req: { globalDisabledSkills: string[]; globalExtraFolders?: string[]; autoDetectDefaultFolders?: boolean }) {
            await setDisabled('', req.globalDisabledSkills);
            if (req.globalExtraFolders) {await setFolders('', req.globalExtraFolders);}
            if (req.autoDetectDefaultFolders !== undefined) {
                await rpc.updateExtension({
                    extension: { autoDetect: req.autoDetectDefaultFolders ? ExtensionSetting.ON : ExtensionSetting.OFF },
                    updateMask: { paths: ['auto_detect'] },
                });
            }
            return globalConfig();
        },
        async getEffectivePaths(workspaceId?: string) {
            const res = await folders(workspaceId ?? '');
            return { ...(workspaceId ? { workspaceId } : {}), paths: res.extensions.map(folderToPath) };
        },
        deleteGlobal: (name: string) => remove('', name),
        async listWorkspace(workspaceId: string) { return (await skills(workspaceId)).map(s => skillToRecord(s)); },
        listBundledWorkspace: (workspaceId: string) => bundled(workspaceId),
        async listAllWorkspace(workspaceId: string) {
            const merged = (await skills(workspaceId)).map(s => skillToRecord(s));
            return { global: merged.filter(s => s.source === 'global'), repo: merged.filter(s => s.source === 'repo'), merged };
        },
        scanWorkspace: (workspaceId: string, req: { url: string }) => scan(workspaceId, req.url),
        async getWorkspacePath(workspaceId: string) {
            const own = (await folders(workspaceId)).extensions.find(f => f.origin === SkillOrigin.REPO);
            return {
                path: own?.path ?? '',
                skillCount: own?.skillCount ?? 0,
                accessible: !!own && own.folderStatus !== SkillFolderStatus.MISSING && own.folderStatus !== SkillFolderStatus.SKIPPED,
            };
        },
        async getWorkspaceConfig(workspaceId: string) {
            const [list, { list: extra }] = await Promise.all([entries(workspaceId), configured(workspaceId)]);
            return { disabledSkills: list.filter(s => s.repoSetting === ExtensionSetting.OFF).map(s => s.name), extraSkillFolders: extra };
        },
        async updateWorkspaceConfig(workspaceId: string, req: { disabledSkills: readonly string[]; extraSkillFolders?: readonly string[] }) {
            await setDisabled(workspaceId, [...req.disabledSkills]);
            if (req.extraSkillFolders) {await setFolders(workspaceId, [...req.extraSkillFolders]);}
            return { workspace: { id: workspaceId } };
        },
        installWorkspace: (workspaceId: string, req: InstallSkillsInput) => install(workspaceId, req),
        detailWorkspace: (workspaceId: string, name: string) => detail(workspaceId, name),
        async readWorkspaceSkillFile(workspaceId: string, name: string, filePath: string) {
            const res = await rpc.getExtension({ id: `skill:${name}`, repoId: workspaceId, filePath });
            return { path: filePath, content: res.fileContent, size: Number(res.fileSize) };
        },
        deleteWorkspace: (workspaceId: string, name: string) => remove(workspaceId, name),
    };
}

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
        updateConfigFile: async () => { /* read-only in these tests */ },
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
