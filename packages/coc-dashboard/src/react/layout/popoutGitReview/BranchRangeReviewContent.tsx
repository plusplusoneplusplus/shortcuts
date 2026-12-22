/** Loads the range through its owner and reuses the inline focused review surface. */

import { useEffect, useState } from 'react';
import { Spinner } from '../../ui';
import { getGitReviewClient } from '../../features/git/diff/diffSource';
import { BranchRangeOverview } from '../../features/git/branches/BranchRangeOverview';
import type { BranchRangeInfo } from '../../features/git/branches/BranchChanges';
import type { FileChange } from '../../features/git/diff/FileTree';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/coc-shared/coc';
import { gitService } from '../../features/git/gitService';
import { compareBaseOf } from '../../features/git/gitModels';
import { branchRangeCacheEntry } from '../../features/git/repoGitTab/gitDataCacheEntries';
import { tr } from '../../../i18n';

export interface BranchRangeReviewContentProps {
    workspaceId: string;
    baseMode?: GitRangeBaseMode;
    attachmentDestinationId?: string;
}

export function BranchRangeReviewContent({ workspaceId, baseMode = 'default-branch', attachmentDestinationId }: BranchRangeReviewContentProps) {
    const [range, setRange] = useState<BranchRangeInfo | null>(null);
    const [files, setFiles] = useState<FileChange[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        setRange(null);
        setFiles([]);

        Promise.resolve().then(() => {
            const client = getGitReviewClient(workspaceId, attachmentDestinationId === workspaceId ? null : attachmentDestinationId);
            return gitService(client).compare({ repoId: workspaceId, base: compareBaseOf(baseMode) });
        })
            .then(r => {
                if (cancelled) return;
                const entry = branchRangeCacheEntry(r);
                if (entry.data) setRange(entry.data);
                setFiles(entry.files.map(file => ({ ...file, additions: file.additions ?? 0, deletions: file.deletions ?? 0 })));
            })
            .catch((err: Error) => { if (!cancelled) setError(err.message); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [workspaceId, baseMode, attachmentDestinationId]);

    if (loading) {
        return (
            <div className="flex items-center justify-center flex-1 gap-2 text-xs text-[#848484]">
                <Spinner size="sm" />{' '}{tr('layout.loadingBranchRange')}
            </div>
        );
    }

    if (error || !range) {
        return (
            <div className="flex items-center justify-center flex-1 text-xs text-[#d32f2f] dark:text-[#f48771]">
                {error || tr('layout.noBranchRangeDataAvailable')}
            </div>
        );
    }

    return (
        <BranchRangeOverview workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId}
            range={range} files={files} isPopOut baseMode={baseMode} />
    );
}
