/**
 * WorkingChangesSummary — the "N files" hint beside "Uncommitted changes" in
 * the commit switcher. It reads the working tree only once the switcher opens.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CommitHashPicker } from '../../../../src/server/spa/client/react/features/git/commits/CommitHashPicker';
import {
    WorkingChangesSummary, countWorkingChangeFiles, formatWorkingChangesSummary,
} from '../../../../src/server/spa/client/react/features/git/working-tree/WorkingChangesSummary';

const h = vi.hoisted(() => ({
    getWorkingTreeChanges: vi.fn(),
    clientFor: vi.fn(),
}));
vi.mock('../../../../src/server/spa/client/react/repos/cloneRouting', () => ({
    useCocClient: (id?: string) => { h.clientFor(id); return { git: { getWorkingTreeChanges: h.getWorkingTreeChanges } }; },
}));

const change = (filePath: string, stage: 'staged' | 'unstaged' | 'untracked') =>
    ({ filePath, stage, status: stage === 'untracked' ? '?' : 'M', additions: 1, deletions: 0 });

beforeEach(() => {
    h.getWorkingTreeChanges.mockReset();
    h.clientFor.mockReset();
});

describe('countWorkingChangeFiles', () => {
    it('counts a file staged and unstaged once', () => {
        expect(countWorkingChangeFiles({ changes: [change('a.ts', 'staged'), change('a.ts', 'unstaged'), change('b.ts', 'unstaged')] as never })).toBe(2);
    });
    it('uses the server untracked total when the list is capped', () => {
        expect(countWorkingChangeFiles({ changes: [change('a.ts', 'unstaged'), change('n1', 'untracked')] as never, untrackedTotal: 500 })).toBe(501);
    });
    it('is zero for a clean tree', () => {
        expect(countWorkingChangeFiles({ changes: [] })).toBe(0);
    });
});

describe('formatWorkingChangesSummary', () => {
    it('pluralizes and names a clean tree', () => {
        expect(formatWorkingChangesSummary(0)).toBe('No changes');
        expect(formatWorkingChangesSummary(1)).toBe('1 file');
        expect(formatWorkingChangesSummary(3)).toBe('3 files');
    });
});

describe('WorkingChangesSummary in the commit switcher', () => {
    function renderPicker() {
        render(<CommitHashPicker currentViewId="branch-range" picker={{
            commits: [], onSelect: vi.fn(),
            views: [{ id: 'working-changes', label: 'Uncommitted changes', onSelect: vi.fn(),
                detail: <WorkingChangesSummary workspaceId="ws-1" /> }],
        }} />);
    }

    it('reads the working tree only when opened and shows the file count', async () => {
        h.getWorkingTreeChanges.mockResolvedValue({ changes: [change('a.ts', 'staged'), change('b.ts', 'untracked')], repoState: {} });
        renderPicker();
        expect(h.getWorkingTreeChanges).not.toHaveBeenCalled();
        await act(async () => { fireEvent.click(screen.getByTestId('commit-hash-picker-trigger')); });
        expect(h.getWorkingTreeChanges).toHaveBeenCalledWith('ws-1');
        expect(h.clientFor).toHaveBeenCalledWith('ws-1');
        const row = screen.getByTestId('commit-hash-picker-view-working-changes');
        expect((await screen.findByTestId('working-changes-summary')).textContent).toBe('2 files');
        expect(row.textContent).toContain('Uncommitted changes2 files');
        expect(row.getAttribute('title')).toBe('Uncommitted changes');
    });

    it('shows no hint when the read fails', async () => {
        h.getWorkingTreeChanges.mockRejectedValue(new Error('boom'));
        renderPicker();
        await act(async () => { fireEvent.click(screen.getByTestId('commit-hash-picker-trigger')); });
        expect(screen.queryByTestId('working-changes-summary')).toBeNull();
        expect(screen.getByTestId('commit-hash-picker-view-working-changes').textContent).toBe('Uncommitted changes');
    });
});
