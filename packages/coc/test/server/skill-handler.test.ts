import { expect, it } from 'vitest';
import { readSkillFolderConfig } from '../../src/server/skills/skill-ops';

it('a config file that cannot be read gives the defaults for the skill folders', () => {
    let config: { globalExtraFolders?: unknown; autoDetectDefaultFolders?: unknown } | undefined;
    const configFile = {
        loadConfigFile: () => {
            if (config === undefined) {throw new Error('not a config file');}
            return { skills: config } as never;
        },
        getConfigFilePath: () => 'config.yaml',
    };
    config = { globalExtraFolders: ['/a', 3], autoDetectDefaultFolders: false };
    expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: ['/a'], autoDetectDefaultFolders: false });
    config = { globalExtraFolders: 'x', autoDetectDefaultFolders: 'x' };
    expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: [], autoDetectDefaultFolders: true });
    config = undefined;
    expect(readSkillFolderConfig(configFile)).toEqual({ globalExtraFolders: [], autoDetectDefaultFolders: true });
});
