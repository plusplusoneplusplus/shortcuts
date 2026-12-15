/**
 * RepoGroupMemberList — inline per-member description editing (AC-03).
 *
 * Covers the placeholder empty state, saving on Enter and on blur, Escape
 * cancelling, the no-op when the text did not change, and the optimistic
 * update rolling back with an error when the PATCH fails.
 *
 * Also covers the per-member read-only checkbox: ticking and unticking each
 * issue their own PATCH, and a failed PATCH flips the box back and shows the
 * row's error line.
 *
 * @vitest-environment jsdom
 */
import { readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockUpdateRepoGroup = vi.fn();
const mockSharing = vi.hoisted(() => vi.fn());
// Sharing snapshots are written as { enabled, members } and answered as ListRepos does.
vi.mock('../../../src/react/repos/useRepoGroupAccess', async () => {
    const { accessSnapshot } = await import('../../helpers/project-rpc');
    return {
        useRepoGroupAccess: (...args: unknown[]) => {
            const sharing = mockSharing(...args);
            return sharing?.access ? { ...sharing, access: accessSnapshot(sharing.access) } : sharing;
        },
    };
});

vi.mock('../../../src/react/repos/repoGroupService', async (importOriginal) => ({
    ...(await (await import('../../helpers/project-rpc')).repoGroupServiceWith(importOriginal, { update: (...a: unknown[]) => mockUpdateRepoGroup(...a) })),
    REPO_GROUP_DESCRIPTION_MAX_LENGTH: 280,
}));

import { RepoGroupMemberList } from '../../../src/react/repos/RepoGroupMemberList';
import { writerConflictError } from '../../helpers/project-rpc';

const GROUP_ID = 'group-frontend';

const MEMBERS = [
    { workspaceId: 'r1', stale: false, name: 'api', rootPath: '/r/api', readOnly: false },
    { workspaceId: 'r2', stale: false, name: 'web', rootPath: '/r/web', description: 'The dashboard SPA', readOnly: true },
];

function field(memberId: string): HTMLInputElement {
    return screen.getByTestId(`repo-group-member-description-${memberId}`) as HTMLInputElement;
}

function readOnlyToggle(memberId: string): HTMLInputElement {
    return screen.getByTestId(`repo-group-member-read-only-${memberId}`) as HTMLInputElement;
}

function renderList(members: any[] = MEMBERS, baseUrl?: string) {
    return render(<RepoGroupMemberList workspaceId={GROUP_ID} baseUrl={baseUrl} members={members} />);
}

beforeEach(() => {
    cleanup();
    mockUpdateRepoGroup.mockReset().mockResolvedValue({ id: GROUP_ID, name: 'Frontend', members: [] });
    mockSharing.mockReset().mockReturnValue({ access: { enabled: false, members: [] }, refresh: vi.fn() });
});

describe('RepoGroupMemberList', () => {
    it('shows writer/shared text and every saved conflict; rejects a toggle with an owner-qualified link', async () => {
        const writer = { workspaceId: 'r2', writerGroupId: 'group-owner', writerGroupName: 'Owner', reason: 'writer-exists' };
        mockSharing.mockReturnValue({ access: { enabled: true, members: [
            { workspaceId: 'r1', shared: false, unresolved: false, writers: [] },
            { workspaceId: 'r2', shared: true, unresolved: false, writers: [writer] },
        ] }, refresh: vi.fn() });
        mockUpdateRepoGroup.mockRejectedValue(writerConflictError('Another writer', [writer]));
        render(<RepoGroupMemberList workspaceId={GROUP_ID} selectionId={`remote:owner:${GROUP_ID}`} baseUrl="http://remote:3000" members={MEMBERS} />);
        expect(screen.getByTestId('repo-group-member-row-r1').textContent).toContain('Writer');
        expect(screen.getByTestId('repo-group-member-row-r2').textContent).toContain('Shared repository');
        fireEvent.click(readOnlyToggle('r2'));
        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Writer conflict'));
        expect(readOnlyToggle('r2').checked).toBe(true);
        expect(field('r1').value).toBe('');
        const row = screen.getByTestId('repo-group-member-row-r2');
        expect(row.querySelector('a')?.getAttribute('href')).toBe('#repos/remote%3Aowner%3Agroup-owner');
        // The writer group's Settings opens as a tab in that group's own panel.
        fireEvent.click(row.querySelector('a')!);
        expect(readUnifiedPanelState('group-owner').workspaceTabs).toEqual([expect.objectContaining({
            kind: 'browser', browserUrl: 'coc://settings', ownerWorkspaceId: 'group-owner', ownerRoutingRef: 'remote:owner:group-owner',
        })]);
        expect(mockUpdateRepoGroup).toHaveBeenCalledWith(GROUP_ID, { readOnly: { r2: false } }, 'http://remote:3000');
    });

    it('shows a muted placeholder for a member with no description and the saved text otherwise', () => {
        renderList();

        expect(field('r1').value).toBe('');
        expect(field('r1').placeholder).toBe('Add description');
        expect(field('r2').value).toBe('The dashboard SPA');
    });

    it('lists every member with its name, path and stale badge', () => {
        renderList([...MEMBERS, { workspaceId: 'r3', stale: true, staleReason: 'workspace-removed', name: 'gone' }]);

        expect(screen.getByTestId('repo-group-member-row-r1').textContent).toContain('/r/api');
        expect(screen.getByTestId('repo-group-stale-badge').textContent).toBe('removed');
    });

    it('renders an empty-state row for a group with no members', () => {
        renderList([]);

        expect(screen.getByTestId('repo-group-members-empty')).toBeTruthy();
    });

    it('saves on Enter, patching only the edited member', async () => {
        renderList();

        fireEvent.change(field('r1'), { target: { value: 'The REST API' } });
        fireEvent.keyDown(field('r1'), { key: 'Enter' });

        await waitFor(() => expect(mockUpdateRepoGroup).toHaveBeenCalledTimes(1));
        expect(mockUpdateRepoGroup).toHaveBeenCalledWith(GROUP_ID, { descriptions: { r1: 'The REST API' } }, undefined);
        expect(field('r1').value).toBe('The REST API');
        // The programmatic blur that follows Enter must not fire a second PATCH.
        fireEvent.blur(field('r1'));
        expect(mockUpdateRepoGroup).toHaveBeenCalledTimes(1);
    });

    it('saves on blur and routes to the group\'s own server', async () => {
        renderList(MEMBERS, 'http://remote:3000');

        fireEvent.change(field('r2'), { target: { value: 'The web UI' } });
        fireEvent.blur(field('r2'));

        await waitFor(() => expect(mockUpdateRepoGroup).toHaveBeenCalledWith(
            GROUP_ID,
            { descriptions: { r2: 'The web UI' } },
            'http://remote:3000'
        ));
        expect(field('r2').value).toBe('The web UI');
    });

    it('clears a description by saving an empty string', async () => {
        renderList();

        fireEvent.change(field('r2'), { target: { value: '' } });
        fireEvent.blur(field('r2'));

        await waitFor(() => expect(mockUpdateRepoGroup).toHaveBeenCalledWith(GROUP_ID, { descriptions: { r2: '' } }, undefined));
        expect(field('r2').placeholder).toBe('Add description');
    });

    it('cancels on Escape, restoring the saved text without a request', () => {
        renderList();

        fireEvent.change(field('r2'), { target: { value: 'scratch text' } });
        fireEvent.keyDown(field('r2'), { key: 'Escape' });
        fireEvent.blur(field('r2'));

        expect(field('r2').value).toBe('The dashboard SPA');
        expect(mockUpdateRepoGroup).not.toHaveBeenCalled();
    });

    it('does not patch when the text is unchanged', () => {
        renderList();

        fireEvent.change(field('r2'), { target: { value: 'The dashboard SPA' } });
        fireEvent.blur(field('r2'));

        expect(mockUpdateRepoGroup).not.toHaveBeenCalled();
    });

    it('rolls back the optimistic text and surfaces the error when the save fails', async () => {
        mockUpdateRepoGroup.mockRejectedValue(new Error('description is too long'));
        renderList();

        fireEvent.change(field('r2'), { target: { value: 'nope' } });
        fireEvent.keyDown(field('r2'), { key: 'Enter' });

        await waitFor(() => expect(screen.getByTestId('repo-group-member-description-error-r2')).toBeTruthy());
        expect(screen.getByTestId('repo-group-member-description-error-r2').textContent).toContain('description is too long');
        expect(field('r2').value).toBe('The dashboard SPA');
    });

    it('caps the field at the server\'s 280-character limit', () => {
        renderList();

        expect(field('r1').maxLength).toBe(280);
    });

    it('shows and saves each member read-only policy independently', async () => {
        renderList();
        expect(readOnlyToggle('r1').checked).toBe(false);
        expect(readOnlyToggle('r2').checked).toBe(true);

        fireEvent.click(readOnlyToggle('r1'));

        await waitFor(() => expect(mockUpdateRepoGroup).toHaveBeenCalledWith(
            GROUP_ID,
            { readOnly: { r1: true } },
            undefined,
        ));
        expect(readOnlyToggle('r1').checked).toBe(true);
        expect(readOnlyToggle('r2').checked).toBe(true);
    });

    it('routes policy changes to the group server and rolls back failures', async () => {
        mockUpdateRepoGroup.mockRejectedValueOnce(new Error('sandbox policy rejected'));
        renderList(MEMBERS, 'http://remote:3000');

        fireEvent.click(readOnlyToggle('r1'));

        await waitFor(() => expect(mockUpdateRepoGroup).toHaveBeenCalledWith(
            GROUP_ID,
            { readOnly: { r1: true } },
            'http://remote:3000',
        ));
        await waitFor(() => expect(
            screen.getByTestId('repo-group-member-read-only-error-r1').textContent,
        ).toContain('sandbox policy rejected'));
        expect(readOnlyToggle('r1').checked).toBe(false);
        expect(field('r1').value).toBe('');
    });
});
