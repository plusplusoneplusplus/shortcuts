/**
 * What ExtensionService's skill handlers in `coc-server`, and what picks a
 * chat's skills there, ask this process for
 * (`rust/server/src/services/skills.rs`): the folders skills are read from and
 * the settings they go by. The front reads, installs and deletes the skills
 * itself and tells this process when a list it may have cached is out of date.
 */

import * as os from 'os';
import * as path from 'path';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { getConfigFilePath } from '../../config';
import { getEffectiveEnDevExtraSkillFolders, isEnDevWrapperSkillVisible } from '../endev/endev-detector';
import { resolveRepoGroupMemberSkillRoots } from '../executors/skill-config-resolver';
import type { FrontRegistration } from '../front-events';
import { enabledSandboxPlugins } from '../sandboxes/sandbox-plugins';
import { sandboxProjectExtensions } from '../workspaces/project-extensions';
import { skillCache } from './skill-handler';
import { readSkillFolderConfig } from './skill-ops';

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
    /** The plugins and Global skills a sandbox came with, or why they can't be used. */
    const sandboxPlugins = async (repoId: string, chatId: string) => {
        try {
            const plugins = await enabledSandboxPlugins(dataDir, repoId || undefined, chatId || undefined);
            return { sandboxPlugins: plugins && {
                globalEnabled: plugins.globalEnabled,
                globalDisabledSkills: plugins.globalDisabledSkills,
                globalSkillsDir: plugins.globalSkillsDir,
                plugins: plugins.plugins.map(({ dir, hasSkills }) => ({ dir, hasSkills })),
            } };
        } catch (error) {
            return { sandboxPluginsError: error instanceof Error ? error.message : String(error) };
        }
    };
    return {
        events: {
            /** The front installed or deleted skills, or changed the folders they are read from. */
            'skills-changed': { fields: [], handle: () => skillCache.clear() },
        },
        queries: {
            /**
             * The skill settings, and those of the repo `repoId`; `repo` is
             * missing for an unknown one. With a `chatId` (empty for a chat
             * without one yet), also what the chat's sandbox came with.
             */
            'skill-context': async ({ repoId, project, chatId }) => {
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
                    ...(typeof chatId === 'string' ? await sandboxPlugins(repoId, chatId) : {}),
                };
            },
        },
    };
}
