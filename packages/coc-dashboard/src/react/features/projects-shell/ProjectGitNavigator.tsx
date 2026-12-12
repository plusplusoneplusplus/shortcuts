/**
 * ProjectGitNavigator — the Git list for the Projects look's right panel.
 *
 * The panel's Git tab is an empty host: a Git list (commits, branch changes)
 * portals its detail into it. The classic views keep that list in their left
 * rail; the Projects look has no rail, so the panel shows the list as a column
 * beside the Git tab instead (`UnifiedRightPanel` `gitNavigator`).
 */

import { RepoGitTab } from '../git/RepoGitTab';
import { RepoGroupGitTab } from '../../repos/RepoGroupGitTab';
import type { RepoGroupMember } from '../../repos/repoGroupService';
import { useSplitGitPanel } from '../repo-detail/unified-right-panel/useSplitGitPanel';
import type { ShellProject } from './projectsModel';

export interface ProjectGitNavigatorProps {
    project: ShellProject;
    /** The group's members; `null` while loading (groups only). */
    members: readonly RepoGroupMember[] | null;
    /** The chat the panel is showing. */
    chatId: string | null;
    /** Remote clone key the panel routes through, or null on this server. */
    routingRef: string | null;
}

export function ProjectGitNavigator({ project, members, chatId, routingRef }: ProjectGitNavigatorProps) {
    if (project.kind === 'group') {
        return (
            <RepoGroupGitTab
                key={project.selectionId}
                workspaceId={project.workspaceId}
                selectionId={project.selectionId}
                members={members ?? undefined}
                layout="split-workspace"
                detailActive
                rightPanel={{ chatId, ownerRoutingRef: routingRef }}
                active
                baseUrl={project.baseUrl}
            />
        );
    }
    return <RepoGitNavigator project={project} routingRef={routingRef} />;
}

function RepoGitNavigator({ project, routingRef }: { project: ShellProject; routingRef: string | null }) {
    const split = useSplitGitPanel({ scopeWorkspaceId: project.workspaceId, ownerRoutingRef: routingRef, enabled: true });
    return (
        <RepoGitTab
            key={project.selectionId}
            sourceSelectionId={project.selectionId}
            workspaceId={project.workspaceId}
            layout="split-workspace"
            detailContainer={split.detailContainer}
            detailActive
            onViewChange={split.onViewChange}
            detailOpen={split.detailOpen}
            restoreView={split.restoreView}
            viewScopeKey={split.viewScopeKey}
            reloadRequest={split.reloadRequest}
            onDetailDirtyChange={split.onDetailDirtyChange}
            onDetailRegisterSave={split.onDetailRegisterSave}
            active
        />
    );
}
