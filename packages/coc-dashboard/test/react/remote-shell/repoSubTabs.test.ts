import { describe, it, expect } from 'vitest';
import {
    computeVisibleSubTabs, isWorkspaceSubTab, subTabClickTarget, type VisibleSubTabOptions,
} from '../../../src/react/features/repo-detail/repoSubTabs';
import { partitionShellTabs } from '../../../src/react/features/remote-shell/shellModel';

const allOn: VisibleSubTabOptions = {
    isGitRepo: true, terminalEnabled: true,
    dreamsEnabled: true,
};

describe('Workspace tabs', () => {
    it('keeps classic order and labels while hiding standalone Git, Terminal and Explorer', () => {
        const tabs = computeVisibleSubTabs(allOn);
        expect(tabs.map(t => t.key)).toEqual([
            'activity', 'dreams',
        ]);
        expect(tabs[0].label).toBe('Workspace');
    });
    it('hides PRs for a non-Git repo while retaining its Workspace', () => {
        const tabs = computeVisibleSubTabs({ ...allOn, isGitRepo: false });
        expect(tabs.map(t => t.key)).not.toContain('pull-requests');
        expect(tabs[0]).toMatchObject({ key: 'activity', label: 'Workspace' });
    });
    it('continues to gate optional feature tabs', () => {
        const tabs = computeVisibleSubTabs({ ...allOn, dreamsEnabled: false });
        expect(tabs.map(t => t.key)).toEqual(['activity']);
    });
});

describe('desktop header tabs', () => {
    it('render no Workspace tab: the workspace is the repo main view', () => {
        const { clone } = partitionShellTabs(computeVisibleSubTabs(allOn));
        expect(clone.map(t => t.key)).toEqual(['dreams']);
        expect(clone.some(t => isWorkspaceSubTab(t.key) || t.label === 'Workspace')).toBe(false);
    });
    it('return to the workspace when the active tab is clicked again', () => {
        expect(subTabClickTarget('dreams', 'dreams')).toBe('activity');
        expect(subTabClickTarget('activity', 'dreams')).toBe('dreams');
        expect(subTabClickTarget(null, 'dreams')).toBe('dreams');
    });
    it('treat both chat aliases as the workspace', () => {
        expect(isWorkspaceSubTab('chats')).toBe(true);
        expect(isWorkspaceSubTab('activity')).toBe(true);
        expect(isWorkspaceSubTab('dreams')).toBe(false);
    });
});
