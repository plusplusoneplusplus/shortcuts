/**
 * The skills a chat's agent gets: the folders to read them from and the names
 * that are off. With `COC_STORE_OWNER_CHAT_SKILLS=server`, `coc-server` picks
 * them (`rust/server/src/chat_skills.rs` in coc-native) by the same rules, and
 * asks this process only for the settings (`skill-context`).
 */

import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { internalChannel, storeOwner, type StoreOwner } from '@plusplusoneplusplus/coc-native';
import { chatPluginSkillDirectories, isGlobalSkillsPluginEnabled, skillDirectoriesForPlugins } from '../plugins';
import { enabledSandboxPlugins } from '../sandboxes/sandbox-plugins';
import { resolveSkillConfig, type SkillFolderOptions } from './skill-config-resolver';

export interface ChatSkills {
    skillDirectories?: string[];
    disabledSkills?: string[];
}

export type PickChatSkills = (workspaceId: string | undefined, workingDirectory?: string, context?: { chatId?: string }) => Promise<ChatSkills>;

export interface ChatSkillsDeps {
    store: ProcessStore;
    dataDir: string | undefined;
    /**
     * The live `skills` settings: the already-resolved snapshot, so a malformed
     * config surfaces once at load time instead of silently degrading every
     * chat to the default folders.
     */
    folders: () => SkillFolderOptions;
    pluginsEnabled: () => boolean;
}

/** Longer than coc-server waits for a sandbox's plugins to be downloaded. */
const PICK_TIMEOUT_MS = 130_000;

export function createChatSkills({ store, dataDir, folders, pluginsEnabled }: ChatSkillsDeps, owner: StoreOwner = storeOwner('chat_skills')): PickChatSkills {
    if (owner === 'server') {
        return (repoId = '', folder = '', { chatId = '' } = {}) =>
            internalChannel().call<ChatSkills>('chat_skills', 'pick', { repoId, folder, chatId }, PICK_TIMEOUT_MS);
    }
    return async (workspaceId, workingDirectory, context) => {
        const { globalExtraFolders, autoDetectDefaultFolders } = folders();
        const unifiedSkills = pluginsEnabled();
        const pluginsDir = dataDir ?? path.join(os.homedir(), '.coc');
        const pluginContext = { projectId: workspaceId, chatId: context?.chatId };
        const forwarded = await enabledSandboxPlugins(pluginsDir, workspaceId, context?.chatId);
        if (forwarded && !unifiedSkills) {throw new Error('Remote sandbox plugins require plugins.enabled on this server');}
        const [pluginSkillDirectories, globalEnabled] = forwarded
            ? [await skillDirectoriesForPlugins(forwarded.plugins), forwarded.globalEnabled]
            : unifiedSkills
                ? await Promise.all([
                    chatPluginSkillDirectories(pluginsDir, pluginContext),
                    isGlobalSkillsPluginEnabled(pluginsDir, pluginContext),
                ])
                : [[], true];
        return resolveSkillConfig(store, dataDir, workspaceId, workingDirectory, {
            globalExtraFolders,
            autoDetectDefaultFolders,
            unifiedSkills,
            pluginSkillDirectories,
            globalEnabled,
            ...(forwarded ? { forwardedGlobal: { skillDirectory: forwarded.globalSkillsDir, disabledSkills: forwarded.globalDisabledSkills } } : {}),
        });
    };
}
