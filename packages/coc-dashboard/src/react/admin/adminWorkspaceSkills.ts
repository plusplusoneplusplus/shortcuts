import type { CocClient } from '../api/coc-client';
import type { SkillInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { isRepoGroupWorkspaceId } from '../repos/virtualWorkspaceIds';
import { getGlobalSkillSettings, getSkillSettings, listSkills } from '../features/skills/skillExtensions';
import { repoClient } from '../repos/projectRepos';

export async function loadEnabledAdminWorkspaceSkills(client: CocClient, workspaceId: string): Promise<SkillInfo[]> {
    const { repos: workspaces } = await repoClient(client).listRepos({ all: true });
    if (!workspaces.some(workspace => workspace.id === workspaceId
        && (!workspace.virtual || isRepoGroupWorkspaceId(workspace.id)) && workspace.rootPath?.trim())) {
        throw new Error('Select a registered local execution workspace or project on the configured machine.');
    }
    const [skills, workspaceConfig, globalConfig] = await Promise.all([
        listSkills(client, workspaceId),
        getSkillSettings(client, workspaceId),
        getGlobalSkillSettings(client),
    ]);
    const disabled = new Set([...workspaceConfig.disabledSkills, ...globalConfig.globalDisabledSkills]);
    return skills.filter(skill => !disabled.has(skill.name)).sort((a, b) => a.name.localeCompare(b.name));
}
