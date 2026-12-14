/**
 * Tests for the shared pop-out review model — the kernel that keeps commit, PR,
 * and branch-range file selection, hunk targeting, and last-selected-file
 * persistence identical.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
    popOutDiffPanelProps,
    usePopOutReviewModel,
} from '../../../../src/react/layout/popoutGitReview/usePopOutReviewModel';
import type { FileChange } from '../../../../src/react/features/git/diff/FileTree';
import type { UsePrReviewProgressReturn } from '../../../../src/react/features/git/diff/usePrReviewProgress';

const FILES: FileChange[] = [
    { path: 'src/mechanical.ts', status: 'modified', additions: 1, deletions: 1 },
    { path: 'src/logic.ts', status: 'modified', additions: 2, deletions: 0 },
];

function makeProgress(overrides: Partial<UsePrReviewProgressReturn> = {}): UsePrReviewProgressReturn {
    return {
        state: {
            reviewedFiles: new Set<string>(),
            visitedFiles: new Set<string>(),
            lastSelectedFile: null,
            hydrated: true,
        },
        isReviewed: vi.fn().mockReturnValue(false),
        isVisited: vi.fn().mockReturnValue(false),
        markVisited: vi.fn(),
        markReviewed: vi.fn(),
        unmarkReviewed: vi.fn(),
        toggleReviewed: vi.fn(),
        setLastSelectedFile: vi.fn(),
        ...overrides,
    } as UsePrReviewProgressReturn;
}

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

describe('usePopOutReviewModel: file selection', () => {
    it('selects a file, marks it visited, and clears any hunk target', () => {
        const progress = makeProgress();
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress }));

        act(() => result.current.handleNavigateToFile('src/logic.ts', 'last'));
        expect(result.current.hunkTarget).toBe('last');

        act(() => result.current.handleFileSelect('src/mechanical.ts'));
        expect(result.current.selectedFilePath).toBe('src/mechanical.ts');
        expect(result.current.hunkTarget).toBeUndefined();
        expect(progress.markVisited).toHaveBeenCalledWith('src/mechanical.ts');
    });

    it('toggles the selection off when the same file is clicked again', () => {
        const progress = makeProgress();
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress }));

        act(() => result.current.handleFileSelect('src/logic.ts'));
        act(() => result.current.handleFileSelect('src/logic.ts'));

        expect(result.current.selectedFilePath).toBeNull();
        // Deselection is not a visit.
        expect(progress.markVisited).toHaveBeenCalledTimes(1);
    });

    it('clears selection and hunk target on back', () => {
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES }));

        act(() => result.current.handleNavigateToFile('src/logic.ts', 'first'));
        act(() => result.current.handleBack());

        expect(result.current.selectedFilePath).toBeNull();
        expect(result.current.hunkTarget).toBeUndefined();
    });

    it('works without review progress (branch-range) instead of crashing', () => {
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES }));

        act(() => result.current.handleFileSelect('src/logic.ts'));
        expect(result.current.selectedFilePath).toBe('src/logic.ts');
    });
});

describe('usePopOutReviewModel: last-selected-file sync', () => {
    it('reports the current selection to the progress hook', () => {
        const progress = makeProgress();
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress }));

        expect(progress.setLastSelectedFile).toHaveBeenCalledWith(null);

        act(() => result.current.handleFileSelect('src/logic.ts'));
        expect(progress.setLastSelectedFile).toHaveBeenLastCalledWith('src/logic.ts');

        act(() => result.current.handleBack());
        expect(progress.setLastSelectedFile).toHaveBeenLastCalledWith(null);
    });
});

describe('popOutDiffPanelProps', () => {
    it('wires reviewed state', () => {
        const progress = makeProgress({ isReviewed: vi.fn().mockReturnValue(true) });
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress }));

        const props = popOutDiffPanelProps(result.current, 'src/logic.ts', { progress });
        expect(props.backLabel).toBe('All files');
        expect(props.isReviewed).toBe(true);

        props.onToggleReviewed?.();
        expect(progress.toggleReviewed).toHaveBeenCalledWith('src/logic.ts');
    });

    it('omits reviewed props for review types without progress', () => {
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES }));

        const props = popOutDiffPanelProps(result.current, 'src/logic.ts');
        expect(props.isReviewed).toBeUndefined();
        expect(props.onToggleReviewed).toBeUndefined();
    });
});

describe('pop-out reviewed navigation', () => {
    it('uses the rail order and the normal navigation path, including progress selection sync', () => {
        const progress = makeProgress();
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress, diffIdentity: 'server/member/pr/head' }));
        act(() => result.current.setDisplayedPaths(['src/logic.ts', 'src/mechanical.ts']));
        act(() => result.current.handleNavigateToFile('src/logic.ts', 'last'));
        act(() => popOutDiffPanelProps(result.current, 'src/logic.ts', { progress }).onToggleReviewed?.());
        expect(progress.toggleReviewed).toHaveBeenLastCalledWith('src/logic.ts');
        expect(result.current.selectedFilePath).toBe('src/mechanical.ts');
        expect(result.current.hunkTarget).toBe('first');
        expect(progress.markVisited).toHaveBeenLastCalledWith('src/mechanical.ts');
        expect(progress.setLastSelectedFile).toHaveBeenLastCalledWith('src/mechanical.ts');
        act(() => popOutDiffPanelProps(result.current, 'src/mechanical.ts', { progress }).onToggleReviewed?.());
        expect(result.current.selectedFilePath).toBe('src/mechanical.ts');
    });
    it('toggles a noncurrent file without selecting it', () => {
        const progress = makeProgress();
        const { result } = renderHook(() => usePopOutReviewModel({ files: FILES, progress }));
        act(() => result.current.handleNavigateToFile('src/mechanical.ts', 'first'));
        act(() => result.current.handleToggleReviewed('src/logic.ts'));
        expect(progress.toggleReviewed).toHaveBeenLastCalledWith('src/logic.ts');
        expect(result.current.selectedFilePath).toBe('src/mechanical.ts');
    });
});
