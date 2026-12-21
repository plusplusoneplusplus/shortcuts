/**
 * Skills and skill folders on ExtensionService (EXTENSION_KIND_SKILL and
 * EXTENSION_KIND_SKILL_FOLDER) for one repo, or globally when `repoId` is
 * empty. Calls go to the server behind the client the caller holds, so a
 * remote clone's skills are read and changed on the server that owns it.
 * Answers become the dashboard's skill models (`SkillInfo`, `DiscoveredSkill`,
 * `EffectiveSkillPath`, ...).
 */

import {
    ExtensionKind, ExtensionService, ExtensionSetting, InstallAction, SkillFolderStatus, SkillOrigin, type Extension,
} from '@plusplusoneplusplus/coc-api';
import type {
    DiscoveredSkill, EffectiveSkillPath, GlobalSkillsConfig, InstallSkillDetail, InstallSkillsRequest, InstallSkillsResponse,
    ScanSkillsResponse, SkillFileResponse, SkillInfo, SkillSource, WorkspaceSkillsConfig, WorkspaceSkillsPathResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';

type Target = Pick<CocClient, 'options'>;

/** ExtensionService on the server behind `client`. */
export function skillExtensions(client: Target) {
    return createRpcClient(ExtensionService, rpcTargetOf(client));
}

const SKILL_SOURCE: Record<SkillOrigin, SkillSource | undefined> = {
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

const PATH_SOURCE: Record<SkillOrigin, EffectiveSkillPath['source']> = {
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

const FOLDER_STATUS: Record<SkillFolderStatus, EffectiveSkillPath['status']> = {
    [SkillFolderStatus.UNSPECIFIED]: 'missing',
    [SkillFolderStatus.AVAILABLE]: 'available',
    [SkillFolderStatus.NO_SKILLS]: 'no-skills',
    [SkillFolderStatus.MISSING]: 'missing',
    [SkillFolderStatus.SKIPPED]: 'skipped',
};

const INSTALL_ACTION: Record<InstallAction, InstallSkillDetail['action']> = {
    [InstallAction.UNSPECIFIED]: 'failed',
    [InstallAction.INSTALLED]: 'installed',
    [InstallAction.REPLACED]: 'replaced',
    [InstallAction.SKIPPED]: 'skipped',
    [InstallAction.FAILED]: 'failed',
};

const some = <T>(v: T[]) => (v.length ? v : undefined);
const str = (v: string) => v || undefined;
const unique = (values: string[]) => [...new Set(values)];
const skillId = (name: string) => `skill:${name}`;

/** A skill extension as a SkillInfo; `detail` adds the prompt body and file path. */
export function skillInfo(x: Extension, detail = false): SkillInfo {
    const info: SkillInfo = {
        name: x.name,
        description: str(x.description),
        readError: str(x.skillReadError),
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
        info.promptBody = x.body;
        info.relativePath = str(x.relativePath);
    }
    return Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined)) as unknown as SkillInfo;
}

function discoveredSkill(x: Extension): DiscoveredSkill {
    return { name: x.name, ...(x.description ? { description: x.description } : {}), path: x.path, alreadyExists: x.installed };
}

function skillPath(x: Extension): EffectiveSkillPath {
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

/** Every skill entry, including turned-off names that are not installed. */
async function skillEntries(client: Target, repoId: string): Promise<Extension[]> {
    return (await skillExtensions(client).listExtensions({ kinds: [ExtensionKind.SKILL], repoId })).extensions;
}

function skillFolders(client: Target, repoId: string) {
    return skillExtensions(client).listExtensions({ kinds: [ExtensionKind.SKILL_FOLDER], repoId });
}

/** The installed skills a repo sees (its own, linked and global ones), or the global skills. */
export async function listSkills(client: Target, repoId: string): Promise<SkillInfo[]> {
    return (await skillEntries(client, repoId)).filter(s => s.installed).map(s => skillInfo(s));
}

export async function listGlobalSkills(client: Target): Promise<SkillInfo[]> {
    const result = await skillExtensions(client).listExtensions({ kinds: [ExtensionKind.SKILL], globalSkillSources: true });
    return result.extensions.filter(s => s.installed).map(s => skillInfo(s));
}

export interface SkillConflict {
    name: string;
    source: string;
    shadowedBy: string;
}

export async function listSkillConflicts(client: Target, repoId: string): Promise<SkillConflict[]> {
    const result = await skillExtensions(client).listExtensions({ kinds: [ExtensionKind.SKILL], repoId, skillConflicts: true });
    return result.skillConflicts.map(({ name, source, shadowedBy }) => ({ name, source, shadowedBy }));
}

/** One skill with its prompt body. */
export async function getSkill(client: Target, repoId: string, name: string): Promise<SkillInfo> {
    const { extension } = await skillExtensions(client).getExtension({ id: skillId(name), repoId });
    if (!extension) {throw new Error(`Skill not found: ${name}`);}
    return skillInfo(extension, true);
}

/** A file inside a skill's folder. */
export async function readSkillFile(client: Target, repoId: string, name: string, filePath: string): Promise<SkillFileResponse> {
    const res = await skillExtensions(client).getExtension({ id: skillId(name), repoId, filePath });
    return { path: filePath, content: res.fileContent, size: Number(res.fileSize) };
}

export async function deleteSkill(client: Target, repoId: string, name: string): Promise<void> {
    await skillExtensions(client).deleteExtension({ id: skillId(name), repoId });
}

/** The skills bundled with CoC, marked when already installed. */
export async function listBundledSkills(client: Target, repoId: string): Promise<DiscoveredSkill[]> {
    const res = await skillExtensions(client).installExtension({ kind: ExtensionKind.SKILL, source: 'bundled', repoId, dryRun: true });
    return res.extensions.map(discoveredSkill);
}

/** The skills found at a URL or path; a refusal comes back as `success: false`. */
export async function scanSkills(client: Target, repoId: string, url: string): Promise<ScanSkillsResponse> {
    try {
        const res = await skillExtensions(client).installExtension({ kind: ExtensionKind.SKILL, source: url, repoId, dryRun: true });
        return { success: true, skills: res.extensions.map(discoveredSkill) };
    } catch (err) {
        return { success: false, error: err instanceof Error ? err.message.replace(/^\[\w+\] /, '') : String(err), skills: [] };
    }
}

export async function installSkills(client: Target, repoId: string, req: InstallSkillsRequest): Promise<InstallSkillsResponse> {
    const bundled = req.source === 'bundled';
    const res = await skillExtensions(client).installExtension({
        kind: ExtensionKind.SKILL,
        source: bundled ? 'bundled' : req.url ?? '',
        repoId,
        names: bundled ? req.skills ?? [] : (req.skillsToInstall ?? []).map(s => s.name),
        replace: req.replace === true,
    });
    const details: InstallSkillDetail[] = res.results.map(r => ({
        name: r.name,
        success: r.action === InstallAction.INSTALLED || r.action === InstallAction.REPLACED,
        action: INSTALL_ACTION[r.action],
        ...(r.reason ? { reason: r.reason } : {}),
    }));
    return {
        installed: details.filter(d => d.success).length,
        skipped: details.filter(d => d.action === 'skipped').length,
        failed: details.filter(d => d.action === 'failed').length,
        details,
    };
}

/** Extra skill folders configured at one scope. */
async function configuredFolders(client: Target, repoId: string) {
    const res = await skillFolders(client, repoId);
    const origin = repoId ? SkillOrigin.EXTRA_FOLDER : SkillOrigin.GLOBAL_EXTRA_FOLDER;
    return { res, list: unique(res.extensions.filter(f => f.origin === origin && f.configured).map(f => f.configured)) };
}

/** Turn `next` off at one scope and every other known skill back on: one UpdateExtension per change. */
async function setDisabled(client: Target, repoId: string, next: string[]): Promise<void> {
    const rpc = skillExtensions(client);
    const list = await skillEntries(client, repoId);
    const field = repoId ? 'repoSetting' : 'globalSetting';
    const now = new Set(list.filter(s => s[field] === ExtensionSetting.OFF).map(s => s.name));
    const want = new Set(next);
    const changes = unique([...list.map(s => s.name), ...next]).filter(n => now.has(n) !== want.has(n));
    for (const name of changes) {
        await rpc.updateExtension({
            extension: { id: skillId(name), [field]: want.has(name) ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED },
            updateMask: { paths: [repoId ? 'repo_setting' : 'global_setting'] },
            repoId,
        });
    }
}

/** Make the extra folders at one scope exactly `next`. */
async function setFolders(client: Target, repoId: string, next: string[]): Promise<void> {
    const rpc = skillExtensions(client);
    const { list } = await configuredFolders(client, repoId);
    for (const gone of list.filter(f => !next.includes(f))) {await rpc.deleteExtension({ id: `skill-folder:${gone}`, repoId });}
    for (const added of next.filter(f => !list.includes(f))) {await rpc.installExtension({ kind: ExtensionKind.SKILL_FOLDER, source: added, repoId });}
}

/** A repo's turned-off skills and extra skill folders. */
export async function getSkillSettings(client: Target, repoId: string): Promise<WorkspaceSkillsConfig> {
    const [list, { list: extra }] = await Promise.all([skillEntries(client, repoId), configuredFolders(client, repoId)]);
    return { disabledSkills: list.filter(s => s.repoSetting === ExtensionSetting.OFF).map(s => s.name), extraSkillFolders: extra };
}

/** Set a repo's turned-off skills, and its extra folders when given. */
export async function setSkillSettings(client: Target, repoId: string, next: { disabledSkills: readonly string[]; extraSkillFolders?: readonly string[] }): Promise<void> {
    await setDisabled(client, repoId, [...next.disabledSkills]);
    if (next.extraSkillFolders) {await setFolders(client, repoId, [...next.extraSkillFolders]);}
}

export async function getGlobalSkillSettings(client: Target): Promise<GlobalSkillsConfig> {
    const [list, { res, list: extra }] = await Promise.all([skillEntries(client, ''), configuredFolders(client, '')]);
    return {
        globalDisabledSkills: list.filter(s => s.globalSetting === ExtensionSetting.OFF).map(s => s.name),
        globalSkillsDir: res.extensions.find(f => f.origin === SkillOrigin.GLOBAL)?.path ?? '',
        globalExtraFolders: extra,
        autoDetectDefaultFolders: res.autoDetect,
    };
}

export async function setGlobalSkillEnabled(client: Target, name: string, enabled: boolean): Promise<void> {
    await skillExtensions(client).updateExtension({
        extension: { id: skillId(name), globalSetting: enabled ? ExtensionSetting.UNSPECIFIED : ExtensionSetting.OFF },
        updateMask: { paths: ['global_setting'] },
    });
}

/** Change the global skill settings given; answers the settings after the change. */
export async function setGlobalSkillSettings(
    client: Target,
    next: { globalDisabledSkills?: string[]; globalExtraFolders?: string[]; autoDetectDefaultFolders?: boolean },
): Promise<GlobalSkillsConfig> {
    if (next.globalDisabledSkills) {await setDisabled(client, '', next.globalDisabledSkills);}
    if (next.globalExtraFolders) {await setFolders(client, '', next.globalExtraFolders);}
    if (next.autoDetectDefaultFolders !== undefined) {
        await skillExtensions(client).updateExtension({
            extension: { autoDetect: next.autoDetectDefaultFolders ? ExtensionSetting.ON : ExtensionSetting.OFF },
            updateMask: { paths: ['auto_detect'] },
        });
    }
    return getGlobalSkillSettings(client);
}

/** Every folder skills are read from for a repo (or globally), in resolution order. */
export async function listSkillPaths(client: Target, repoId = ''): Promise<EffectiveSkillPath[]> {
    return (await skillFolders(client, repoId)).extensions.map(skillPath);
}

/** A repo's own skills folder. */
export async function getRepoSkillFolder(client: Target, repoId: string): Promise<WorkspaceSkillsPathResponse> {
    const own = (await skillFolders(client, repoId)).extensions.find(f => f.origin === SkillOrigin.REPO);
    return {
        path: own?.path ?? '',
        skillCount: own?.skillCount ?? 0,
        accessible: !!own && own.folderStatus !== SkillFolderStatus.MISSING && own.folderStatus !== SkillFolderStatus.SKIPPED,
    };
}
