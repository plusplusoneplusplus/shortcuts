/**
 * What ExtensionService's skill handlers in `coc-server` ask this process for
 * (`rust/server/src/services/skills.rs`): the folders skills are read from and
 * the settings they go by. The front reads, installs and deletes the skills
 * itself and tells this process when a list it may have cached is out of date.
 */

import * as os from 'os';
import * as path from 'path';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { changedConfigText, getConfigFilePath } from '../../config';
import { getEffectiveEnDevExtraSkillFolders, isEnDevWrapperSkillVisible } from '../endev/endev-detector';
import { resolveRepoGroupMemberSkillRoots } from '../executors/skill-config-resolver';
import type { FrontRegistration } from '../front-events';
import { sandboxProjectExtensions } from '../workspaces/project-extensions';
import { skillCache } from './skill-handler';
import { readSkillFolderConfig, withSkillFolders, type SkillFolderConfig } from './skill-ops';

export function skillsFrontRegistration({ dataDir, store, config }: {
    dataDir: string;
    store: ProcessStore;
    config: () => ResolvedCLIConfig;
}): FrontRegistration {
    const repo = async (ws: WorkspaceInfo, all: WorkspaceInfo[], withProject: boolean) => {
        const [members, extraFolders, enDevVisible, project] = await Promise.all([
            resolveRepoGroupMemberSkillRoots(store, dataDir, ws.id),
            getEffectiveEnDevExtraSkillFolders(dataDir, ws),
            isEnDevWrapperSkillVisible(dataDir, ws),
            // Only a sandbox of a project has these; one that can't be read has none.
            withProject ? sandboxProjectExtensions(store, dataDir, ws.id).catch(() => undefined) : undefined,
        ]);
        return {
            id: ws.id,
            rootPath: ws.rootPath,
            disabledSkills: ws.disabledSkills ?? [],
            configured: ws.extraSkillFolders ?? [],
            /** With the folder of the EnDev plugin, when it applies. */
            extraFolders,
            enDevVisible,
            members,
            projectSkillsDir: project?.skillsDir,
            projectSkillsOff: project?.skillsOff ?? [],
            workspaces: extraFolders.length > 0 ? all.map(({ id, rootPath }) => ({ id, rootPath })) : [],
        };
    };
    return {
        events: {
            /** The front installed or deleted skills, or changed the folders they are read from. */
            'skills-changed': { fields: [], handle: () => skillCache.clear() },
        },
        queries: {
            /** The skill settings, and those of the repo `repoId`; `repo` is missing for an unknown one. */
            'skill-context': async ({ repoId, project }) => {
                if (typeof repoId !== 'string') {return undefined;}
                const all = repoId ? await store.getWorkspaces() : [];
                const ws = all.find(w => w.id === repoId);
                return {
                    dataDir: path.resolve(dataDir),
                    cwd: process.cwd(),
                    home: os.homedir(),
                    bundledDir: getBundledSkillsPath(),
                    configFile: getConfigFilePath(),
                    pluginsEnabled: config().plugins?.enabled === true,
                    ...readSkillFolderConfig(),
                    repo: ws && await repo(ws, all, project === true),
                };
            },
            /** What config.yaml, which holds `text`, becomes with the skill folder settings in `patch`: its rules are here. */
            'skill-folder-config': async ({ text, patch }) => {
                if ((text !== null && typeof text !== 'string') || !patch || typeof patch !== 'object') {return undefined;}
                return changedConfigText(getConfigFilePath(), text ?? undefined, withSkillFolders(patch as Partial<SkillFolderConfig>), { replaceInvalid: true });
            },
        },
    };
}
