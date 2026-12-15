/**
 * ProjectActivityFeed — reports a project's status from its chat feed: chats
 * running, queued or waiting on the user, latest activity and member repos.
 * The sidebar row says "Running" from it and the Projects page card shows it.
 * Reads the group's chat feed (one history row per page), which stays live
 * through the owning server's process and queue events. While the server is
 * offline the feed is off and the last report stands. Renders nothing.
 */

import { useEffect, useMemo } from 'react';
import { useRepoGroupChatFeed } from '../../repos/useRepoGroupChatFeed';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import type { ShellProject } from './projectsModel';
import { feedProjectStatus, type ProjectStatus } from './projectStatus';

export function ProjectActivityFeed({ project, onChange }: { project: ShellProject; onChange: (selectionId: string, status: ProjectStatus | undefined) => void }) {
    const feed = useRepoGroupChatFeed({
        groupId: project.workspaceId,
        serverKey: parseRemoteCloneKey(project.selectionId)?.serverId ?? 'local',
        baseUrl: project.baseUrl,
        ownerAvailable: !project.offline,
        enabled: project.kind === 'group' && !project.offline,
        pageSize: 1,
    });
    const status = useMemo(() => feed.model ? feedProjectStatus(feed.model) : null, [feed.model]);
    const key = status ? JSON.stringify(status) : null;
    // Only a read updates the report (keyed by content, so an unchanged refresh is a no-op): an offline project keeps its last one.
    useEffect(() => { if (status) {onChange(project.selectionId, status);} }, [project.selectionId, key, onChange]);
    useEffect(() => () => onChange(project.selectionId, undefined), [project.selectionId, onChange]);
    return null;
}
