/**
 * ProjectActivityFeed — reports whether a project has chats running or
 * queued, so its sidebar row can say "Running" like the Claude app. Reads the
 * group's chat feed counts (one row per page), which stay live through the
 * owning server's process and queue events. Renders nothing.
 */

import { useEffect } from 'react';
import { useRepoGroupChatFeed } from '../../repos/useRepoGroupChatFeed';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import type { ShellProject } from './projectsModel';

export function ProjectActivityFeed({ project, onChange }: { project: ShellProject; onChange: (selectionId: string, running: boolean) => void }) {
    const feed = useRepoGroupChatFeed({
        groupId: project.workspaceId,
        serverKey: parseRemoteCloneKey(project.selectionId)?.serverId ?? 'local',
        baseUrl: project.baseUrl,
        ownerAvailable: !project.offline,
        enabled: project.kind === 'group' && !project.offline,
        pageSize: 1,
    });
    const counts = feed.model?.counts;
    const running = !!counts && counts.running + counts.queued > 0;
    useEffect(() => { onChange(project.selectionId, running); }, [project.selectionId, running, onChange]);
    useEffect(() => () => onChange(project.selectionId, false), [project.selectionId, onChange]);
    return null;
}
