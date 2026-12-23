/**
 * @vitest-environment jsdom
 *
 * Characterization tests for the dashboard route registry:
 *   - `resolveDashboardRoute` turns one hash into an ordered list of typed
 *     effects (state dispatches + canonical navigations).
 *   - `applyRouteEffects` performs those effects (dispatch / queueDispatch /
 *     replace vs replaceState).
 *
 * These lock the exact route → effect contract that used to live inside the
 * router's imperative `handleHash`, so future route changes cannot silently
 * drift the dispatch order, legacy redirects, or stale-selection clearing.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { appReducer, type AppContextState } from '../../../src/react/contexts/AppContext';
import {
    resolveDashboardRoute,
    applyRouteEffects,
    type RouteContext,
    type RouteEffect,
    type RouteResolution,
} from '../../../src/react/layout/dashboardRoutes';
import { splitWorkspaceMobilePaneStorageKey } from '../../../src/react/features/repo-detail/mobileWorkspacePane';
import { setWorkspaceDockOpen, workspaceDockOpenStorageKey } from '../../../src/react/features/repo-detail/WorkspaceDockToggle';
import { readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';

function makeCtx(overrides: Partial<RouteContext> = {}): RouteContext {
    return {
        queueState: { repoQueueMap: {}, repoHistoryMap: {} } as RouteContext['queueState'],
        selectedRepoId: null,
        repoRouteState: {},
        repoTabState: {},
        isSchedulesInSlide: () => false,
        ...overrides,
    };
}

const appActions = (r: RouteResolution) => r.effects.filter((e): e is Extract<RouteEffect, { kind: 'app' }> => e.kind === 'app').map((e) => e.action);
const queueActions = (r: RouteResolution) => r.effects.filter((e): e is Extract<RouteEffect, { kind: 'queue' }> => e.kind === 'queue').map((e) => e.action);
const navigations = (r: RouteResolution) => r.effects.filter((e): e is Extract<RouteEffect, { kind: 'navigate' }> => e.kind === 'navigate');

describe('old Plans tab links', () => {
    it.each([
        ['#repos/ws1/tasks', '#repos/ws1/activity'],
        ['#repos/ws1/tasks/ralph/sess-42', '#repos/ws1/activity/ralph/sess-42'],
        ['#repos/ws1/tasks/queue%20task%2F1', '#repos/ws1/activity/queue%20task%2F1'],
    ])('redirect %s to the chat tab', (from, to) => {
        const resolution = resolveDashboardRoute(from, makeCtx());
        expect(navigations(resolution)).toEqual([{ kind: 'navigate', hash: to, mode: 'replace' }]);
        expect(appActions(resolution).some(a => a.type === 'RECORD_REPO_ROUTE_SUFFIX')).toBe(false);
    });
});

describe('applyRouteEffects opens panel pages', () => {
    it.each([
        [{ kind: 'terminal' }, 'coc://terminal'], [{ kind: 'settings' }, 'coc://settings'],
        [{ kind: 'notes', notePath: 'a/b.md' }, 'coc://notes/a/b.md'], [{ kind: 'git', view: { type: 'commit', hash: 'abc123' } }, 'coc://git/abc123'],
    ] as const)('shows %o', (address, url) => {
        localStorage.clear();
        applyRouteEffects([{ kind: 'panelPage', selectionId: 'remote:server-a:ws1', address, chatId: null }], { dispatch: vi.fn(), queueDispatch: vi.fn() });
        expect(readUnifiedPanelState('ws1').workspaceTabs).toEqual([expect.objectContaining({ browserUrl: url, ownerWorkspaceId: 'ws1', ownerRoutingRef: 'remote:server-a:ws1' })]);
    });
});

describe('a Git link that names no commit', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each([true, false])('shows the Git list instead of an empty page (phone: %s)', phone => {
        localStorage.clear();
        vi.stubGlobal('matchMedia', () => ({ matches: phone }));
        setWorkspaceDockOpen('ws1', true);
        const { effects } = resolveDashboardRoute('#repos/ws1/git', makeCtx({
            queueState: { repoQueueMap: {}, repoHistoryMap: {}, selectedTaskIdByRepo: { ws1: 'queue_1' } } as unknown as RouteContext['queueState'],
        }));
        expect(effects.at(-1)).toEqual({ kind: 'navigate', hash: '#repos/ws1/activity', mode: 'replace' });
        applyRouteEffects(effects.filter(e => e.kind === 'panelPage'), { dispatch: vi.fn(), queueDispatch: vi.fn() });
        expect(readUnifiedPanelState('ws1').workspaceTabs).toEqual([]);
        expect(localStorage.getItem(splitWorkspaceMobilePaneStorageKey('ws1'))).toBe('git');
        expect(localStorage.getItem(workspaceDockOpenStorageKey('ws1'))).toBe(phone ? '0' : '1');
    });
});

describe('Explorer routes keep the chat workspace visible', () => {
    it.each(['ws1', 'remote:server-a:ws1'])('restores %s Explorer after switching repos without hiding chats', id => {
        let state = { selectedRepoId: null, activeRepoSubTab: 'chats', repoRouteState: {},
            repoTabState: {}, notePathState: {} } as unknown as AppContextState;
        const visit = (hash: string) => {
            const resolution = resolveDashboardRoute(hash, makeCtx({
                selectedRepoId: state.selectedRepoId,
                repoRouteState: state.repoRouteState, repoTabState: state.repoTabState,
            }));
            for (const action of appActions(resolution)) state = appReducer(state, action);
            return resolution;
        };
        const suffix = '/explorer/src%2Findex.ts';
        visit('#repos/' + encodeURIComponent(id) + suffix);
        expect(state.activeRepoSubTab).toBe('activity');
        expect(state.selectedExplorerPath).toBe('src/index.ts');
        visit('#repos/other/chats');
        const restored = visit('#repos/' + encodeURIComponent(id));
        expect(navigations(restored)).toContainEqual({ kind: 'navigate',
            hash: '#repos/' + encodeURIComponent(id) + suffix, mode: 'replaceState' });
        expect(state.activeRepoSubTab).toBe('activity');
        expect(state.selectedRepoId).toBe(id);
        expect(state.selectedExplorerPath).toBe('src/index.ts');
    });
});

describe('Git routes are panel-only for repos and groups', () => {
    it.each(['ws1', 'remote:server-a:ws1', 'group-frontend'])(
        'opens %s commit/file deep links on the panel Git page, never a hidden Git page',
        id => {
            const encoded = encodeURIComponent(id);
            const r = resolveDashboardRoute('#repos/' + encoded + '/git/abc123/src.ts', makeCtx());
            expect(r.effects).toEqual([
                { kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } },
                { kind: 'app', action: { type: 'SET_SELECTED_REPO', id } },
                { kind: 'panelPage', selectionId: id, chatId: null, address: { kind: 'git', view: { type: 'commit-file', hash: 'abc123', filePath: 'src.ts' } } },
                { kind: 'navigate', hash: '#repos/' + encoded + '/activity', mode: 'replace' },
            ]);
        },
    );

    it('redirects a group member Git deep link the same way, without selecting the member', () => {
        const r = resolveDashboardRoute('#repos/group-frontend/git/member/repo-b/abc123/src.ts', makeCtx());
        expect(navigations(r)).toContainEqual({ kind: 'navigate', hash: '#repos/group-frontend/activity', mode: 'replace' });
        expect(appActions(r)).not.toContainEqual({ type: 'SET_SELECTED_REPO', id: 'repo-b' });
    });

    it('does not replay a remembered Git suffix as a page', () => {
        const r = resolveDashboardRoute('#repos/ws1', makeCtx({ repoRouteState: { ws1: '/git/abc123' } }));
        expect(r.effects.some(e => e.kind === 'panelPage')).toBe(false);
        expect(navigations(r).at(-1)).toEqual({ kind: 'navigate', hash: '#repos/ws1/activity', mode: 'replace' });
    });

    it.each(['my_work', 'my_life'])('keeps the Git page for virtual workspace %s', id => {
        const resolution = resolveDashboardRoute('#repos/' + id + '/git', makeCtx());
        expect(appActions(resolution)).toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'git' });
        expect(appActions(resolution)).not.toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'activity' });
    });
});

// ── Top-level tab activation ──────────────────────────────────────────────────

describe('resolveDashboardRoute — top-level activation', () => {
    it('empty hash selects the repos tab and stops', () => {
        const r = resolveDashboardRoute('#', makeCtx());
        expect(r.effects).toEqual([{ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } }]);
    });

    it('bare #repos (no id) only activates the repos tab', () => {
        const r = resolveDashboardRoute('#repos', makeCtx());
        expect(r.effects).toEqual([{ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } }]);
    });

    it('unknown route produces no effects', () => {
        const r = resolveDashboardRoute('#totally-unknown', makeCtx());
        expect(r.effects).toEqual([]);
    });
});

// ── Repo sub-routes ───────────────────────────────────────────────────────────

describe('resolveDashboardRoute — Notes/Settings are panel-only for repos and groups', () => {
    const settings = (section: string) => ({ address: { kind: 'settings' }, section });
    it.each([
        ['ws1', '/settings', settings('info')], ['ws1', '/settings/mcp', settings('mcp')],
        ['ws1', '/copilot/mcp', settings('mcp')], ['ws1', '/info', settings('info')],
        ['ws1', '/notes', { address: { kind: 'notes' } }], ['ws1', '/notes/a/b.md', { address: { kind: 'notes', notePath: 'a/b.md' } }],
        ['ws1', '/terminal', { address: { kind: 'terminal' } }],
        ['group-frontend', '/settings', settings('info')], ['group-frontend', '/notes/x.md', { address: { kind: 'notes', notePath: 'x.md' } }],
        ['remote:server-a:group-frontend', '/settings', settings('info')], ['remote:server-a:ws1', '/notes', { address: { kind: 'notes' } }],
    ] as [string, string, { address: object; section?: string }][])('opens %s%s in the right panel, never a hidden page', (id, suffix, { address, section }) => {
        const encoded = encodeURIComponent(id);
        const r = resolveDashboardRoute('#repos/' + encoded + suffix, makeCtx());
        expect(r.effects).toEqual([
            { kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } },
            { kind: 'app', action: { type: 'SET_SELECTED_REPO', id } },
            ...(section ? [{ kind: 'app', action: { type: 'SET_SETTINGS_SECTION', section } }] : []),
            { kind: 'panelPage', selectionId: id, address, chatId: null },
            { kind: 'navigate', hash: '#repos/' + encoded + '/activity', mode: 'replace' },
        ]);
    });

    it('keeps the open chat beside the page', () => {
        const r = resolveDashboardRoute('#repos/ws1/notes', makeCtx({
            queueState: { repoQueueMap: {}, repoHistoryMap: {}, selectedTaskIdByRepo: { ws1: 'queue_1' } } as unknown as RouteContext['queueState'],
        }));
        expect(r.effects.at(-2)).toMatchObject({ kind: 'panelPage', chatId: 'queue_1' });
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#repos/ws1/activity/queue_1', mode: 'replace' }]);
    });

    it('opens no page for a note path outside the notes folder', () => {
        const r = resolveDashboardRoute('#repos/ws1/notes/%2E%2E/x.md', makeCtx());
        expect(r.effects.some(e => e.kind === 'panelPage')).toBe(false);
        expect(navigations(r)).toHaveLength(1);
    });

    it('does not replay a remembered Notes/Settings suffix as a page', () => {
        const r = resolveDashboardRoute('#repos/group-frontend', makeCtx({
            repoRouteState: { 'group-frontend': '/settings' },
        }));
        expect(navigations(r).at(-1)).toEqual({ kind: 'navigate', hash: '#repos/group-frontend/activity', mode: 'replace' });
        expect(appActions(r)).not.toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'settings' });
        expect(appActions(r).some(action => action.type === 'RECORD_REPO_ROUTE_SUFFIX')).toBe(false);
    });

    it('keeps My Work / My Life Notes and Settings pages', () => {
        const notes = resolveDashboardRoute('#repos/my_work/notes/a%2Fb/c', makeCtx());
        expect(appActions(notes)).toEqual(expect.arrayContaining([
            { type: 'SET_REPO_SUB_TAB', tab: 'notes' },
            { type: 'SET_SELECTED_NOTE_PATH', notePath: 'a/b/c' },
        ]));
        const settings = resolveDashboardRoute('#repos/my_life/settings/preferences', makeCtx());
        expect(appActions(settings)).toEqual(expect.arrayContaining([
            { type: 'SET_REPO_SUB_TAB', tab: 'settings' },
            { type: 'SET_SETTINGS_SECTION', section: 'preferences' },
        ]));
        expect(navigations(settings)).toEqual([]);
    });

    describe('resolveDashboardRoute — group member chats', () => {
        it.each(['group-ai', 'remote:server-a:group-ai'])('retains group navigation without selecting a member in its queue: %s', group => {
            const suffix = '/chats/member/ws-member/queue_chat';
            const r = resolveDashboardRoute('#repos/' + encodeURIComponent(group) + suffix, makeCtx());
            expect(appActions(r)).toContainEqual({ type: 'SET_SELECTED_REPO', id: group });
            expect(appActions(r)).toContainEqual({ type: 'SET_REPO_SUB_TAB', tab: 'chats' });
            expect(appActions(r)).toContainEqual({ type: 'RECORD_REPO_ROUTE_SUFFIX', repoId: group, suffix });
            expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: null, repoId: group }]);
        });

        it('replays both group scope and owner from the remembered route', () => {
            const group = 'remote:server-a:group-ai';
            const suffix = '/chats/member/ws-member/queue_chat';
            const r = resolveDashboardRoute('#repos/' + encodeURIComponent(group), makeCtx({
                repoRouteState: { [group]: suffix },
            }));
            expect(navigations(r)).toContainEqual({
                kind: 'navigate', hash: '#repos/' + encodeURIComponent(group) + suffix, mode: 'replaceState',
            });
            expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: null, repoId: group }]);
        });

        it.each(['/chats/member', '/chats/member/ws-member'])('never treats a partial member link as a group task: %s', suffix => {
            const r = resolveDashboardRoute('#repos/group-ai' + suffix, makeCtx());
            expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: null, repoId: 'group-ai' }]);
        });
    });

});


describe('resolveDashboardRoute — repo sub-routes', () => {
    // Git deep-links (commit/file/member) are covered by "Git routes are
    // panel-only for repos and groups" above.

    it('bare #repos/ws1 expands to the remembered suffix and canonicalizes (replaceState)', () => {
        const ctx = makeCtx({ repoRouteState: { ws1: '/dreams' } });
        const r = resolveDashboardRoute('#repos/ws1', ctx);
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#repos/ws1/dreams', mode: 'replaceState' }]);
        // and it continues parsing the expansion (selects the repo + the tab)
        expect(appActions(r)).toEqual(
            expect.arrayContaining([
                { type: 'SET_SELECTED_REPO', id: 'ws1' },
                { type: 'SET_REPO_SUB_TAB', tab: 'dreams' },
            ]),
        );
    });

    it('bare #repos/ws1 falls back to the default chat tab when nothing is remembered', () => {
        const ctx = makeCtx({ repoTabState: { ws1: 'dreams' } });
        const r = resolveDashboardRoute('#repos/ws1', ctx);
        expect(navigations(r)[0]).toEqual({ kind: 'navigate', hash: '#repos/ws1/dreams', mode: 'replaceState' });
    });

    it('chats route with a task id selects that queue task', () => {
        const r = resolveDashboardRoute('#repos/ws1/chats/task-9', makeCtx());
        expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: 'task-9', repoId: 'ws1' }]);
    });

    it('chats route without an id clears the queue selection', () => {
        const r = resolveDashboardRoute('#repos/ws1/chats', makeCtx());
        expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: null, repoId: 'ws1' }]);
    });

    it('a ralph sub-segment is NOT treated as a task id', () => {
        const r = resolveDashboardRoute('#repos/ws1/chats/ralph/sess1', makeCtx());
        expect(queueActions(r)).toEqual([{ type: 'SELECT_QUEUE_TASK', id: null, repoId: 'ws1' }]);
    });

    it('schedules route selects the schedule id', () => {
        const r = resolveDashboardRoute('#repos/ws1/schedules/sched-1', makeCtx());
        expect(appActions({ effects: r.effects })).toEqual(
            expect.arrayContaining([{ type: 'SET_SELECTED_SCHEDULE', id: 'sched-1' }]),
        );
    });

    it('schedules-in-slide flag mounts the chat surface instead of the schedules sub-tab', () => {
        const ctx = makeCtx({ isSchedulesInSlide: () => true, });
        const r = resolveDashboardRoute('#repos/ws1/schedules/sched-1', ctx);
        expect(appActions({ effects: r.effects })).toEqual(
            expect.arrayContaining([{ type: 'SET_REPO_SUB_TAB', tab: 'activity' }]),
        );
    });

});

// ── Legacy redirects (canonicalization) ───────────────────────────────────────

describe('resolveDashboardRoute — legacy redirects', () => {
    it.each([
        '#repos/ws1/workflows',
        '#repos/ws1/workflows/foo/run/proc7',
        '#repos/ws1/templates/foo',
        '#repos/ws1/workflow/proc7',
        '#repos/ws1/settings/run-script-template',
    ])('%s (removed Workflows/Templates tab) redirects to the chat tab', hash => {
        const r = resolveDashboardRoute(hash, makeCtx());
        const navs = navigations(r);
        expect(navs).toHaveLength(1);
        expect(navs[0]).toMatchObject({ kind: 'navigate', mode: 'replace' });
        expect(navs[0].hash).toMatch(/^#repos\/ws1\/(activity|chats)$/);
    });

    it('#repos/my_work/copilot/mcp redirects to /settings/mcp', () => {
        const r = resolveDashboardRoute('#repos/my_work/copilot/mcp', makeCtx());
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#repos/my_work/settings/mcp', mode: 'replace' }]);
        expect(appActions({ effects: r.effects })).toEqual(
            expect.arrayContaining([
                { type: 'SET_REPO_SUB_TAB', tab: 'settings' },
                { type: 'SET_SETTINGS_SECTION', section: 'mcp' },
            ]),
        );
    });

    it('#repos/my_life/info redirects to /settings/info', () => {
        const r = resolveDashboardRoute('#repos/my_life/info', makeCtx());
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#repos/my_life/settings/info', mode: 'replace' }]);
    });

    it('#repos/ws1/settings/display redirects to the admin settings tab', () => {
        const r = resolveDashboardRoute('#repos/ws1/settings/display', makeCtx());
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#admin/settings', mode: 'replace' }]);
        expect(appActions({ effects: r.effects })).toEqual(
            expect.arrayContaining([{ type: 'SET_ADMIN_SUB_TAB', tab: 'settings' }]),
        );
    });

    it('#skills/bundled redirects to #skills/gallery', () => {
        const r = resolveDashboardRoute('#skills/bundled', makeCtx());
        expect(navigations(r)).toEqual([{ kind: 'navigate', hash: '#skills/gallery', mode: 'replace' }]);
    });
});

// ── Process deep-links ────────────────────────────────────────────────────────

describe('resolveDashboardRoute — process deep-links', () => {
    it('resolves a running task to its repo and canonicalizes the chat URL', () => {
        const ctx = makeCtx({
            queueState: {
                repoQueueMap: { ws2: { running: [{ id: 'proc1' }], queued: [], stats: {} } },
                repoHistoryMap: {},
            } as RouteContext['queueState'],
        });
        const r = resolveDashboardRoute('#processes/proc1', ctx);
        expect(r.effects).toEqual([
            { kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } },
            { kind: 'app', action: { type: 'SET_SELECTED_REPO', id: 'ws2' } },
            { kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: 'activity' } },
            { kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: 'proc1', repoId: 'ws2' } },
            { kind: 'navigate', hash: '#repos/ws2/activity/proc1', mode: 'replaceState' },
        ]);
    });

    it('legacy #session/{id} is treated as a process deep-link', () => {
        const r = resolveDashboardRoute('#session/proc9', makeCtx({ selectedRepoId: null }));
        // No matching repo (empty queue) and no fallback → only activates repos.
        expect(r.effects).toEqual([{ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } }]);
    });
});


// ── applyRouteEffects ─────────────────────────────────────────────────────────

describe('applyRouteEffects', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('dispatches app and queue effects in order', () => {
        const dispatch = vi.fn();
        const queueDispatch = vi.fn();
        const calls: string[] = [];
        dispatch.mockImplementation((a: any) => calls.push('app:' + a.type));
        queueDispatch.mockImplementation((a: any) => calls.push('queue:' + a.type));

        applyRouteEffects(
            [
                { kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } },
                { kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: 't', repoId: 'r' } },
                { kind: 'app', action: { type: 'SET_SELECTED_REPO', id: 'r' } },
            ],
            { dispatch, queueDispatch },
        );

        expect(calls).toEqual(['app:SET_ACTIVE_TAB', 'queue:SELECT_QUEUE_TASK', 'app:SET_SELECTED_REPO']);
    });

    it('a replace navigation always calls location.replace', () => {
        // jsdom's location.replace is non-configurable, so swap in a fake location.
        const original = window.location;
        const replace = vi.fn();
        Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...original, replace, hash: original.hash },
        });
        try {
            applyRouteEffects([{ kind: 'navigate', hash: '#repos/ws/workflows', mode: 'replace' }], {
                dispatch: vi.fn(),
                queueDispatch: vi.fn(),
            });
            expect(replace).toHaveBeenCalledWith('#repos/ws/workflows');
        } finally {
            Object.defineProperty(window, 'location', { configurable: true, value: original });
        }
    });

    it('a replaceState navigation runs only when the hash actually changes', () => {
        const stateSpy = vi.spyOn(window.history, 'replaceState');

        window.location.hash = '#repos/ws/git';
        applyRouteEffects([{ kind: 'navigate', hash: '#repos/ws/git', mode: 'replaceState' }], {
            dispatch: vi.fn(),
            queueDispatch: vi.fn(),
        });
        expect(stateSpy).not.toHaveBeenCalled();

        applyRouteEffects([{ kind: 'navigate', hash: '#repos/ws/tasks', mode: 'replaceState' }], {
            dispatch: vi.fn(),
            queueDispatch: vi.fn(),
        });
        expect(stateSpy).toHaveBeenCalledWith(null, '', '#repos/ws/tasks');
    });
});
