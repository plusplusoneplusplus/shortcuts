/**
 * The old REST skill client's calls (`client.skills` in coc-client) over
 * ExtensionService (EXTENSION_KIND_SKILL and EXTENSION_KIND_SKILL_FOLDER),
 * keeping the REST answers' shapes. Lets the dashboard move onto the RPC
 * without changing its skill shapes. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import {
    ExtensionKind, ExtensionSetting, InstallAction, SkillFolderStatus, SkillOrigin,
    type Extension, type ExtensionService,
} from './gen/coc/v1/extension_pb';

/** The REST skill shapes (coc-client contracts/skills.ts), kept structural so this file stays dependency-free. */
export interface SkillRecord {
    name: string;
    description?: string;
    version?: string;
    variables?: string[];
    output?: string[];
    promptBody?: string;
    references?: string[];
    scripts?: string[];
    relativePath?: string;
    source?: string;
    sourceRepoId?: string;
    folderPath?: string;
    folderLabel?: string;
}

export interface DiscoveredSkillRecord {
    name: string;
    description?: string;
    path: string;
    alreadyExists?: boolean;
}

export interface SkillPathRecord {
    source: string;
    scope: 'global' | 'workspace';
    status: string;
    path: string;
    skillCount?: number;
    note?: string;
    sourceRepoId?: string;
    sourceRepoName?: string;
}

export interface InstallSkillsInput {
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

const STATUS: Record<SkillFolderStatus, string> = {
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
export function skillToRecord(x: Extension, detail = false): SkillRecord {
    const rec: SkillRecord = {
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
    return Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined)) as unknown as SkillRecord;
}

function discovered(x: Extension): DiscoveredSkillRecord {
    return { name: x.name, ...(x.description ? { description: x.description } : {}), path: x.path, alreadyExists: x.installed };
}

function folderToPath(x: Extension): SkillPathRecord {
    return {
        source: PATH_SOURCE[x.origin],
        scope: x.global ? 'global' : 'workspace',
        status: STATUS[x.folderStatus],
        path: x.path,
        ...(x.folderStatus === SkillFolderStatus.AVAILABLE || x.folderStatus === SkillFolderStatus.NO_SKILLS ? { skillCount: x.skillCount } : {}),
        ...(x.note ? { note: x.note } : {}),
        ...(x.originRepoId ? { sourceRepoId: x.originRepoId } : {}),
        ...(x.originRepoName ? { sourceRepoName: x.originRepoName } : {}),
    };
}

const unique = (values: string[]) => [...new Set(values)];

export function createSkillsFacade(rpc: Client<typeof ExtensionService>) {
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
            return { success: false, error: err instanceof Error ? err.message.replace(/^\[\w+\] /, '') : String(err), skills: [] as DiscoveredSkillRecord[] };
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
        async listGlobal(): Promise<SkillRecord[]> { return (await skills('')).map(s => skillToRecord(s)); },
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
        async listWorkspace(workspaceId: string): Promise<SkillRecord[]> { return (await skills(workspaceId)).map(s => skillToRecord(s)); },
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

export type SkillsFacade = ReturnType<typeof createSkillsFacade>;
