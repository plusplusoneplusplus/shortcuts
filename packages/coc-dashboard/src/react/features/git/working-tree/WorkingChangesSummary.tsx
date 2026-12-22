/**
 * WorkingChangesSummary — the short "N files" hint next to "Uncommitted changes" in the commit switcher. Reads the
 * working tree when it mounts, so the read only happens while the switcher is open.
 */

import { useEffect, useState } from 'react';
import type { GitWorkingTreeChangesResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { useWorkspaceOwner } from '../../../repos/workspaceOwnerContext';
import { useCocClient } from '../../../repos/cloneRouting';
import { readWorkingTree } from '../gitModels';
import { tr } from '../../../../i18n';

/** Distinct changed paths; a file both staged and unstaged counts once, capped untracked files use the server total. */
export function countWorkingChangeFiles(data: Pick<GitWorkingTreeChangesResponse, 'changes' | 'untrackedTotal'>): number {
    const changes = data.changes ?? [];
    const tracked = new Set(changes.filter(c => c.stage !== 'untracked').map(c => c.filePath)).size;
    const untracked = changes.filter(c => c.stage === 'untracked').length;
    return tracked + Math.max(untracked, data.untrackedTotal ?? 0);
}

export function formatWorkingChangesSummary(count: number): string {
    return count === 0 ? tr('git.noChanges2') : tr('git.countFiles2', { count });
}

export function WorkingChangesSummary({ workspaceId, attachmentDestinationId }: { workspaceId: string; attachmentDestinationId?: string }) {
    const [text, setText] = useState<string | null>(null);
    // Same clone routing as WorkingTree, so a remote clone reads its own server.
    const owner = useWorkspaceOwner(workspaceId);
    const client = useCocClient(owner?.selectionId ?? (attachmentDestinationId === workspaceId ? undefined : attachmentDestinationId ?? workspaceId));

    useEffect(() => {
        let live = true;
        readWorkingTree(client, workspaceId)
            .then(data => { if (live) setText(formatWorkingChangesSummary(countWorkingChangeFiles(data))); })
            .catch(() => { if (live) setText(null); });
        return () => { live = false; };
    }, [workspaceId, client]);

    return text ? <span data-testid="working-changes-summary">{text}</span> : null;
}
