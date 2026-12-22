/**
 * repoSubTabs — pure definitions and visibility logic for the repo sub-tab strip.
 *
 * Keeping it pure also makes it unit-testable.
 */

import type { RepoSubTab } from '../../types/dashboard';
import { tr } from '../../../i18n';

export interface SubTabDef {
    key: RepoSubTab;
    label: string;
    shortcut?: string;
}

export const SUB_TABS: SubTabDef[] = [
    { key: 'chats', label: tr('repoDetail.chats'), shortcut: 'Alt+A' },
    { key: 'git', label: tr('repoDetail.git'), shortcut: 'Alt+G' },
    { key: 'terminal', label: tr('repoDetail.terminal') },
    { key: 'dreams', label: 'Dreams', shortcut: 'Alt+D' },
    { key: 'explorer', label: tr('repoDetail.explorer'), shortcut: 'Alt+E' },
];

/** Tabs offered in the UI before per-repo gating. */
export const VISIBLE_SUB_TABS: SubTabDef[] = SUB_TABS;

/**
 * Logical group buckets for the desktop tab strip — used to render thin vertical dividers between adjacent tabs that
 * belong to different groups. Group identity is purely visual and does not affect functionality.
 */
export const TAB_GROUP_INDEX: Record<string, number> = {
    'chats': 1, 'activity': 1, 'git': 1, 'terminal': 1,
    'dreams': 2,
    'explorer': 3,
};

export interface VisibleSubTabOptions {
    isGitRepo: boolean;
    terminalEnabled: boolean;
    dreamsEnabled: boolean;
}

/** Compute the visible sub-tabs for a repo, applying feature-flag gating, git-repo gating, and classic tab labels. */
export function computeVisibleSubTabs(opts: VisibleSubTabOptions): SubTabDef[] {
    const {
        isGitRepo, terminalEnabled,
        dreamsEnabled,
    } = opts;

    let tabs: SubTabDef[] = VISIBLE_SUB_TABS;
    if (!isGitRepo) tabs = tabs.filter(t => t.key !== 'git');
    if (!terminalEnabled) tabs = tabs.filter(t => t.key !== 'terminal');
    if (!dreamsEnabled) tabs = tabs.filter(t => t.key !== 'dreams');

    tabs = tabs.map(t => t.key === 'chats' ? { ...t, key: 'activity' as RepoSubTab } : t);

    // Workspace owns Git; the desktop right panel owns Terminal and Explorer.
    // Preserve the chat aliases while giving the shared surface one label.
    tabs = tabs
        .filter(t => t.key !== 'git' && t.key !== 'terminal' && t.key !== 'explorer')
        .map(t => (t.key === 'activity' || t.key === 'chats') ? { ...t, label: tr('repoDetail.workspace') } : t);

    return tabs;
}

/** The workspace surface (chat + Git split): the repo's main view, aliased `chats`/`activity`. */
export function isWorkspaceSubTab(tab: RepoSubTab | null | undefined): boolean {
    return tab === 'chats' || tab === 'activity';
}

/** Where a header sub-tab click goes. */
export function subTabClickTarget(activeTab: RepoSubTab | null | undefined, tab: RepoSubTab): RepoSubTab {
    return activeTab === tab ? 'activity' : tab;
}
