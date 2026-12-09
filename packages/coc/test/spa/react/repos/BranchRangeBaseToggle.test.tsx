/**
 * Tests for the branch-range base selector ("vs main" | "unpushed").
 *
 * Covers the per-workspace persistence in useBranchRangeBaseMode and the
 * RepoGitTab wiring that refetches with the selected base.
 */

// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { readRepoGitTabSource } from '../../helpers/repo-git-tab-source';

import {
    loadBranchRangeBaseMode,
    saveBranchRangeBaseMode,
    useBranchRangeBaseMode,
} from '../../../../src/server/spa/client/react/features/git/hooks/useBranchRangeBaseMode';

describe('useBranchRangeBaseMode', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    function Probe({ workspaceId }: { workspaceId: string }) {
        const [mode, setMode] = useBranchRangeBaseMode(workspaceId);
        return (
            <button data-testid="probe" onClick={() => setMode(mode === 'upstream' ? 'default-branch' : 'upstream')}>
                {mode}
            </button>
        );
    }

    it('defaults to default-branch', () => {
        expect(loadBranchRangeBaseMode('ws1')).toBe('default-branch');
    });

    it('round-trips through localStorage', () => {
        saveBranchRangeBaseMode('ws1', 'upstream');
        expect(loadBranchRangeBaseMode('ws1')).toBe('upstream');
        expect(loadBranchRangeBaseMode('ws2')).toBe('default-branch');
    });

    it('ignores an unrecognised stored value', () => {
        localStorage.setItem('coc.branchRange.baseMode.ws1', 'sideways');
        expect(loadBranchRangeBaseMode('ws1')).toBe('default-branch');
    });

    it('persists the choice per workspace and restores it on switch back', () => {
        const { rerender } = render(<Probe workspaceId="ws1" />);
        act(() => { fireEvent.click(screen.getByTestId('probe')); });
        expect(screen.getByTestId('probe').textContent).toBe('upstream');

        rerender(<Probe workspaceId="ws2" />);
        expect(screen.getByTestId('probe').textContent).toBe('default-branch');

        rerender(<Probe workspaceId="ws1" />);
        expect(screen.getByTestId('probe').textContent).toBe('upstream');
    });
});

describe('RepoGitTab wiring', () => {
    const source = readRepoGitTabSource();

    it('sends the selected base with the branch-range request', () => {
        expect(source).toContain('getBranchRange(workspaceId, { refresh, base: mode })');
    });

    it('refetches when the toggle changes the mode', () => {
        const start = source.indexOf('const setBaseModeAndRefetch = useCallback');
        const block = source.slice(start, start + 400);
        expect(block).toContain('setBaseMode(mode)');
        expect(block).toContain('fetchBranchRange(false, mode)');
    });

    it('passes the mode into the overview and the file diff source', () => {
        expect(source).toContain('onBaseModeChange={data.setBaseModeAndRefetch}');
        expect(source).toContain('baseMode,');
    });
});
