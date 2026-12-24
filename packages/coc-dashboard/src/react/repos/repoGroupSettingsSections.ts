/**
 * The settings sections a repo group exposes, and how to narrow an arbitrary one down to them.
 *
 * A group is a virtual workspace with no git checkout, so it gets the Agent settings that live on the workspace
 * record / its `preferences.json` plus its own member list — but none of the sections that need a writable repo
 * (Info, Plans Folder, Notes, Instructions, Memory).
 *
 * Kept apart from `RepoGroupSettingsTab` so the section model stays testable without the settings pane and its
 * panels.
 */
import type { SettingsNavGroup } from '../features/repo-settings/SettingsShell';
import type { SettingsSection } from '../types/dashboard';
import { tr } from '../../i18n';

export const REPO_GROUP_SETTINGS_NAV: SettingsNavGroup[] = [
    {
        id: 'group',
        label: tr('repos.project'),
        items: [
            {
                id: 'members',
                label: tr('repos.memberRepos'),
                title: tr('repos.memberRepos'),
                description: tr('repos.descriptionsTellTheModelWhatEach'),
            },
        ],
    },
    {
        id: 'agent',
        label: tr('repos.agent'),
        items: [
            { id: 'mcp',       label: tr('repos.mcpServers'),  title: tr('repos.mcpServers'),  description: tr('repos.enableOrDisableModelContextProtocol') },
            { id: 'skills',    label: tr('repos.agentSkills'), title: tr('repos.agentSkills'), description: tr('repos.skillsAvailableToChatsInThis') },
            { id: 'llm-tools', label: tr('repos.llmTools'),    title: tr('repos.llmTools'),    description: tr('repos.toggleIndividualToolsAvailableToThe') },
        ],
    },
];

const GROUP_SETTINGS_SECTIONS = new Set<string>(
    REPO_GROUP_SETTINGS_NAV.flatMap(group => group.items.map(item => item.id)),
);

/** Landing section when the hash names no section, or one a group does not have. */
export const REPO_GROUP_DEFAULT_SECTION: SettingsSection = 'members';

/** Narrow an arbitrary settings section to one a group actually renders. */
export function resolveRepoGroupSection(section: string | undefined | null): SettingsSection {
    return section && GROUP_SETTINGS_SECTIONS.has(section)
        ? (section as SettingsSection)
        : REPO_GROUP_DEFAULT_SECTION;
}
