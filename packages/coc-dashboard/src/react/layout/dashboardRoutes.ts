/**
 * dashboardRoutes — the SPA route registry.
 *
 * This module owns every pure route parser, canonicalizer, and hash builder for the dashboard, plus
 * `resolveDashboardRoute`, which turns one `location.hash` into a single ordered list of typed {@link RouteEffect}s
 * (state dispatches + canonical navigations). The `Router` component reads the hash, builds a {@link RouteContext},
 * calls `resolveDashboardRoute`, and hands the effects to {@link applyRouteEffects} — so route recognition, legacy
 * redirects, and stale-selection clearing are one testable contract rather than an imperative dispatcher.
 */

import { noteRestoredRoute } from './restoredRoute';
import { buildWorkResourceHash, parseWorkResourceRoute, type WorkResourceRoute } from './workResourceRoute';
import { openWorkResourceRoute } from '../features/repo-detail/unified-right-panel/workResourceNavigation';
import { openPanelWorkspaceResource, panelOwnerForSelection } from '../features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { parseCocAddress, type CocAddress } from '../features/repo-detail/unified-right-panel/unifiedPanelAddresses';
import { showMobileGitList } from '../features/repo-detail/mobileWorkspacePane';
import { setWorkspaceDockOpen } from '../features/repo-detail/WorkspaceDockToggle';
import { MOBILE_QUERY } from '../hooks/ui/useBreakpoint';
import type {
    DashboardTab,
    RepoSubTab,
    SkillsSubTab,
    AdminSubTab,
    PrDetailTab,
    SettingsSection,
} from '../types/dashboard';
import {
    SETTINGS_SECTION_VALUES,
    REPO_SUB_TAB_VALUES,
} from '../types/dashboard';
import { isQueueProcessId, toQueueProcessId } from '../utils/queue-process-id';
import { isRepoGroupWorkspaceId, isVirtualWorkspaceId } from '../repos/virtualWorkspaceIds';
import { parseDashboardChatReference, type DashboardChatReference } from '../shared/dashboard-discovery/chat-reference';
import { parseProcessLink } from '../shared/dashboard-discovery/process-link';
import type { AppAction, AppContextState } from '../contexts/AppContext';
import type { QueueAction, QueueContextState } from '../contexts/QueueContext';
import {
    stripHash,
    hashSegments,
    decodeSegment,
    encodeSegment,
    encodePath,
    decodePath,
    hasInvalidHashPath,
    invalidExplorerOwner,
    repoHashBase,
    tokenizeHash,
} from './routePath';

// ── Top-level tab parsing ─────────────────────────────────────────────────────

export function tabFromHash(hash: string): DashboardTab | null {
    const h = hashSegments(hash)[0].split('?')[0];
    if (h === 'repos' || h === 'tasks') return 'repos';
    if (h === 'reports') return 'reports';
    if (h === 'stats') return 'stats';
    if (h === 'skills') return 'skills';
    if (h === 'logs') return 'logs';
    if (h === 'servers') return 'servers';
    if (h === 'dreams-admin') return 'dreams-admin';
    if (h === 'admin') return 'admin';
    return null;
}

export function parseProcessDeepLink(hash: string): string | null {
    const parts = stripHash(hash).replace(/^\/+/, '').split('/');
    const root = parts[0];

    if ((root === 'process' || root === 'session') && parts[1]) {
        return decodeSegment(parts[1]);
    }
    if (root === 'processes' && parts[1]) {
        return decodeSegment(parts[1]);
    }

    return null;
}

/** Build a pop-out URL for git commit review. */
export function buildGitReviewPopOutUrl(workspaceId: string, commitHash: string, cloneBaseUrl?: string, sourceSelectionId?: string): string {
    const cloneParam = cloneBaseUrl ? `&cloneBaseUrl=${encodeURIComponent(cloneBaseUrl)}` : '';
    const sourceParam = sourceSelectionId ? `&sourceSelectionId=${encodeURIComponent(sourceSelectionId)}` : '';
    return `/?workspace=${encodeURIComponent(workspaceId)}${cloneParam}${sourceParam}#popout/git-review/${encodeURIComponent(commitHash)}`;
}

/**
 * Build a pop-out URL for branch-range review.
 *
 * `baseMode` is only serialized for `upstream` — `default-branch` is the default
 * on parse, so its URL stays exactly as before.
 */
export function buildGitBranchRangePopOutUrl(
    workspaceId: string,
    cloneBaseUrl?: string,
    baseMode?: 'default-branch' | 'upstream',
    sourceSelectionId?: string,
): string {
    const cloneParam = cloneBaseUrl ? `&cloneBaseUrl=${encodeURIComponent(cloneBaseUrl)}` : '';
    const baseParam = baseMode === 'upstream' ? '&base=upstream' : '';
    const sourceParam = sourceSelectionId ? `&sourceSelectionId=${encodeURIComponent(sourceSelectionId)}` : '';
    return `/?workspace=${encodeURIComponent(workspaceId)}${cloneParam}${baseParam}${sourceParam}#popout/git-review/branch-range`;
}

/** Build a pop-out URL for PR review. */
export function buildGitPrPopOutUrl(workspaceId: string, repoId: string, prId: string | number, originId?: string, cloneBaseUrl?: string, sourceSelectionId?: string): string {
    const originParam = originId ? `&origin=${encodeURIComponent(originId)}` : '';
    const cloneParam = cloneBaseUrl ? `&cloneBaseUrl=${encodeURIComponent(cloneBaseUrl)}` : '';
    const sourceParam = sourceSelectionId ? `&sourceSelectionId=${encodeURIComponent(sourceSelectionId)}` : '';
    return `/?workspace=${encodeURIComponent(workspaceId)}&repo=${encodeURIComponent(repoId)}${originParam}${cloneParam}${sourceParam}#popout/git-review/pr/${encodeURIComponent(String(prId))}`;
}

export const VALID_PR_DETAIL_TABS: Set<string> = new Set(['overview', 'files', 'commits', 'checks']);

export function parsePrDetailTab(hash: string): PrDetailTab {
    const route = parseWorkResourceRoute(hash);
    const tab = route?.path.split('/')[1];
    if (route?.kind === 'pull-requests' && tab && VALID_PR_DETAIL_TABS.has(tab)) return tab as PrDetailTab;
    return 'overview';
}

export function parseActivityDeepLink(hash: string): string | null {
    if (hasInvalidHashPath(hash)) return null;
    // Strip any `?query` (e.g. `?view=agents`) so it never bleeds into the taskId.
    const parts = tokenizeHash(hash).segments;
    if (parts[0] === 'repos' && parts[1] && (parts[2] === 'chats' || parts[2] === 'activity') && parts[3]) {
        if (parts[3] === 'ralph') return null;
        if (parts[3] === 'member' && isRepoGroupWorkspaceId(decodeSegment(parts[1]))) return null;
        return decodeSegment(parts[3]);
    }
    return null;
}

export { buildRepoGroupChatHash, parseRepoGroupChatDeepLink, type RepoGroupChatDeepLink } from './repoGroupChatLink';

/**
 * Parse a Ralph workflow deep-link: `#repos/{wsId}/(activity|chats)/ralph/{sessionId}`
 * `#repos/{wsId}/(activity|chats)/ralph/{sessionId}/{filename}`
 *
 * Returns `{ workspaceId, sessionId, fileName? }` when the hash matches, `null` otherwise.
 */
export function parseRalphSessionDeepLink(
    hash: string,
): { workspaceId: string; sessionId: string; fileName?: string } | null {
    const parts = hashSegments(hash);
    if (
        parts[0] === 'repos' &&
        parts[1] &&
        (parts[2] === 'chats' || parts[2] === 'activity') &&
        parts[3] === 'ralph' &&
        parts[4]
    ) {
        const workspaceId = decodeSegment(parts[1]);
        const sessionId = decodeSegment(parts[4]);
        const fileName = parts[5] ? decodeSegment(parts[5]) : undefined;
        if (workspaceId === null || sessionId === null || fileName === null) return null;
        return { workspaceId, sessionId, ...(fileName !== undefined ? { fileName } : {}) };
    }
    return null;
}

/** Parse a note deep-link: `#repos/{wsId}/notes/{path/segments}`. */
export function parseNoteDeepLink(hash: string): string | null {
    const parts = hashSegments(hash);
    if (parts[0] === 'repos' && parts[1] && parts[2] === 'notes' && parts[3]) {
        return decodePath(parts.slice(3));
    }
    return null;
}

/** Build a hash string for a note deep-link. */
export function buildNoteHash(wsId: string, notePath: string): string {
    return repoHashBase(wsId) + '/notes/' + encodePath(notePath);
}

/** The `/<tab>…` suffix of a repo sub-tab route. */
export function buildRepoSubTabSuffix(
    tab: RepoSubTab,
    state: AppContextState,
    selectedTaskId?: string | null
): string {
    if (tab === 'settings') {
        return '/settings/' + encodeSegment(state.settingsSection);
    }
    if (tab === 'notes') {
        if (!state.selectedNotePath) return '/notes';
        return '/notes/' + encodePath(state.selectedNotePath);
    }
    if ((tab === 'chats' || tab === 'activity') && selectedTaskId) {
        return '/' + tab + '/' + encodeSegment(selectedTaskId);
    }
    return '/' + tab;
}

export const VALID_REPO_SUB_TABS: Set<string> = new Set(REPO_SUB_TAB_VALUES);

/** Canonical classic chat tab. RepoDetail also accepts the `chats` route alias. */
export function resolveChatSubTab(): RepoSubTab {
    return 'activity';
}

export const VALID_SETTINGS_SECTIONS: Set<string> = new Set(SETTINGS_SECTION_VALUES);
/** @deprecated Use VALID_SETTINGS_SECTIONS */
export const VALID_COPILOT_SECTIONS: Set<string> = VALID_SETTINGS_SECTIONS;

function taskMatchesProcessDeepLink(task: any, processId: string): boolean {
    const id = typeof task?.id === 'string' ? task.id : null;
    const taskProcessId = typeof task?.processId === 'string' ? task.processId : null;
    return taskProcessId === processId
        || id === processId
        || (!!id && !isQueueProcessId(id) && toQueueProcessId(id) === processId);
}

export function findRepoIdForProcessDeepLink(
    queueState: QueueContextState,
    processId: string,
    fallbackRepoId: string | null,
): string | null {
    for (const [repoId, queue] of Object.entries(queueState.repoQueueMap ?? {})) {
        if ([...(queue.running ?? []), ...(queue.queued ?? [])].some((task) => taskMatchesProcessDeepLink(task, processId))) {
            return repoId;
        }
    }
    for (const [repoId, history] of Object.entries(queueState.repoHistoryMap ?? {})) {
        if ((history.items ?? []).some((task) => taskMatchesProcessDeepLink(task, processId))) {
            return repoId;
        }
    }
    return fallbackRepoId;
}

export function parseSettingsSection(hash: string): SettingsSection {
    const parts = hashSegments(hash);
    if (parts[0] === 'repos' && parts[2] === 'settings' && parts[3]) {
        const section = decodeSegment(parts[3]);
        if (section !== null && VALID_SETTINGS_SECTIONS.has(section)) return section as SettingsSection;
    }
    return 'info';
}

/** @deprecated Use parseSettingsSection */
export function parseCopilotSection(hash: string): SettingsSection {
    return parseSettingsSection(hash);
}

export const VALID_ADMIN_SUB_TABS: Set<string> = new Set(['settings', 'providers', 'data', 'server', 'phones', 'prompts', 'agents', 'models', 'slack', 'telegram', 'whatsapp', 'browser', 'sandboxes', 'voice', 'plugins']);

/** Container-only admin sub-tabs (not included in the base set). */
const CONTAINER_ADMIN_SUB_TABS: Set<string> = new Set(['messaging']);

export function parseAdminSubTab(hash: string): AdminSubTab | null {
    const parts = hashSegments(hash.split('?')[0]);
    if (parts[0] !== 'admin') return null;
    if (parts.length >= 2 && (VALID_ADMIN_SUB_TABS.has(parts[1]) || CONTAINER_ADMIN_SUB_TABS.has(parts[1]))) return parts[1] as AdminSubTab;
    return null;
}

// ── Route resolution ──────────────────────────────────────────────────────────

/**
 * Ambient context a route needs to resolve.
 */
export interface RouteContext {
    queueState: QueueContextState;
    selectedRepoId: string | null;
    repoRouteState: Record<string, string>;
    repoTabState: Record<string, RepoSubTab>;
    /** The Projects look owns repo page links (see {@link parseProjectPageLink}); the router leaves them alone. */
    projectsShell?: boolean;
}

/** A single ordered side effect a resolved route asks the applier to perform. */
export type RouteEffect =
    | { kind: 'panel'; route: WorkResourceRoute; chatId: string | null }
    | { kind: 'panelPage'; selectionId: string; address: PanelPageAddress; chatId: string | null }
    | { kind: 'app'; action: AppAction }
    | { kind: 'queue'; action: QueueAction }
    | { kind: 'navigate'; hash: string; mode: 'replace' | 'replaceState' };

export interface RouteResolution {
    effects: RouteEffect[];
    /** Present for the reserved durable-reference route, including invalid links. */
    chatReference?: DashboardChatReference | null;
    /** Set when a `#process/<id>` link names a chat no loaded list holds: it must be looked up on the server. */
    processLink?: string;
}

type PanelPageAddress = Extract<CocAddress, { kind: 'git' | 'notes' | 'settings' | 'terminal' }>;

/**
 * Route segments that select a page the right panel owns for an ordinary workspace: Notes, Settings, Git and Terminal.
 * Only My Work / My Life have them as real pages.
 */
function isWorkspacePanelOnlySegment(segment: string | undefined, next: string | undefined): boolean {
    if (segment === 'settings') return next !== 'display';
    return segment === 'notes' || segment === 'copilot' || segment === 'info' || segment === 'git' || segment === 'terminal';
}

/** A Git address that names no commit, file or member. */
const isGitList = (address: PanelPageAddress) => address.kind === 'git' && !address.view && !address.gitMemberId;

/** The `coc://` page a panel-only route names, or null when its path is not valid. */
export function panelPageAddress(segments: string[]): PanelPageAddress | null {
    const [page, ...path] = segments;
    if (page === 'terminal') return { kind: 'terminal' };
    if (page !== 'git' && page !== 'notes') return { kind: 'settings' };
    const address = parseCocAddress(['coc:/', page, ...path].join('/'));
    return 'error' in address ? null : address as PanelPageAddress;
}

/** The Settings section a `settings/<section>` (or old `copilot/<section>`) route names. */
function routeSettingsSection(parts: string[]): SettingsSection {
    const path = parts[2] === 'copilot' ? '/settings/' + (parts[3] ?? 'mcp') : '/' + parts.slice(2).join('/');
    return parseSettingsSection('#repos/' + parts[1] + path);
}

/** What a repo page link opens in the Projects look, which has no page for them. */
export type ProjectPageLinkTarget =
    | { type: 'panel'; address: PanelPageAddress; settingsSection?: SettingsSection }
    | { type: 'work-resource'; route: WorkResourceRoute }
    | { type: 'file'; path: string }
    | { type: 'schedules'; scheduleId?: string };

export interface ProjectPageLink {
    /** The repo or group the link names (a raw id, or a remote clone key). */
    selectionId: string;
    target: ProjectPageLinkTarget;
}

/**
 * Parse `#repos/<id>/notes|explorer|git|terminal|settings|schedules|panel/...` the way the classic look reads it. Null for
 * any other hash, for a path that is not valid, and for My Work / My Life, which keep real pages.
 */
export function parseProjectPageLink(rawHash: string): ProjectPageLink | null {
    if (hasInvalidHashPath(rawHash)) return null;
    const parts = stripHash(rawHash).split('?')[0].split('/');
    if (parts.length < 3 || parts[0] !== 'repos' || !parts[1]) return null;
    const selectionId = decodeSegment(parts[1]);
    if (selectionId === null || isVirtualWorkspaceId(selectionId)) return null;
    if (parts[2] === 'panel') {
        const route = parseWorkResourceRoute(rawHash);
        return route ? { selectionId, target: { type: 'work-resource', route } } : null;
    }
    if (parts[2] === 'explorer' && parts[3]) {
        const path = decodeSegment(parts.slice(3).join('/'));
        return path ? { selectionId, target: { type: 'file', path } } : null;
    }
    if (parts[2] === 'schedules') {
        const scheduleId = parts[3] && parts[3] !== 'new' ? decodeSegment(parts[3]) : null;
        return { selectionId, target: { type: 'schedules', ...(scheduleId ? { scheduleId } : {}) } };
    }
    if (!isWorkspacePanelOnlySegment(parts[2], parts[3])) return null;
    const address = panelPageAddress(parts.slice(2));
    if (!address) return null;
    return {
        selectionId,
        target: { type: 'panel', address, ...(address.kind === 'settings' ? { settingsSection: routeSettingsSection(parts) } : {}) },
    };
}

/**
 * Resolve `#repos/...` deep-links into effects. Pushes onto the shared `effects`
 * list in the exact order the imperative dispatcher ran, and returns early on a
 * legacy redirect so no effects follow the canonical `location.replace`.
 */
function resolveReposRoute(hashIn: string, ctx: RouteContext, effects: RouteEffect[]): void {
    let hash = hashIn;
    let parts = hash.split('/');
    if (!(parts.length >= 2 && parts[0] === 'repos' && parts[1])) return;

    const repoId = decodeSegment(parts[1]);
    if (repoId === null) return;
    const explicitPage = !!parts[2];
    if (!parts[2]) {
        // Expand a bare `#repos/{id}` to its remembered sub-route (or the default
        // chat tab) and canonicalize the URL, then keep parsing the expansion.
        const remembered = ctx.repoRouteState[repoId];
        const suffix = remembered ?? '/' + (ctx.repoTabState[repoId] ?? 'chats');
        const nextHash = '#repos/' + parts[1] + suffix;
        if (remembered) noteRestoredRoute(nextHash);
        effects.push({ kind: 'navigate', hash: nextHash, mode: 'replaceState' });
        hash = stripHash(nextHash).split('?')[0];
        parts = hash.split('/');
    }
    if (explicitPage && ctx.projectsShell && parseProjectPageLink('#' + hash)) return;
    effects.push({ kind: 'app', action: { type: 'SET_SELECTED_REPO', id: repoId } });

    if (parts[2] === 'panel') {
        const route = parseWorkResourceRoute('#' + hash);
        if (route) {
            effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: resolveChatSubTab() } });
            effects.push({ kind: 'app', action: { type: 'RECORD_REPO_ROUTE_SUFFIX', repoId, suffix: '/' + parts.slice(2).join('/') } });
            effects.push({ kind: 'panel', route, chatId: ctx.queueState.selectedTaskIdByRepo?.[repoId] ?? null });
        } else effects.push({ kind: 'navigate', hash: '#repos/' + parts[1] + '/activity', mode: 'replace' });
        return;
    }
    if (parts[2] === 'work-items' || parts[2] === 'pull-requests') {
        effects.push({ kind: 'navigate', hash: '#repos/' + parts[1] + '/activity', mode: 'replace' });
        return;
    }
    // The Workflows/Templates tab and workflow run pages were removed; their old
    // links land on the workspace's chat tab.
    if (parts[2] === 'workflows' || parts[2] === 'templates' || parts[2] === 'workflow'
        || (parts[2] === 'settings' && parts[3] === 'run-script-template')) {
        effects.push({ kind: 'navigate', hash: '#repos/' + parts[1] + '/' + resolveChatSubTab(), mode: 'replace' });
        return;
    }
    // Old Plans tab links carried a task id: keep it, on the chat tab.
    if (parts[2] === 'tasks') {
        effects.push({ kind: 'navigate', hash: ['#repos', parts[1], resolveChatSubTab(), ...parts.slice(3)].join('/'), mode: 'replace' });
        return;
    }
    // A repo or group has no Notes, Settings, Git or Terminal page: they are right-panel pages. A link opens its page
    // beside the current chat; a remembered route only returns to the workspace.
    if (!isVirtualWorkspaceId(repoId) && isWorkspacePanelOnlySegment(parts[2], parts[3])) {
        const address = explicitPage ? panelPageAddress(parts.slice(2)) : null;
        // The Git list is part of the workspace, which an open chat hides on a phone.
        const chatId = address && isGitList(address) ? null : ctx.queueState.selectedTaskIdByRepo?.[repoId] ?? null;
        if (address?.kind === 'settings') {
            effects.push({ kind: 'app', action: { type: 'SET_SETTINGS_SECTION', section: routeSettingsSection(parts) } });
        }
        if (address) effects.push({ kind: 'panelPage', selectionId: repoId, address, chatId });
        effects.push({
            kind: 'navigate', mode: 'replace',
            hash: '#repos/' + parts[1] + '/' + resolveChatSubTab() + (chatId ? '/' + encodeSegment(chatId) : ''),
        });
        return;
    }
    if (
        parts.length >= 3 &&
        parts[2] !== 'copilot' &&
        parts[2] !== 'info' &&
        !(parts[2] === 'settings' && parts[3] === 'display')
    ) {
        effects.push({ kind: 'app', action: { type: 'RECORD_REPO_ROUTE_SUFFIX', repoId, suffix: '/' + parts.slice(2).join('/') } });
    }
    if (parts.length >= 3 && VALID_REPO_SUB_TABS.has(parts[2])) {
        // Explorer addresses the panel while chats stay visible. (A non-virtual `git` segment never reaches here: the
        // redirect above already sent it to the workspace's chat tab, since Git is panel-owned for every workspace
        // except My Work / My Life, which keep it as a real page.) Schedule routes (#repos/{id}/schedules/...) live in
        // the chat-list "Scheduled" slide + main pane.
        if (parts[2] === 'explorer' || parts[2] === 'schedules') {
            effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: resolveChatSubTab() } });
        } else {
            effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: parts[2] as RepoSubTab } });
        }
    }
    // Schedule deep-link handling: #repos/{id}/schedules/{scheduleId}. `/schedules/new` is the create route — it
    // carries no selected id, so treat it like the bare list route here.
    if (parts[2] === 'schedules' && parts[3] && parts[3] !== 'new') {
        effects.push({ kind: 'app', action: { type: 'SET_SELECTED_SCHEDULE', id: decodeSegment(parts[3]) } });
    } else if (parts[2] === 'schedules') {
        effects.push({ kind: 'app', action: { type: 'SET_SELECTED_SCHEDULE', id: null } });
    }
    // Chats / activity deep-link handling — select task when ID present. Both URL segments are aliases for the chat
    // surface (canonical key differs by layout mode). Parent-run sub-segments are owned by RepoChatTab detail panes.
    if ((parts[2] === 'chats' || parts[2] === 'activity') && parts[3] === 'member' && isRepoGroupWorkspaceId(repoId)) {
        // Member selection belongs to the group view, never the group's queue.
        // Reserve incomplete member links too, so "member" cannot become a task id.
        effects.push({ kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: null, repoId } });
    } else if ((parts[2] === 'chats' || parts[2] === 'activity') && parts[3] && parts[3] !== 'ralph') {
        effects.push({ kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: decodeSegment(parts[3]), repoId } });
    } else if (parts[2] === 'chats' || parts[2] === 'activity') {
        effects.push({ kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: null, repoId } });
    }
    // Git for My Work / My Life is a real, page-level tab (`NotesGitTab`); it has no commit/file deep link of its
    // own, so `SET_REPO_SUB_TAB` above is the whole story. Every other workspace's Git detail is panel-owned and
    // addressed by the panel's own `coc://git` page tab, not this hash.
    if (parts[2] === 'explorer' && parts[3]) {
        effects.push({ kind: 'app', action: { type: 'SET_EXPLORER_PATH', path: decodeSegment(parts.slice(3).join('/')) } });
    } else if (parts[2] === 'explorer') {
        effects.push({ kind: 'app', action: { type: 'SET_EXPLORER_PATH', path: null } });
    }
    // Notes deep-link: #repos/{id}/notes/{path/segments}
    if (parts[2] === 'notes' && parts[3]) {
        effects.push({ kind: 'app', action: { type: 'SET_SELECTED_NOTE_PATH', notePath: decodePath(parts.slice(3)) } });
    } else if (parts[2] === 'notes') {
        effects.push({ kind: 'app', action: { type: 'SET_SELECTED_NOTE_PATH', notePath: null } });
    }
    // Settings section deep-link: #repos/{id}/settings/{section}
    if (parts[2] === 'settings') {
        if (parts[3] === 'display') {
            effects.push({ kind: 'app', action: { type: 'SET_ADMIN_SUB_TAB', tab: 'settings' } });
            effects.push({ kind: 'navigate', hash: '#admin/settings', mode: 'replace' });
            return;
        }
        effects.push({ kind: 'app', action: { type: 'SET_SETTINGS_SECTION', section: parseSettingsSection('#' + hash) } });
    }
    // Backward compat: redirect old #repos/{id}/copilot/{section} → settings
    if (parts[2] === 'copilot') {
        const section = parts[3] && VALID_SETTINGS_SECTIONS.has(parts[3]) ? parts[3] : 'mcp';
        effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: 'settings' } });
        effects.push({ kind: 'app', action: { type: 'SET_SETTINGS_SECTION', section: section as SettingsSection } });
        effects.push({ kind: 'navigate', hash: '#repos/' + parts[1] + '/settings/' + section, mode: 'replace' });
        return;
    }
    // Backward compat: redirect old #repos/{id}/info → settings/info
    if (parts[2] === 'info') {
        effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: 'settings' } });
        effects.push({ kind: 'app', action: { type: 'SET_SETTINGS_SECTION', section: 'info' } });
        effects.push({ kind: 'navigate', hash: '#repos/' + parts[1] + '/settings/info', mode: 'replace' });
        return;
    }
}

/**
 * Convert one `location.hash` value into an ordered list of typed effects.
 *
 * This is the single route-resolution contract: every legacy redirect, stale-selection clear, and state dispatch that
 * used to live inside the router's imperative `handleHash` is expressed here as a `RouteEffect`, in the exact order
 * it previously ran. Pure and context-injected, so it is unit-testable without a mounted router.
 */
export function resolveDashboardRoute(rawHash: string, ctx: RouteContext): RouteResolution {
    const effects: RouteEffect[] = [];
    if (rawHash === '#chat-references' || rawHash.startsWith('#chat-references/')) {
        return { effects, chatReference: parseDashboardChatReference(rawHash) };
    }
    if (hasInvalidHashPath(rawHash)) {
        const owner = invalidExplorerOwner(rawHash);
        if (owner !== null && !isRepoGroupWorkspaceId(owner)) {
            effects.push({ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } });
            effects.push({ kind: 'app', action: { type: 'SET_SELECTED_REPO', id: owner } });
            effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: resolveChatSubTab() } });
        }
        return { effects };
    }
    // Strip any `?query` before parsing the path — it's metadata for components
    // (which read it from location.hash directly), never part of the routed path.
    const hash = stripHash(rawHash).split('?')[0];

    const processLink = parseProcessLink(rawHash);
    if (processLink) {
        const processId = processLink.processId;
        // A link that names a server is never matched against the lists loaded from this page's own server.
        const repoId = processLink.serverIdentity ? null : findRepoIdForProcessDeepLink(ctx.queueState, processId,
            // A `#/session/<id>` link inside a chat means the chat's own repo; `#process/<id>` has no repo to assume.
            rawHash.startsWith('#/') ? ctx.selectedRepoId : null);
        effects.push({ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } });
        if (!repoId) return { effects, processLink: rawHash };
        const chatTab = resolveChatSubTab();
        effects.push({ kind: 'app', action: { type: 'SET_SELECTED_REPO', id: repoId } });
        effects.push({ kind: 'app', action: { type: 'SET_REPO_SUB_TAB', tab: chatTab } });
        effects.push({ kind: 'queue', action: { type: 'SELECT_QUEUE_TASK', id: processId, repoId } });
        effects.push({ kind: 'navigate', hash: repoHashBase(repoId) + '/' + chatTab + '/' + encodeSegment(processId), mode: 'replaceState' });
        return { effects };
    }

    const tab = tabFromHash('#' + hash);
    if (tab) {
        effects.push({ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab } });
    } else if (!hash) {
        effects.push({ kind: 'app', action: { type: 'SET_ACTIVE_TAB', tab: 'repos' } });
        return { effects };
    }

    if (tab === 'repos') {
        resolveReposRoute(hash, ctx, effects);
    }

    // Parse skills sub-tab deep links: #skills/:subTab
    if (tab === 'skills') {
        const parts = hash.split('/');
        if (parts.length >= 2 && (parts[1] === 'installed' || parts[1] === 'gallery' || parts[1] === 'config')) {
            effects.push({ kind: 'app', action: { type: 'SET_SKILLS_SUB_TAB', tab: parts[1] as SkillsSubTab } });
        }
        // Backward compat: redirect old #skills/bundled → #skills/gallery
        if (parts.length >= 2 && parts[1] === 'bundled') {
            effects.push({ kind: 'app', action: { type: 'SET_SKILLS_SUB_TAB', tab: 'gallery' } });
            effects.push({ kind: 'navigate', hash: '#skills/gallery', mode: 'replace' });
            return { effects };
        }
    }

    // Parse admin sub-tab deep links: #admin/:subTab
    if (tab === 'admin') {
        const subTab = parseAdminSubTab('#' + hash);
        effects.push({ kind: 'app', action: { type: 'SET_ADMIN_SUB_TAB', tab: subTab ?? 'settings' } });
    }

    return { effects };
}

/**
 * Apply resolved route effects in order: state dispatches go to the app/queue reducers; navigations canonicalize the
 * URL. `replace` always runs (legacy redirects); `replaceState` runs only when the hash actually changes.
 */
export function applyRouteEffects(
    effects: RouteEffect[],
    handlers: {
        dispatch: (action: AppAction) => void;
        queueDispatch: (action: QueueAction) => void;
    },
): void {
    for (const effect of effects) {
        switch (effect.kind) {
            case 'panel':
                openWorkResourceRoute(effect.route, effect.chatId);
                break;
            case 'panelPage': {
                const { kind, ...options } = effect.address;
                const owner = panelOwnerForSelection(effect.selectionId, effect.chatId);
                if (isGitList(effect.address)) {
                    showMobileGitList(owner.workspaceId);
                    if (window.matchMedia?.(MOBILE_QUERY).matches) setWorkspaceDockOpen(owner.workspaceId, false);
                } else openPanelWorkspaceResource(kind, owner, options);
                break;
            }
            case 'app':
                handlers.dispatch(effect.action);
                break;
            case 'queue':
                handlers.queueDispatch(effect.action);
                break;
            case 'navigate':
                if (effect.mode === 'replace') {
                    location.replace(effect.hash);
                } else if (location.hash !== effect.hash) {
                    window.history.replaceState(null, '', effect.hash);
                }
                break;
        }
    }
}
