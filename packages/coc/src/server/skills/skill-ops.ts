/**
 * Skills and the folders they are read from, as ExtensionService serves them
 * (EXTENSION_KIND_SKILL / EXTENSION_KIND_SKILL_FOLDER): the global skills
 * folder (`<dataDir>/skills`) or a repo's `.github/skills`, plus the extra
 * folders configured globally (config file `skills.globalExtraFolders`) or per
 * repo (workspace `extraSkillFolders`). Skills turned off globally live in
 * preferences.json `globalDisabledSkills`, per repo in workspace
 * `disabledSkills`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import {
    DEFAULT_SKILLS_SETTINGS, detectSource, getBundledSkills, installBundledSkills, installSkills, isWithinDirectory, resolveClawHubToGitHub, scanForSkills,
    type DiscoveredSkill,
} from '@plusplusoneplusplus/coc-native';
import {
    ExtensionKind, ExtensionSchema, ExtensionSetting, InstallAction, InstallResultSchema, SkillFolderStatus, SkillOrigin,
    type Extension, type InstallResult,
} from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { loadConfigFile, writeConfigFile, getConfigFilePath } from '../../config';
import { getEffectiveEnDevExtraSkillFolders } from '../endev/endev-detector';
import { resolveEffectiveSkillPaths, resolveRepoGroupMemberSkillRoots, resolveSkillConfig, type EffectiveSkillPathEntry } from '../executors/skill-config-resolver';
import {
    filterVisibleSkillsForWorkspace, getCachedWorkspaceSkills, getSkillDetail, getSkillsInstallPath, inspectGlobalSkill, readInstalledSkills,
    loadSkillsForWorkspace, skillCache, workspaceSkillCacheKey, sortSkillsByUsage, type SkillInfo,
} from './skill-handler';

/** Injectable config-file access, so tests use a temp file instead of `~/.coc/config.yaml`. */
export interface SkillConfigAccess {
    loadConfigFile: (configPath?: string) => CLIConfig | undefined;
    writeConfigFile: (configPath: string, config: CLIConfig) => void;
    getConfigFilePath: () => string;
}

export interface SkillOpsDeps {
    store: ProcessStore;
    dataDir: string;
    config?: SkillConfigAccess;
}

const DEFAULT_CONFIG: SkillConfigAccess = { loadConfigFile, writeConfigFile, getConfigFilePath };
const MAX_FILE_BYTES = 1024 * 1024;
const ORIGIN: Record<NonNullable<SkillInfo['source']>, SkillOrigin> = {
    'global': SkillOrigin.GLOBAL,
    'repo': SkillOrigin.REPO,
    'bundled': SkillOrigin.BUNDLED,
    'linked-repo': SkillOrigin.LINKED_REPO,
    'repo-group-member': SkillOrigin.PROJECT_REPO,
    'extra-folder': SkillOrigin.EXTRA_FOLDER,
    'global-extra-folder': SkillOrigin.GLOBAL_EXTRA_FOLDER,
};

const FOLDER_ORIGIN: Record<EffectiveSkillPathEntry['source'], SkillOrigin> = {
    'repo': SkillOrigin.REPO,
    'repo-group-member': SkillOrigin.PROJECT_REPO,
    'managed-global': SkillOrigin.GLOBAL,
    'auto-detected': SkillOrigin.AUTO_DETECTED,
    'configured': SkillOrigin.GLOBAL_EXTRA_FOLDER,
    'repo-extra': SkillOrigin.EXTRA_FOLDER,
    'bundled': SkillOrigin.BUNDLED,
};

const FOLDER_STATUS: Record<EffectiveSkillPathEntry['status'], SkillFolderStatus> = {
    'available': SkillFolderStatus.AVAILABLE,
    'no-skills': SkillFolderStatus.NO_SKILLS,
    'missing': SkillFolderStatus.MISSING,
    'skipped': SkillFolderStatus.SKIPPED,
};

const ACTION: Record<string, InstallAction> = {
    installed: InstallAction.INSTALLED, replaced: InstallAction.REPLACED, skipped: InstallAction.SKIPPED, failed: InstallAction.FAILED,
};

export const skillExtensionId = (name: string) => `skill:${name}`;
export const skillFolderExtensionId = (folder: string) => `skill-folder:${folder}`;

/** A skill name that is one folder name (no separators, not . or ..). */
export function skillName(value: string): string {
    if (!value || value !== path.basename(value) || value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
        throw new ConnectError(`invalid skill name: ${value}`, Code.InvalidArgument);
    }
    return value;
}

const off = (yes: boolean) => yes ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED;

/** A skill as an Extension; `detail` adds the body, files and relative path. */
export function skillExtension(s: SkillInfo, state: { global: boolean; repo: boolean }, detail = false): Extension {
    return create(ExtensionSchema, {
        id: skillExtensionId(s.name), kind: ExtensionKind.SKILL, name: s.name, description: s.description ?? '', version: s.version ?? '',
        installed: true, supported: true, enabled: !state.global && !state.repo,
        globalSetting: off(state.global), repoSetting: off(state.repo),
        origin: ORIGIN[s.source ?? 'global'] ?? SkillOrigin.UNSPECIFIED, originRepoId: s.sourceRepoId ?? '',
        source: s.folderLabel ?? s.source ?? 'global', path: s.folderPath ?? '',
        skillReadError: s.readError ?? '',
        variables: s.variables ?? [], output: s.output ?? [], references: s.references ?? [], scripts: s.scripts ?? [],
        ...(detail ? { body: s.promptBody ?? '', relativePath: s.relativePath ?? '' } : {}),
    });
}

/** A skill name turned off that no skills folder has. */
function offSkill(name: string, state: { global: boolean; repo: boolean }): Extension {
    return create(ExtensionSchema, {
        id: skillExtensionId(name), kind: ExtensionKind.SKILL, name, installed: false, supported: true,
        enabled: !state.global && !state.repo, globalSetting: off(state.global), repoSetting: off(state.repo),
    });
}

function catalogSkill(d: DiscoveredSkill, origin: SkillOrigin, source: string): Extension {
    return create(ExtensionSchema, {
        id: skillExtensionId(d.name), kind: ExtensionKind.SKILL, name: d.name, description: d.description ?? '',
        installed: d.alreadyExists === true, supported: true, origin, source, path: d.path,
    });
}

function folderExtension(e: EffectiveSkillPathEntry): Extension {
    return create(ExtensionSchema, {
        id: skillFolderExtensionId(e.configured ?? e.path), kind: ExtensionKind.SKILL_FOLDER, name: path.basename(e.path) || e.path,
        installed: true, supported: e.status !== 'skipped', origin: FOLDER_ORIGIN[e.source], global: e.scope === 'global',
        path: e.path, folderStatus: FOLDER_STATUS[e.status], skillCount: e.skillCount ?? 0, note: e.note ?? '',
        configured: e.configured ?? '', source: e.configured ?? e.path,
        originRepoId: e.sourceRepoId ?? '', originRepoName: e.sourceRepoName ?? '',
    });
}

export function createSkillOps(deps: SkillOpsDeps) {
    const { store, dataDir } = deps;
    const config = deps.config ?? DEFAULT_CONFIG;
    const globalDir = path.join(dataDir, 'skills');
    const prefsPath = path.join(dataDir, 'preferences.json');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readPrefs = (): Record<string, any> => {
        try {
            return fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf-8')) : {};
        } catch {
            return {};
        }
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const writePrefs = (prefs: Record<string, any>) => {
        fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
        fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2));
    };
    const globalOff = () => new Set<string>(Array.isArray(readPrefs().globalDisabledSkills) ? readPrefs().globalDisabledSkills : []);

    /** `skills.globalExtraFolders` / `skills.autoDetectDefaultFolders`; never throws. */
    const folderConfig = () => {
        try {
            const skills = config.loadConfigFile(config.getConfigFilePath())?.skills;
            return {
                globalExtraFolders: Array.isArray(skills?.globalExtraFolders) ? skills.globalExtraFolders.filter((f): f is string => typeof f === 'string') : [],
                autoDetectDefaultFolders: typeof skills?.autoDetectDefaultFolders === 'boolean' ? skills.autoDetectDefaultFolders : true,
            };
        } catch {
            return { globalExtraFolders: [] as string[], autoDetectDefaultFolders: true };
        }
    };
    const writeFolderConfig = (patch: { globalExtraFolders?: string[]; autoDetectDefaultFolders?: boolean }) => {
        const configPath = config.getConfigFilePath();
        let existing: CLIConfig;
        try {
            existing = config.loadConfigFile(configPath) ?? ({} as CLIConfig);
        } catch {
            existing = {} as CLIConfig;
        }
        existing.skills = { ...(existing.skills ?? {}), ...patch };
        config.writeConfigFile(configPath, existing);
        skillCache.clear();
    };

    const workspace = async (repoId: string): Promise<WorkspaceInfo> => {
        const ws = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!ws) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        return ws;
    };
    const installDir = (ws: WorkspaceInfo | undefined) => ws ? getSkillsInstallPath(ws.rootPath) : globalDir;
    const invalidate = (ws: WorkspaceInfo | undefined) => { if (ws) {skillCache.delete(workspaceSkillCacheKey(ws, dataDir));} else {skillCache.clear();} };
    const scope = async (repoId: string) => repoId ? await workspace(repoId) : undefined;

    /** The skills a repo's chats see, or the global folder's (most recently used first). */
    const skillsOf = async (ws: WorkspaceInfo | undefined): Promise<SkillInfo[]> => {
        if (!ws) {
            const skills = await readInstalledSkills(globalDir);
            const usage = readPrefs().globalSkillUsage;
            return usage && typeof usage === 'object' ? sortSkillsByUsage(skills, usage) : skills;
        }
        return filterVisibleSkillsForWorkspace(await getCachedWorkspaceSkills(ws, dataDir, store, folderConfig()), ws, dataDir);
    };
    const globalSourceSkills = async (): Promise<SkillInfo[]> => {
        const { skillDirectories = [] } = await resolveSkillConfig(store, dataDir, undefined, undefined, {
            ...folderConfig(),
        });
        const seen = new Set<string>();
        const skills: SkillInfo[] = [];
        for (const dir of skillDirectories) {
            const direct = await inspectGlobalSkill(path.dirname(dir), path.basename(dir));
            const found: SkillInfo[] = [];
            if (direct) {
                found.push(direct);
            } else {
                const entries = await fs.promises.readdir(dir, { withFileTypes: true });
                for (const entry of entries) {
                    if (!entry.isDirectory()) continue;
                    const skill = await inspectGlobalSkill(dir, entry.name);
                    if (skill) found.push(skill);
                }
            }
            for (const skill of found) {
                if (seen.has(skill.name)) continue;
                seen.add(skill.name);
                skills.push({
                    ...skill,
                    source: dir === globalDir ? 'global' : dir === getBundledSkillsPath() ? 'bundled' : 'global-extra-folder',
                    folderPath: direct ? path.dirname(dir) : dir,
                });
            }
        }
        return skills;
    };
    const stateOf = (ws: WorkspaceInfo | undefined) => {
        const global = globalOff();
        const repo = new Set(ws?.disabledSkills ?? []);
        return (name: string) => ({ global: global.has(name), repo: repo.has(name) });
    };
    /** One skill with its body, from the folder it is read from. */
    const detailOf = async (ws: WorkspaceInfo | undefined, name: string): Promise<SkillInfo> => {
        if (!ws) {
            const source = (await globalSourceSkills()).find(s => s.name === name);
            const folder = source?.folderPath ?? globalDir;
            const skill = isWithinDirectory(path.join(folder, name), folder) ? await getSkillDetail(folder, name) : null;
            if (!skill) {throw new ConnectError(`skill ${name} not found`, Code.NotFound);}
            return { ...skill, source: source?.source ?? 'global', folderPath: folder };
        }
        const skill = (await loadSkillsForWorkspace(ws, dataDir, store, folderConfig())).find(s => s.name === name);
        if (!skill) {throw new ConnectError(`skill ${name} not found`, Code.NotFound);}
        skill.relativePath = skill.source === 'repo'
            ? path.join(DEFAULT_SKILLS_SETTINGS.installPath, name)
            : path.join(skill.folderPath ?? '', name);
        return skill;
    };
    const readFile = (skill: SkillInfo, name: string, rel: string) => {
        const dir = path.join(skill.folderPath ?? globalDir, name);
        const abs = path.resolve(dir, rel);
        if (!isWithinDirectory(abs, dir)) {throw new ConnectError('the file must be inside the skill folder', Code.InvalidArgument);}
        if (!fs.existsSync(abs)) {throw new ConnectError(`file ${rel} not found`, Code.NotFound);}
        const stat = fs.statSync(abs);
        if (!stat.isFile()) {throw new ConnectError(`${rel} is not a file`, Code.InvalidArgument);}
        if (stat.size > MAX_FILE_BYTES) {throw new ConnectError('file too large (max 1 MiB)', Code.InvalidArgument);}
        return { content: fs.readFileSync(abs, 'utf-8'), size: stat.size };
    };

    const folderEntries = async (ws: WorkspaceInfo | undefined) => {
        const cfg = folderConfig();
        const repoGroupMembers = await resolveRepoGroupMemberSkillRoots(store, dataDir, ws?.id);
        return resolveEffectiveSkillPaths({
            dataDir,
            workspaceRootPath: ws?.rootPath,
            repoGroupMembers,
            extraSkillFolders: ws ? await getEffectiveEnDevExtraSkillFolders(dataDir, ws) : undefined,
            globalExtraFolders: cfg.globalExtraFolders,
            autoDetectDefaultFolders: cfg.autoDetectDefaultFolders,
        });
    };

    /** The parsed source for a scan or install, resolving ClawHub to GitHub. */
    const parseSource = async (input: string, root: string) => {
        const parsed = detectSource(input, root);
        if (!parsed.success) {throw new ConnectError(parsed.error, Code.InvalidArgument);}
        if (parsed.source.type !== 'clawhub') {return parsed.source;}
        const resolved = await resolveClawHubToGitHub(parsed.source);
        if (!resolved.success) {throw new ConnectError(resolved.error, Code.InvalidArgument);}
        return resolved.source;
    };

    return {
        get autoDetect() { return folderConfig().autoDetectDefaultFolders; },

        setAutoDetect(on: boolean) { writeFolderConfig({ autoDetectDefaultFolders: on }); },

        async shadowed(repoId: string, pluginSkillDirectories: string[], globalEnabled: boolean) {
            const ws = await workspace(repoId);
            const result = await resolveSkillConfig(store, dataDir, repoId, ws.rootPath, {
                ...folderConfig(), unifiedSkills: true, pluginSkillDirectories, globalEnabled, includeShadowed: true,
            });
            return result.shadowed ?? [];
        },

        async list(repoId: string, available: boolean, includeGlobalSources = false): Promise<Extension[]> {
            const ws = await scope(repoId);
            const state = stateOf(ws);
            const skills = !ws && includeGlobalSources ? await globalSourceSkills() : await skillsOf(ws);
            const out = skills.map(s => skillExtension(s, state(s.name)));
            // Names turned off that no folder has (yet): listed as not installed, so they can be turned back on.
            const have = new Set(skills.map(s => s.name));
            const offNames = new Set([...globalOff(), ...(ws?.disabledSkills ?? [])]);
            out.push(...[...offNames].filter(n => !have.has(n)).map(n => offSkill(n, state(n))));
            if (available) {
                out.push(...getBundledSkills(getBundledSkillsPath(), installDir(ws)).filter(b => !have.has(b.name)).map(b => catalogSkill(b, SkillOrigin.BUNDLED, 'bundled')));
            }
            return out;
        },

        async get(repoId: string, name: string, filePath: string) {
            const ws = await scope(repoId);
            const skill = await detailOf(ws, skillName(name));
            const file = filePath ? readFile(skill, name, filePath) : undefined;
            return { extension: skillExtension(skill, stateOf(ws)(name), true), fileContent: file?.content ?? '', fileSize: BigInt(file?.size ?? 0) };
        },

        async install(repoId: string, req: { source: string; names: string[]; replace: boolean; dryRun: boolean }): Promise<{ extensions: Extension[]; results: InstallResult[] }> {
            const ws = await scope(repoId);
            const dir = installDir(ws);
            const wanted = (name: string) => !req.names.length || req.names.includes(name);
            const origin = ws ? SkillOrigin.REPO : SkillOrigin.GLOBAL;
            let found: DiscoveredSkill[];
            let install: (skills: DiscoveredSkill[]) => Promise<{ details: { name: string; action: string; reason?: string }[] }>;
            if (req.source === 'bundled') {
                found = getBundledSkills(getBundledSkillsPath(), dir).filter(s => wanted(s.name));
                install = skills => installBundledSkills(skills, dir, req.replace);
            } else {
                const source = await parseSource(req.source, ws?.rootPath ?? dataDir);
                const scanned = await scanForSkills(source, dir);
                if (!scanned.success) {throw new ConnectError(scanned.error || 'found no skills', Code.InvalidArgument);}
                found = scanned.skills.filter(s => wanted(s.name));
                install = skills => installSkills(skills, source, dir, req.replace);
            }
            if (req.dryRun) {return { extensions: found.map(s => catalogSkill(s, origin, req.source)), results: [] };}
            if (!found.length) {return { extensions: [], results: [] };}
            fs.mkdirSync(dir, { recursive: true });
            const result = await install(found);
            invalidate(ws);
            const results = result.details.map(d => create(InstallResultSchema, { name: d.name, action: ACTION[d.action] ?? InstallAction.FAILED, reason: d.reason ?? '' }));
            const done = new Set(results.filter(r => r.action === InstallAction.INSTALLED || r.action === InstallAction.REPLACED).map(r => r.name));
            const state = stateOf(ws);
            const extensions = (await readInstalledSkills(dir)).filter(s => done.has(s.name))
                .map(s => skillExtension({ ...s, source: ws ? 'repo' : 'global', folderPath: dir, folderLabel: ws ? 'repo' : 'global' }, state(s.name)));
            return { extensions, results };
        },

        /** Turn a skill off (or back on) for a repo, or everywhere without one; the skill need not be installed. */
        async setOff(repoId: string, name: string, isOff: boolean): Promise<Extension> {
            const ws = await scope(repoId);
            skillName(name);
            const toggle = (list: string[]) => [...list.filter(n => n !== name), ...(isOff ? [name] : [])];
            if (ws) {
                await store.updateWorkspace(ws.id, { disabledSkills: toggle(ws.disabledSkills ?? []) });
            } else {
                const prefs = readPrefs();
                prefs.globalDisabledSkills = toggle(Array.isArray(prefs.globalDisabledSkills) ? prefs.globalDisabledSkills : []);
                writePrefs(prefs);
            }
            const fresh = await scope(repoId);
            const skill = (await skillsOf(fresh)).find(s => s.name === name);
            return skill ? skillExtension(skill, stateOf(fresh)(name)) : offSkill(name, stateOf(fresh)(name));
        },

        /** Delete an installed skill from the repo's .github/skills (or the global folder). */
        async delete(repoId: string, name: string): Promise<void> {
            const ws = await scope(repoId);
            const dir = installDir(ws);
            const skillDir = path.join(dir, skillName(name));
            if (!isWithinDirectory(skillDir, dir)) {throw new ConnectError('invalid skill name', Code.InvalidArgument);}
            if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {throw new ConnectError(`skill ${name} is not installed here`, Code.NotFound);}
            fs.rmSync(skillDir, { recursive: true, force: true });
            invalidate(ws);
        },

        async folders(repoId: string): Promise<Extension[]> {
            return (await folderEntries(await scope(repoId))).map(folderExtension);
        },

        async getFolder(repoId: string, key: string): Promise<Extension> {
            const found = (await folderEntries(await scope(repoId))).find(e => e.path === key || e.configured === key);
            if (!found) {throw new ConnectError(`skill folder ${key} not found`, Code.NotFound);}
            return folderExtension(found);
        },

        /** Add an extra skill folder to the repo, or the global ones without a repo. */
        async addFolder(repoId: string, folder: string): Promise<Extension> {
            const ws = await scope(repoId);
            const list = ws ? ws.extraSkillFolders ?? [] : folderConfig().globalExtraFolders;
            if (!list.includes(folder)) {
                if (ws) {
                    await store.updateWorkspace(ws.id, { extraSkillFolders: [...list, folder] });
                    invalidate(ws);
                } else {
                    writeFolderConfig({ globalExtraFolders: [...list, folder] });
                }
            }
            const entries = await folderEntries(await scope(repoId));
            const added = entries.find(e => e.configured === folder);
            return added ? folderExtension(added) : create(ExtensionSchema, {
                id: skillFolderExtensionId(folder), kind: ExtensionKind.SKILL_FOLDER, name: folder, installed: true, configured: folder, source: folder, path: folder,
                origin: ws ? SkillOrigin.EXTRA_FOLDER : SkillOrigin.GLOBAL_EXTRA_FOLDER, global: !ws, folderStatus: SkillFolderStatus.MISSING,
            });
        },

        /** Remove a configured extra folder (by its configured value or a path it resolved to). */
        async removeFolder(repoId: string, key: string): Promise<void> {
            const ws = await scope(repoId);
            const list = ws ? ws.extraSkillFolders ?? [] : folderConfig().globalExtraFolders;
            let target = list.find(f => f === key);
            if (!target) {
                const entry = (await folderEntries(ws)).find(e => e.path === key && e.configured && list.includes(e.configured));
                target = entry?.configured;
            }
            if (!target) {throw new ConnectError(`${key} is not a configured skill folder here`, Code.NotFound);}
            const rest = list.filter(f => f !== target);
            if (ws) {
                await store.updateWorkspace(ws.id, { extraSkillFolders: rest });
                invalidate(ws);
            } else {
                writeFolderConfig({ globalExtraFolders: rest });
            }
        },
    };
}

export type SkillOps = ReturnType<typeof createSkillOps>;
