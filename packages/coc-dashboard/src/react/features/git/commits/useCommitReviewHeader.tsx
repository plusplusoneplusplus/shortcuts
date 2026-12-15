import { useEffect, useId, useState } from 'react';
import { copyToClipboard } from '../../../utils/format';
import type { GitReviewHeader, GitReviewToolbarAction } from '../diff/GitReviewToolbar';
import { CommitInfoHeader, CommitInfoSummary } from './CommitInfoHeader';
import type { GitCommitItem } from './commitListTypes';
import type { CommitPickerOptions } from './CommitHashPicker';

/**
 * Commit identity and below-toolbar details shared by
 * the inline and pop-out commit reviews. Disclosure and copy feedback reset
 * whenever `resetKey` (owner + workspace + commit) changes.
 */
export function useCommitReviewHeader({ commit, fileCount, actions, resetKey, commitPicker }: {
    commit?: GitCommitItem | null;
    /** Turns the toolbar short hash into a commit switcher. */
    commitPicker?: CommitPickerOptions;
    fileCount: number;
    actions: GitReviewToolbarAction[];
    resetKey: string;
}): GitReviewHeader {
    const [collapsed, setCollapsed] = useState(true);
    const [copied, setCopied] = useState(false);
    const headerId = useId();
    useEffect(() => { setCollapsed(true); setCopied(false); }, [resetKey]);
    useEffect(() => {
        if (!copied) return;
        const timer = setTimeout(() => setCopied(false), 2000);
        return () => clearTimeout(timer);
    }, [copied]);
    const info = commit ? {
        commit, headerCollapsed: collapsed, headerId, hashCopied: copied,
        onToggle: () => setCollapsed(value => !value),
        onCopy: () => { void copyToClipboard(commit.hash).then(() => setCopied(true)); },
    } : null;
    return {
        identity: info && <CommitInfoSummary {...info} picker={commitPicker} />,
        actions,
        below: <>
            {info && <CommitInfoHeader {...info} fileCount={fileCount} />}
        </>,
    };
}
