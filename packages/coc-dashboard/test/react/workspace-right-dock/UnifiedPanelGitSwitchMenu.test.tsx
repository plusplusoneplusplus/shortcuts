/**
 * Repo group Git tab right-click → Switch repository › member list.
 *
 * Covers the menu shape (only on group Git tabs), the flyout's member rows
 * (order, checked member, badges, stale rows), the shared submenu keyboard
 * behaviour, and what a pick does. The end-to-end switch of the hosted Git
 * panel is covered in `repos/RepoGroupGitTab.panel.test.tsx`.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { GitInfoResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { UnifiedPanelTabStrip } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedPanelTabStrip';
import {
    EMPTY_UNIFIED_PANEL, openTab, visibleTabs, type UnifiedPanelTab,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { gitPageInput } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedBrowserTabs';
import { cocPageKindOf, formatCocAddress, parseCocAddress } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelAddresses';
import {
    gitTabSwitchSource,
    type UnifiedPanelGitSwitchSource,
} from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedPanelGitSwitchSubmenu';
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { openUnifiedPanelTab } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelOpen';
import type { RepoGroupMember } from '../../../src/react/repos/repoGroupService';

const gitInfoMock = vi.hoisted(() => ({
    calls: [] as string[][],
    // One stable object, like the real hook's state: the flyout re-measures when it changes.
    info: {
        'repo-a': { isGitRepo: true, branch: 'main', dirty: false, ahead: 0, behind: 0 },
        'repo-b': { isGitRepo: true, branch: 'feature/x', dirty: true, ahead: 2, behind: 3 },
    } as Record<string, Partial<GitInfoResponse>>,
}));
vi.mock('../../../src/react/repos/useRepoGroupMemberGitInfo', () => ({
    useRepoGroupMemberGitInfo: (ids: readonly string[]) => {
        gitInfoMock.calls.push([...ids]);
        return gitInfoMock.info;
    },
}));

const GROUP = 'group-example';

const members: RepoGroupMember[] = [
    { workspaceId: 'repo-a', name: 'Alpha', rootPath: '/src/a', readOnly: false, stale: false },
    { workspaceId: 'repo-gone', name: 'Gone', rootPath: '/src/gone', readOnly: false, stale: true, staleReason: 'path-missing' },
    { workspaceId: 'repo-b', name: 'Beta', rootPath: '/src/b', readOnly: false, stale: false },
    { workspaceId: 'repo-removed', name: 'Removed', rootPath: '', readOnly: false, stale: true, staleReason: 'workspace-removed' },
];

afterEach(() => cleanup());
beforeEach(() => {
    gitInfoMock.calls = [];
    clearUnifiedPanelState();
});

function stripTabs(): readonly UnifiedPanelTab[] {
    let state = EMPTY_UNIFIED_PANEL;
    state = openTab(state, gitPageInput({ ownerWorkspaceId: GROUP, ownerRoutingRef: null, chatId: null }));
    state = openTab(state, { kind: 'file', ownerWorkspaceId: GROUP, chatId: null, resourceId: 'src/a.ts', label: 'a.ts' });
    return visibleTabs(state, null);
}

const isGitPage = (tab: UnifiedPanelTab) => cocPageKindOf(tab.browserUrl) === 'git';

function source(overrides: Partial<UnifiedPanelGitSwitchSource> = {}): UnifiedPanelGitSwitchSource {
    return { members, selectedId: 'repo-a', select: vi.fn(), ...overrides };
}

function renderStrip(gitSwitch: UnifiedPanelGitSwitchSource | null) {
    const tabs = stripTabs();
    const props = {
        tabs, activeId: tabs[0].id, onActivate: vi.fn(), onClose: vi.fn(), onCloseMany: vi.fn(),
        onMove: vi.fn(), onMenuAction: vi.fn(),
        gitSwitchSource: (tab: UnifiedPanelTab) => (isGitPage(tab) ? gitSwitch : null),
    };
    render(<UnifiedPanelTabStrip {...props} />);
    const git = tabs.find(isGitPage)!;
    const file = tabs.find(tab => tab.kind === 'file')!;
    return { gitNode: screen.getByTestId(`unified-panel-tab-${git.id}`), fileNode: screen.getByTestId(`unified-panel-tab-${file.id}`) };
}

const switchRow = () => screen.getByRole('menuitem', { name: 'Switch repository' });
const flyout = () => screen.queryByRole('menu', { name: 'Switch repository' });
const memberRow = (id: string) => screen.getByTestId(`unified-panel-git-switch-member-${id}`);

describe('Git tab Switch repository submenu', () => {
    it('is offered on a group Git tab with a chevron, and not on other tabs or without a source', () => {
        const { fileNode, gitNode } = renderStrip(source());
        fireEvent.contextMenu(fileNode, { clientX: 20, clientY: 30 });
        expect(screen.queryByRole('menuitem', { name: 'Switch repository' })).toBeNull();
        fireEvent.mouseDown(document.body);

        fireEvent.contextMenu(gitNode, { clientX: 20, clientY: 30 });
        const menu = screen.getByRole('menu', { name: 'Tab actions' });
        expect(within(menu).getAllByRole('menuitem').map(item => item.textContent))
            .toEqual(['Move left', 'Move right', 'Switch repository▶', 'Duplicate', 'Close', 'Close Other▶']);
        expect(switchRow().getAttribute('aria-haspopup')).toBe('menu');
        expect(screen.getByTestId('unified-panel-tab-menu-switch-git-repo-chevron')).toBeTruthy();
        // Badges load only once the flyout opens.
        expect(gitInfoMock.calls).toEqual([]);
        cleanup();

        const { gitNode: noSource } = renderStrip(null);
        fireEvent.contextMenu(noSource, { clientX: 20, clientY: 30 });
        expect(screen.queryByRole('menuitem', { name: 'Switch repository' })).toBeNull();
    });

    it('opens from the keyboard menu (Shift+F10) and ArrowRight, focusing the first enabled member', () => {
        const { gitNode } = renderStrip(source());
        gitNode.focus();
        fireEvent.keyDown(gitNode, { key: 'F10', shiftKey: true });
        expect(switchRow()).toBeTruthy();
        fireEvent.keyDown(switchRow(), { key: 'ArrowRight' });
        expect(flyout()).toBeTruthy();
        expect(document.activeElement).toBe(memberRow('repo-a'));
        // Stale rows are skipped by arrow navigation.
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
        expect(document.activeElement).toBe(memberRow('repo-b'));
        // ArrowLeft closes only the flyout and refocuses its row.
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
        expect(flyout()).toBeNull();
        expect(screen.getByTestId('unified-panel-tab-menu')).toBeTruthy();
        expect(document.activeElement).toBe(switchRow());
        // Enter opens it too; Escape closes only the flyout.
        fireEvent.keyDown(switchRow(), { key: 'Enter' });
        expect(flyout()).toBeTruthy();
        fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
        expect(flyout()).toBeNull();
        expect(screen.getByTestId('unified-panel-tab-menu')).toBeTruthy();
    });

    it('lists every member in group order with the current one checked, badges, and stale rows disabled', () => {
        const { gitNode } = renderStrip(source());
        fireEvent.contextMenu(gitNode, { clientX: 20, clientY: 30 });
        fireEvent.click(switchRow());
        const rows = within(flyout()!).getAllByRole('menuitemradio');
        expect(rows.map(row => row.getAttribute('data-testid')))
            .toEqual(['repo-a', 'repo-gone', 'repo-b', 'repo-removed'].map(id => `unified-panel-git-switch-member-${id}`));
        expect(rows.map(row => row.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false']);
        expect(memberRow('repo-a').textContent).toBe('✓Alphamain');
        expect(memberRow('repo-b').textContent).toBe('Betafeature/x↑2↓3');
        expect(within(memberRow('repo-b')).getByLabelText('Uncommitted changes')).toBeTruthy();
        expect(within(memberRow('repo-a')).queryByLabelText('Uncommitted changes')).toBeNull();
        // Badges come from one batch over the healthy members only.
        expect(gitInfoMock.calls.at(-1)).toEqual(['repo-a', 'repo-b']);

        expect((memberRow('repo-gone') as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId('unified-panel-git-switch-stale-repo-gone').textContent).toBe('Folder not found');
        expect(memberRow('repo-gone').getAttribute('title')).toBe('Gone — Folder not found');
        expect((memberRow('repo-removed') as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByTestId('unified-panel-git-switch-stale-repo-removed').textContent).toBe('Workspace removed');
    });

    it('a member click selects it and closes the menu; a stale row does nothing', () => {
        const gitSwitch = source();
        const { gitNode } = renderStrip(gitSwitch);
        fireEvent.contextMenu(gitNode, { clientX: 20, clientY: 30 });
        fireEvent.click(switchRow());
        fireEvent.click(memberRow('repo-gone'));
        expect(gitSwitch.select).not.toHaveBeenCalled();
        expect(flyout()).toBeTruthy();

        fireEvent.click(memberRow('repo-b'));
        expect(gitSwitch.select).toHaveBeenCalledWith('repo-b');
        expect(screen.queryByTestId('unified-panel-tab-menu')).toBeNull();
    });
});

describe('gitTabSwitchSource', () => {
    function openGroupGitPage(memberId?: string) {
        openUnifiedPanelTab(GROUP, gitPageInput(
            { ownerWorkspaceId: GROUP, ownerRoutingRef: null, chatId: null },
            memberId ? { gitMemberId: memberId } : undefined,
        ));
        return readUnifiedPanelState(GROUP).workspaceTabs.find(isGitPage)!;
    }

    it('is null for a single repo (no members) and for non-Git tabs', () => {
        const tab = openGroupGitPage('repo-a');
        expect(gitTabSwitchSource(tab, undefined, null, vi.fn())).toBeNull();
        expect(gitTabSwitchSource({ ...tab, browserUrl: 'https://example.com/' }, members, null, vi.fn())).toBeNull();
    });

    it('marks the page’s explicit member current over the preference, else the preference, else the first healthy', () => {
        expect(gitTabSwitchSource(openGroupGitPage('repo-b'), members, 'repo-a', vi.fn())?.selectedId).toBe('repo-b');
        clearUnifiedPanelState();
        const plain = openGroupGitPage();
        expect(gitTabSwitchSource(plain, members, 'repo-b', vi.fn())?.selectedId).toBe('repo-b');
        expect(gitTabSwitchSource(plain, members, 'repo-gone', vi.fn())?.selectedId).toBe('repo-a');
    });

    it('a pick of another healthy member remembers it and points the Git page at its Branch changes in place', () => {
        const tab = openGroupGitPage('repo-a');
        const setPreferred = vi.fn();
        const gitSwitch = gitTabSwitchSource(tab, members, 'repo-a', setPreferred)!;

        gitSwitch.select('repo-a');
        gitSwitch.select('repo-gone');
        gitSwitch.select('not-a-member');
        expect(setPreferred).not.toHaveBeenCalled();
        expect(readUnifiedPanelState(GROUP).workspaceTabs.find(isGitPage)?.browserUrl).toBe(tab.browserUrl);

        gitSwitch.select('repo-b');
        expect(setPreferred).toHaveBeenCalledWith('repo-b');
        const page = readUnifiedPanelState(GROUP).workspaceTabs.find(isGitPage)!;
        expect(page.id).toBe(tab.id);
        expect(page.browserUrl).toBe(formatCocAddress({ kind: 'git', gitMemberId: 'repo-b', view: { type: 'branch-range' } }));
    });

    it('lands on Branch changes even when the page showed a commit of the previous member', () => {
        openUnifiedPanelTab(GROUP, gitPageInput(
            { ownerWorkspaceId: GROUP, ownerRoutingRef: null, chatId: null },
            { gitMemberId: 'repo-a', view: { type: 'commit', hash: 'abc1234' } },
        ));
        const tab = readUnifiedPanelState(GROUP).workspaceTabs.find(isGitPage)!;
        gitTabSwitchSource(tab, members, 'repo-a', vi.fn())!.select('repo-b');

        const page = readUnifiedPanelState(GROUP).workspaceTabs.find(isGitPage)!;
        expect(parseCocAddress(page.browserUrl!)).toEqual({ kind: 'git', gitMemberId: 'repo-b', view: { type: 'branch-range' } });
    });
});
