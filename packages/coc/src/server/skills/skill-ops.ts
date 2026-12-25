/**
 * The skills among a chat's slash commands, from the global skills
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
import { listGlobalSkills } from '@plusplusoneplusplus/coc-native';
import {
    ExtensionKind, ExtensionSchema, ExtensionSetting, SkillOrigin,
    type Extension,
} from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { loadConfigFile, getConfigFilePath } from '../../config';
import {
    filterVisibleSkillsForWorkspace, getCachedWorkspaceSkills, type SkillInfo,
} from './skill-handler';

/** Injectable config-file access, so tests use a temp file instead of `~/.coc/config.yaml`. */
export interface SkillConfigAccess {
    loadConfigFile: (configPath?: string) => CLIConfig | undefined;
    getConfigFilePath: () => string;
}

export interface SkillOpsDeps {
    store: ProcessStore;
    dataDir: string;
    config?: SkillConfigAccess;
}

const DEFAULT_CONFIG: SkillConfigAccess = { loadConfigFile, getConfigFilePath };

/** The global extra skill folders and whether default ones are detected. */
export interface SkillFolderConfig {
    globalExtraFolders: string[];
    autoDetectDefaultFolders: boolean;
}

/** `skills.globalExtraFolders` / `skills.autoDetectDefaultFolders`; never throws. */
export function readSkillFolderConfig(config: Pick<SkillConfigAccess, 'loadConfigFile' | 'getConfigFilePath'> = DEFAULT_CONFIG): SkillFolderConfig {
    try {
        const skills = config.loadConfigFile(config.getConfigFilePath())?.skills;
        return {
            globalExtraFolders: Array.isArray(skills?.globalExtraFolders) ? skills.globalExtraFolders.filter((f): f is string => typeof f === 'string') : [],
            autoDetectDefaultFolders: typeof skills?.autoDetectDefaultFolders === 'boolean' ? skills.autoDetectDefaultFolders : true,
        };
    } catch {
        return { globalExtraFolders: [], autoDetectDefaultFolders: true };
    }
}

const ORIGIN: Record<NonNullable<SkillInfo['source']>, SkillOrigin> = {
    'global': SkillOrigin.GLOBAL,
    'repo': SkillOrigin.REPO,
    'bundled': SkillOrigin.BUNDLED,
    'linked-repo': SkillOrigin.LINKED_REPO,
    'repo-group-member': SkillOrigin.PROJECT_REPO,
    'extra-folder': SkillOrigin.EXTRA_FOLDER,
    'global-extra-folder': SkillOrigin.GLOBAL_EXTRA_FOLDER,
};

const skillExtensionId = (name: string) => `skill:${name}`;

const off = (yes: boolean) => yes ? ExtensionSetting.OFF : ExtensionSetting.UNSPECIFIED;

function skillExtension(s: SkillInfo, state: { global: boolean; repo: boolean }): Extension {
    return create(ExtensionSchema, {
        id: skillExtensionId(s.name), kind: ExtensionKind.SKILL, name: s.name, description: s.description ?? '', version: s.version ?? '',
        installed: true, supported: true, enabled: !state.global && !state.repo,
        globalSetting: off(state.global), repoSetting: off(state.repo),
        origin: ORIGIN[s.source ?? 'global'] ?? SkillOrigin.UNSPECIFIED, originRepoId: s.sourceRepoId ?? '',
        source: s.folderLabel ?? s.source ?? 'global', path: s.folderPath ?? '',
        skillReadError: s.readError ?? '',
        variables: s.variables ?? [], output: s.output ?? [], references: s.references ?? [], scripts: s.scripts ?? [],
    });
}

/** A skill name turned off that no skills folder has. */
function offSkill(name: string, state: { global: boolean; repo: boolean }): Extension {
    return create(ExtensionSchema, {
        id: skillExtensionId(name), kind: ExtensionKind.SKILL, name, installed: false, supported: true,
        enabled: !state.global && !state.repo, globalSetting: off(state.global), repoSetting: off(state.repo),
    });
}

export function createSkillOps(deps: SkillOpsDeps) {
    const { store, dataDir } = deps;
    const config = deps.config ?? DEFAULT_CONFIG;
    const prefsPath = path.join(dataDir, 'preferences.json');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const readPrefs = (): Record<string, any> => {
        try {
            return fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf-8')) : {};
        } catch {
            return {};
        }
    };
    const globalOff = () => new Set<string>(Array.isArray(readPrefs().globalDisabledSkills) ? readPrefs().globalDisabledSkills : []);

    const folderConfig = () => readSkillFolderConfig(config);
    const workspace = async (repoId: string): Promise<WorkspaceInfo> => {
        const ws = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!ws) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        return ws;
    };
    const scope = async (repoId: string) => repoId ? await workspace(repoId) : undefined;

    /** The skills a repo's chats see, or the global folder's (most recently used first). */
    const skillsOf = async (ws: WorkspaceInfo | undefined): Promise<SkillInfo[]> => {
        if (!ws) return listGlobalSkills(dataDir);
        return filterVisibleSkillsForWorkspace(await getCachedWorkspaceSkills(ws, dataDir, store, folderConfig()), ws, dataDir);
    };
    const stateOf = (ws: WorkspaceInfo | undefined) => {
        const global = globalOff();
        const repo = new Set(ws?.disabledSkills ?? []);
        return (name: string) => ({ global: global.has(name), repo: repo.has(name) });
    };
    return {
        async list(repoId: string): Promise<Extension[]> {
            const ws = await scope(repoId);
            const state = stateOf(ws);
            const skills = await skillsOf(ws);
            const out = skills.map(s => skillExtension(s, state(s.name)));
            // Names turned off that no folder has (yet): listed as not installed, so they can be turned back on.
            const have = new Set(skills.map(s => s.name));
            const offNames = new Set([...globalOff(), ...(ws?.disabledSkills ?? [])]);
            out.push(...[...offNames].filter(n => !have.has(n)).map(n => offSkill(n, state(n))));
            return out;
        },
    };
}

export type SkillOps = ReturnType<typeof createSkillOps>;
