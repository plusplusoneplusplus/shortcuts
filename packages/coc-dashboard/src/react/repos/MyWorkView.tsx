/**
 * MyWorkView — landing page for the "My Work" virtual workspace.
 *
 * In the remote-first desktop shell the header (identity + sub-tabs + Sync/Generate actions) lives in the global
 * TopBar (`VirtualWorkspaceShellHeader`); in the classic shell and on mobile it renders here as
 * `VirtualWorkspaceInlineHeader` so tab switching and the actions stay reachable.
 */

import { NotesView } from '../features/notes/NotesView';
import { RepoChatTab } from '../features/chat/RepoChatTab';
import { NotesGitTab } from '../features/notes/NotesGitTab';
import { RepoSettingsTab } from '../features/repo-settings/RepoSettingsTab';
import { MyWorkTodayTab } from '../features/my-work/MyWorkTodayTab';
import { useBreakpoint } from '../hooks/ui/useBreakpoint';
import { useApp } from '../contexts/AppContext';
import type { RepoData } from './repoGrouping';
import { VirtualWorkspaceInlineHeader } from '../features/remote-shell/VirtualWorkspaceInlineHeader';
import { VirtualWorkspaceMobileTabBar } from '../features/remote-shell/VirtualWorkspaceMobileTabBar';
import type { VirtualWorkspaceHeaderConfig } from '../features/remote-shell/virtualWorkspaceHeader';
import { MY_WORK_WORKSPACE_ID } from './virtualWorkspaceIds';
import { tr } from '../../i18n';

export { MY_WORK_WORKSPACE_ID };

const MY_WORK_TABS: VirtualWorkspaceHeaderConfig['tabs'] = [
    { key: 'today', label: tr('repos.today'), shortcut: 'Alt+T' },
    { key: 'notes', label: tr('repos.notes'), shortcut: 'Alt+N' },
    { key: 'activity', label: tr('repos.activity'), shortcut: 'Alt+A' },
    { key: 'git', label: tr('repos.git2'), shortcut: 'Alt+G' },
    { key: 'settings', label: tr('common.settings'), shortcut: 'Alt+C' },
];

/** Header identity + tabs + actions for the My Work virtual workspace, shared by
 *  the TopBar (`VirtualWorkspaceShellHeader`) and in-body (`VirtualWorkspaceInlineHeader`)
 *  header variants. */
export const MY_WORK_HEADER_CONFIG: VirtualWorkspaceHeaderConfig = {
    workspaceId: MY_WORK_WORKSPACE_ID,
    icon: '📋',
    label: tr('repos.myWork'),
    testIdPrefix: 'my-work',
    tabs: MY_WORK_TABS,
    defaultTab: 'today',
    actions: [],
};

const VIRTUAL_REPO: RepoData = {
    workspace: { id: MY_WORK_WORKSPACE_ID, rootPath: '', color: undefined, description: undefined, remoteUrl: undefined },
};

export function MyWorkView() {
    const { state } = useApp();
    const { breakpoint } = useBreakpoint();
    const isMobile = breakpoint === 'mobile';
    // In the remote-first desktop shell the header lives in the global TopBar
    // (`VirtualWorkspaceShellHeader`); render the in-body header everywhere else.
    const headerInTopBar = !isMobile;

    // Mirrors useVirtualWorkspaceHeader so the highlighted header tab and the content pane always agree.
    const activeTab = MY_WORK_TABS.some(t => t.key === state.activeRepoSubTab)
        ? state.activeRepoSubTab
        : 'today';

    return (
        <div className="flex flex-col h-full" data-testid="my-work-view">
            {isMobile
                ? <VirtualWorkspaceMobileTabBar config={MY_WORK_HEADER_CONFIG} />
                : !headerInTopBar && <VirtualWorkspaceInlineHeader config={MY_WORK_HEADER_CONFIG} />}

            {/* Tab content */}
            <div className="flex-1 min-h-0 overflow-hidden">
                <div style={{ display: activeTab === 'today' ? undefined : 'none' }} className="h-full min-w-0 overflow-hidden">
                    <MyWorkTodayTab workspaceId={MY_WORK_WORKSPACE_ID} active={activeTab === 'today'} />
                </div>
                <div style={{ display: activeTab === 'activity' ? undefined : 'none' }} className="h-full min-w-0 overflow-hidden">
                    <RepoChatTab workspaceId={MY_WORK_WORKSPACE_ID} />
                </div>
                <div style={{ display: activeTab === 'notes' ? undefined : 'none' }} className="h-full min-w-0 overflow-hidden">
                    <NotesView
                        workspaceId={MY_WORK_WORKSPACE_ID}
                        initialNotePath={state.selectedNotePath}
                        defaultScope="per-note"
                        active={activeTab === 'notes'}
                        dockStatusFooter
                    />
                </div>
                <div style={{ display: activeTab === 'git' ? undefined : 'none' }} className="h-full min-w-0 overflow-hidden">
                    <NotesGitTab workspaceId={MY_WORK_WORKSPACE_ID} dockStatusFooter />
                </div>
                {activeTab === 'settings' && <RepoSettingsTab workspaceId={MY_WORK_WORKSPACE_ID} repo={VIRTUAL_REPO} dockStatusFooter />}
            </div>
        </div>
    );
}
