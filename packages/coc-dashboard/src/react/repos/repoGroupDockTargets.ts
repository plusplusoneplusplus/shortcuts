/**
 * Dock target options for a repo group (the group root, then its members).
 * Its own module so light hosts (the Projects view) need not load RepoGroupView.
 */
import type { DockTarget } from '../features/repo-detail/WorkspaceDockToggle';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import { tr } from '../../i18n';

/** Label suffix explaining why a member cannot be targeted; mirrors RepoGroupDialog. */
function staleSuffix(reason: Repo['missingReason']): string {
    return reason === 'workspace-removed' ? ` ${tr('repos.removed')}` : ` ${tr('repos.pathMissing2')}`;
}

/** Picker label for the group's own root — the chat's cwd, terminal-only. */
export const REPO_GROUP_ROOT_TARGET_LABEL = tr('repos.projectRoot');

/**
 * Turn a group's resolved membership into dock target options: the group's own root first (so a terminal can match
 * the chat's cwd), then every member repo. A stale member stays listed — with the reason in its label — but disabled,
 * so the dock never points a terminal at a root that is not there.
 */
export function repoGroupDockTargets(workspaceId: string, members: readonly Repo[]): DockTarget[] {
    return [
        // Listed first so it is easy to reach, but never the automatic default —
        // the group root holds only `group.json` (D-07).
        { workspaceId, label: REPO_GROUP_ROOT_TARGET_LABEL, deprioritized: true },
        ...members.map(member => ({
            workspaceId: member.id,
            label: (member.name || member.id) + (member.missing ? staleSuffix(member.missingReason) : ''),
            ...(member.rootPath ? { rootPath: member.rootPath } : {}),
            disabled: member.missing || undefined,
        })),
    ];
}

