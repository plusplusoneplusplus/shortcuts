/**
 * The skills among a chat's slash commands, from the global skills
 * folder (`<dataDir>/skills`) or a repo's `.github/skills`, plus the extra
 * folders configured globally (config file `skills.globalExtraFolders`) or per
 * repo (workspace `extraSkillFolders`). Skills turned off globally live in
 * preferences.json `globalDisabledSkills`, per repo in workspace
 * `disabledSkills`.
 */

import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { loadConfigFile, getConfigFilePath } from '../../config';

/** Injectable config-file access, so tests use a temp file instead of `~/.coc/config.yaml`. */
export interface SkillConfigAccess {
    loadConfigFile: (configPath?: string) => CLIConfig | undefined;
    getConfigFilePath: () => string;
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







