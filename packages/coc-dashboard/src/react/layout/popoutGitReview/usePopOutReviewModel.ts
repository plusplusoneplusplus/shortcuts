/**
 * Shared review model for the pop-out git review flows.
 *
 * Owns the interaction state every review type needs — selected file, hunk target, and the last-selected-file sync —
 * so commit, PR, and branch-range pop-outs cannot drift from each other.
 *
 * `progress` is optional: a review type that has not opted into review progress simply gets the inert behavior (no
 * visited marking).
 */

import { useCallback, useEffect, useState } from 'react';
import { useReviewFileNavigation } from '../../features/git/diff/useReviewFileNavigation';
import type { FileChange } from '../../features/git/diff/FileTree';
import type { UsePrReviewProgressReturn } from '../../features/git/diff/usePrReviewProgress';
import { tr } from '../../../i18n';

export type PopOutHunkTarget = 'first' | 'last' | undefined;

export interface UsePopOutReviewModelOptions {
    /** Files currently listed in the rail, in display order. */
    files: FileChange[];
    progress?: UsePrReviewProgressReturn;
    diffIdentity?: string;
}

export interface PopOutReviewModel {
    selectedFilePath: string | null;
    setDisplayedPaths: (paths: string[]) => void;
    handleToggleReviewed: (path: string) => void;
    hunkTarget: PopOutHunkTarget;
    handleFileSelect: (filePath: string) => void;
    handleNavigateToFile: (filePath: string, target: 'first' | 'last') => void;
    handleBack: () => void;
}

export function usePopOutReviewModel({
    files,
    progress,
    diffIdentity = '',
}: UsePopOutReviewModelOptions): PopOutReviewModel {
    const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
    const [hunkTarget, setHunkTarget] = useState<PopOutHunkTarget>(undefined);
    const [displayedPaths, setDisplayedPaths] = useState<string[] | null>(null);

    const markVisited = useCallback((filePath: string) => {
        progress?.markVisited(filePath);
    }, [progress]);

    const handleFileSelect = useCallback((filePath: string) => {
        setHunkTarget(undefined);
        setSelectedFilePath(prev => {
            const next = prev === filePath ? null : filePath;
            if (next) markVisited(next);
            return next;
        });
    }, [markVisited]);

    const handleNavigateToFile = useCallback((filePath: string, target: 'first' | 'last') => {
        setSelectedFilePath(filePath);
        setHunkTarget(target);
        markVisited(filePath);
    }, [markVisited]);

    const handleBack = useCallback(() => {
        setSelectedFilePath(null);
        setHunkTarget(undefined);
    }, []);

    // Sync the current selection into the progress snapshot so reloads remember
    // which file the reviewer was on (session-local for commits, persisted for PRs).
    const setLastSelectedFile = progress?.setLastSelectedFile;
    useEffect(() => {
        setLastSelectedFile?.(selectedFilePath);
    }, [selectedFilePath, setLastSelectedFile]);

    const handleToggleReviewed = useReviewFileNavigation({
        identity: diffIdentity, selectedPath: selectedFilePath,
        paths: displayedPaths ?? files.map(file => file.path),
        reviewedFiles: progress?.state.reviewedFiles ?? new Set<string>(),
        toggleReviewed: path => progress?.toggleReviewed(path), navigate: handleNavigateToFile,
    });

    return {
        setDisplayedPaths, handleToggleReviewed,
        selectedFilePath,
        hunkTarget,
        handleFileSelect,
        handleNavigateToFile,
        handleBack,
    };
}

export interface PopOutDiffPanelProps {
    onNavigateToFile: (filePath: string, target: 'first' | 'last') => void;
    initialHunkTarget: PopOutHunkTarget;
    onBack: () => void;
    backLabel: string;
    isReviewed?: boolean;
    onToggleReviewed?: () => void;
}

/**
 * FileDiffPanel props every pop-out review type shares, so reviewed toggles
 * stay identical across commit, PR, and branch-range.
 */
export function popOutDiffPanelProps(
    model: PopOutReviewModel,
    filePath: string,
    options: { progress?: UsePrReviewProgressReturn } = {},
): PopOutDiffPanelProps {
    const { progress } = options;
    return {
        onNavigateToFile: model.handleNavigateToFile,
        initialHunkTarget: model.hunkTarget,
        onBack: model.handleBack,
        backLabel: tr('layout.allFiles'),
        isReviewed: progress ? progress.isReviewed(filePath) : undefined,
        onToggleReviewed: progress ? () => model.handleToggleReviewed(filePath) : undefined,
    };
}
