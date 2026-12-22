/**
 * @vitest-environment jsdom
 *
 * `#repos/{id}/schedules/...` deep-links keep the chat surface mounted (SET_REPO_SUB_TAB → chats/activity) so
 * RepoChatTab can host the schedule detail/editor in its main pane; the selected schedule id is still dispatched. The
 * `/schedules/new` create route carries no selected id.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { Router } from '../../../src/react/layout/Router';
import type { DashboardTab } from '../../../src/react/types/dashboard';



const mockDispatch = vi.fn();
const mockQueueDispatch = vi.fn();
let mockActiveTab: DashboardTab = 'repos';
let mockSelectedRepoId: string | null = null;
let mockQueueState: any = {};

vi.mock('../../../src/react/contexts/AppContext', () => ({
    useApp: () => ({
        state: {
            activeTab: mockActiveTab,
            selectedRepoId: mockSelectedRepoId,
            reposSidebarCollapsed: false,
            wsStatus: 'open',
        },
        dispatch: mockDispatch,
    }),
}));

vi.mock('../../../src/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: mockQueueState, dispatch: mockQueueDispatch }),
}));

vi.mock('../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => ({ repos: [], unseenCounts: {}, fetchRepos: vi.fn(), loading: false }),
    ReposProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('../../../src/react/repos/MiniReposSidebar', () => ({
    MiniReposSidebar: () => <div data-testid="mini-repos-sidebar" />,
}));

vi.mock('../../../src/react/repos', () => ({
    ReposView: () => <div id="view-repos" />,
}));

vi.mock('../../../src/react/features/skills/SkillsView', () => ({
    SkillsView: () => <div id="view-skills" />,
}));

vi.mock('../../../src/react/admin/AdminPanel', () => ({
    AdminPanel: () => <div id="view-admin" />,
}));

vi.mock('../../../src/react/features/logs/LogsView', () => ({
    LogsView: () => <div id="view-logs" />,
}));

beforeEach(() => {
    mockActiveTab = 'repos';
    mockSelectedRepoId = null;
    mockQueueState = {
        repoQueueMap: {},
        repoHistoryMap: {},
        selectedTaskId: null,
        selectedTaskIdByRepo: {},
        queued: [],
        running: [],
        history: [],
    };
    mockDispatch.mockReset();
    mockQueueDispatch.mockReset();
    window.location.hash = '';
});

afterEach(() => {
    cleanup();
    window.location.hash = '';
});

function dispatched() {
    return mockDispatch.mock.calls.map(([action]) => action);
}

describe('Router — schedules deep-links', () => {

    it('keeps the chat surface mounted (no schedules sub-tab) and still selects the schedule', () => {
        window.location.hash = '#repos/feature-repo/schedules/sched-1';
        render(<Router />);
        const actions = dispatched();
        expect(actions).not.toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'schedules' });
        expect(actions).toContainEqual({ type: 'SET_SELECTED_SCHEDULE', id: 'sched-1' });
        // The Workspace activity sub-tab is selected instead.
        const subTabs = actions.filter(a => a.type === 'SET_REPO_SUB_TAB').map(a => a.tab);
        expect(subTabs.some(t => t === 'activity' || t === 'chats')).toBe(true);
    });

    it('routes the /schedules/new create route with no selected id', () => {
        window.location.hash = '#repos/feature-repo/schedules/new';
        render(<Router />);
        const actions = dispatched();
        expect(actions).not.toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'schedules' });
        expect(actions).toContainEqual({ type: 'SET_SELECTED_SCHEDULE', id: null });
        expect(actions).not.toContainEqual({ type: 'SET_SELECTED_SCHEDULE', id: 'new' });
    });
});
