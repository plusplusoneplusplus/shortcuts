/**
 * Pure read model for the MCP servers panel.
 *
 * All list-level derivation — status dots, source pills, descriptions, per-row tool-count labels, the filter/search
 * predicate, and the toolbar counts — lives here as framework-free functions so it can be unit-tested without
 * rendering the panel. `buildMcpServerListModel` assembles the whole view model in one call from the raw config plus
 * the controller's async caches.
 *
 * These helpers only ever read list-level fields (`McpServerEntry`). Detail-only metadata (env key names, raw JSON,
 * args) is deliberately kept out so the list read model can never depend on the secrets-exposing detail response.
 */

import type { McpServerAuthStatus, McpServerToolsResult } from '@plusplusoneplusplus/coc-shared/coc';
import { isMcpToolEnabled, type EnabledMcpToolsMap } from './mcpToolsAllowList';
import { tr } from '../../../i18n';

export type DiscoveryState = 'idle' | 'loading' | 'loaded' | 'error';

export type McpServerSource = 'global' | 'workspace' | 'member';

/** A repo-group member referenced by a server row. */
export type McpMemberRef = { workspaceId: string; name?: string };

export type McpServerEntry = {
    name: string;
    type: string;
    url?: string;
    command?: string;
    source?: McpServerSource;
    effective?: boolean;
    overriddenBy?: McpServerSource;
    /** Derived status from the server response. */
    status?: ServerStatus;
    /** Auth state for remote servers (absent on stdio). */
    authStatus?: McpServerAuthStatus;
    /** Token expiry (epoch seconds), when known. */
    authExpiresAt?: number;
    /** User-provided description from config file. */
    description?: string;
    /** Defining member repo (repo groups, `member` source only). */
    member?: McpMemberRef;
    /** Other members whose identical definition was folded into this row. */
    sharedWith?: McpMemberRef[];
    /** Members whose distinct same-name definition lost (first in project order wins). */
    conflicts?: McpMemberRef[];
};

export type McpServerSourceSection = {
    configPath: string;
    fileExists: boolean;
    success: boolean;
    error?: string;
    servers: McpServerEntry[];
};

export type McpMemberSourceSection = McpServerSourceSection & McpMemberRef & {
    stale?: boolean;
    staleReason?: 'workspace-removed' | 'path-missing';
    disabledByMember: string[];
};

export type McpServerSources = {
    global: McpServerSourceSection;
    workspace: McpServerSourceSection;
    /** Repo groups only: member sources in group order. */
    members?: McpMemberSourceSection[];
    /** Repo groups only: membership could not be read. */
    membersError?: string;
};

export type FilterTab = 'all' | 'active' | 'auth' | 'disabled';

export type InspectorTab = 'overview' | 'tools' | 'configuration' | 'source' | 'activity';

export type ServerStatus = 'ok' | 'auth' | 'off' | 'err' | 'unknown';

/**
 * Local state for a server's OAuth flow. Stored only in the panel — server-side state lives in the McpOauthManager
 * and is read with ExtensionService.GetMcpAuthRequest.
 */
export type McpAuthFlowState =
    | { phase: 'starting' }
    | { phase: 'authorizing'; requestId: string; authorizationUrl?: string }
    | { phase: 'completed'; requestId: string }
    | { phase: 'failed'; requestId: string; error: string };

export function isAuthenticationError(result: McpServerToolsResult | undefined): boolean {
    if (result?.status !== 'error') return false;
    if (result.errorKind) return result.errorKind === 'auth';
    const message = result.error?.toLowerCase() ?? '';
    return message.includes('oauth')
        || message.includes('authentication')
        || message.includes('unauthorized')
        || message.includes('credential')
        || message.includes('token')
        || /\b401\b/.test(message);
}

export function getServerStatus(
    server: McpServerEntry,
    isEnabled: boolean,
    discoveryResult?: McpServerToolsResult,
): ServerStatus {
    if (!isEnabled || discoveryResult?.errorKind === 'disabled') return 'off';
    if (discoveryResult?.status === 'ok') return 'ok';
    if (discoveryResult?.status === 'error') {
        return isRemote(server) && isAuthenticationError(discoveryResult) ? 'auth' : 'err';
    }
    if (server.status) return server.status;
    if (isRemote(server)) return needsAuth(server) ? 'auth' : 'unknown';
    return 'ok';
}

export function needsAuth(server: McpServerEntry): boolean {
    if (server.type !== 'http' && server.type !== 'sse') return false;
    return server.authStatus === 'required' || server.authStatus === 'expired';
}

export function isRemote(server: McpServerEntry): boolean {
    return server.type === 'http' || server.type === 'sse';
}

export function getServerDescription(server: McpServerEntry, isEnabled: boolean): string {
    const base = server.description || server.url || server.command || '';
    if (!isEnabled) return tr('skills.disabledBase', { base: base.toLowerCase() });
    return base;
}

export function getTransportPillClass(type: string): string {
    if (type === 'stdio') return 'accent';
    if (type === 'http' || type === 'sse') return 'done';
    return '';
}

export function memberLabel(member: McpMemberRef): string {
    return member.name || member.workspaceId;
}

/** Full provenance sentence for a row (pill tooltip and accessible label). */
export function describeServerSource(server: McpServerEntry, groupMode = false): string {
    if (server.source === 'member' && server.member) {
        const parts = [tr('skills.definedInMemberRepoMember', { member: memberLabel(server.member) })];
        if (server.sharedWith?.length) {
            parts.push(tr('skills.sameDefinitionInMemberLabel', { memberLabel: server.sharedWith.map(memberLabel).join(', ') }));
        }
        if (server.conflicts?.length) {
            parts.push(tr('skills.differentDefinitionInMemberLabelIsNot', { memberLabel: server.conflicts.map(memberLabel).join(', ') }));
        }
        return parts.join(' ');
    }
    if (server.source === 'workspace') return groupMode ? tr('skills.definedInTheProjectsOwnConfig') : tr('skills.definedInRepoConfig');
    if (server.source === 'global') return tr('skills.definedInGlobalConfig');
    return tr('skills.definedInRepoConfig');
}

export function getSourcePillInfo(server: McpServerEntry, groupMode = false): { label: string; cls: string } {
    if (server.source === 'member' && server.member) {
        const shared = server.sharedWith?.length ? ` +${server.sharedWith.length}` : '';
        return server.conflicts?.length
            ? { label: tr('skills.memberSharedConflict', { member: memberLabel(server.member), shared }), cls: 'warn' }
            : { label: `${memberLabel(server.member)}${shared}`, cls: 'muted' };
    }
    if (server.overriddenBy === 'workspace' || server.source === 'workspace') {
        if (server.overriddenBy === 'workspace') return { label: tr('skills.userOverride'), cls: 'warn' };
        return { label: groupMode ? tr('skills.projectConfig2') : tr('skills.repoConfig2'), cls: 'muted' };
    }
    if (server.source === 'global') return { label: tr('skills.global'), cls: 'muted' };
    return { label: tr('skills.repoConfig2'), cls: 'muted' };
}

/** Whether a server's inline "Authenticate" pill should be shown. */
export function shouldShowAuthButton(
    server: McpServerEntry,
    isEnabled: boolean,
    flow: McpAuthFlowState | undefined,
): boolean {
    return isRemote(server) && isEnabled && (!flow || flow.phase !== 'completed');
}

/**
 * Row-level tool count label, e.g. "12", "8/12", "…", "!", or "—".
 *
 * Before discovery resolves the label is "…" while loading and "—" once discovery has settled without a result.
 */
export function getToolCountLabel(input: {
    enabled: boolean;
    effective: boolean;
    result: McpServerToolsResult | undefined;
    discoveryState: DiscoveryState;
    allowEntry: string[] | undefined;
}): { text: string; title?: string } {
    const { enabled, effective, result, discoveryState, allowEntry } = input;
    if (!enabled || !effective) return { text: '—' };
    if (!result) {
        return discoveryState === 'loading' || discoveryState === 'idle'
            ? { text: '…' }
            : { text: '—' };
    }
    if (result.status === 'error') return { text: '!', title: result.error };
    const total = result.tools.length;
    const enabledCount = result.tools.filter(t => isMcpToolEnabled(allowEntry, t.name)).length;
    return {
        text: enabledCount === total ? String(total) : `${enabledCount}/${total}`,
        title: tr('skills.enabledCountOfTotalToolsEnabled', { enabledCount, total }),
    };
}

export interface McpServerCounts {
    all: number;
    active: number;
    auth: number;
    disabled: number;
}

/** Toolbar filter counts, computed over the full (unfiltered) server list. */
export function computeServerCounts(
    servers: McpServerEntry[],
    isEnabled: (name: string) => boolean,
    discovery: Record<string, McpServerToolsResult> = {},
): McpServerCounts {
    const active = servers.filter(s =>
        isEnabled(s.name)
        && s.effective !== false
        && getServerStatus(s, true, discovery[s.name]) === 'ok'
    ).length;
    const auth = servers.filter(s =>
        getServerStatus(s, isEnabled(s.name), discovery[s.name]) === 'auth'
    ).length;
    const disabled = servers.filter(s => !isEnabled(s.name) || s.effective === false).length;
    return { all: servers.length, active, auth, disabled };
}

/** Apply the active filter tab + search query to the server list. */
export function filterServers(
    servers: McpServerEntry[],
    opts: {
        filterTab: FilterTab;
        searchQuery: string;
        isEnabled: (name: string) => boolean;
        discovery?: Record<string, McpServerToolsResult>;
    },
): McpServerEntry[] {
    const { filterTab, searchQuery, isEnabled, discovery = {} } = opts;
    let list = servers;

    if (filterTab === 'active') {
        list = list.filter(s =>
            isEnabled(s.name)
            && s.effective !== false
            && getServerStatus(s, true, discovery[s.name]) === 'ok'
        );
    } else if (filterTab === 'auth') {
        list = list.filter(s =>
            getServerStatus(s, isEnabled(s.name), discovery[s.name]) === 'auth'
        );
    } else if (filterTab === 'disabled') {
        list = list.filter(s => !isEnabled(s.name) || s.effective === false);
    }

    const q = searchQuery.trim().toLowerCase();
    if (q) {
        list = list.filter(s =>
            s.name.toLowerCase().includes(q) ||
            (s.description ?? '').toLowerCase().includes(q),
        );
    }

    return list;
}

export interface McpServerRowModel {
    server: McpServerEntry;
    enabled: boolean;
    isOverridden: boolean;
    status: ServerStatus;
    description: string;
    transportCls: string;
    sourcePill: { label: string; cls: string; title: string };
    toolCount: { text: string; title?: string };
    flow: McpAuthFlowState | undefined;
    showAuthBtn: boolean;
}

export interface McpServerListModelInput {
    servers: McpServerEntry[];
    isEnabled: (name: string) => boolean;
    filterTab: FilterTab;
    searchQuery: string;
    discovery: Record<string, McpServerToolsResult>;
    discoveryState: DiscoveryState;
    toolsAllowList: EnabledMcpToolsMap;
    authFlow: Record<string, McpAuthFlowState>;
    /** Repo-group page: label the project's own config and member sources. */
    groupMode?: boolean;
}

export interface McpServerListModel {
    counts: McpServerCounts;
    rows: McpServerRowModel[];
}

/**
 * Build the complete list view model: toolbar counts (over all servers) plus a
 * fully-derived row for each server passing the current filter/search.
 */
export function buildMcpServerListModel(input: McpServerListModelInput): McpServerListModel {
    const { servers, isEnabled, filterTab, searchQuery, discovery, discoveryState, toolsAllowList, authFlow, groupMode } = input;

    const counts = computeServerCounts(servers, isEnabled, discovery);
    const filtered = filterServers(servers, { filterTab, searchQuery, isEnabled, discovery });

    const rows: McpServerRowModel[] = filtered.map(server => {
        const enabled = isEnabled(server.name);
        const isOverridden = server.effective === false;
        const flow = authFlow[server.name];
        return {
            server,
            enabled,
            isOverridden,
            status: getServerStatus(server, enabled, discovery[server.name]),
            description: getServerDescription(server, enabled),
            transportCls: getTransportPillClass(server.type),
            sourcePill: { ...getSourcePillInfo(server, groupMode), title: describeServerSource(server, groupMode) },
            toolCount: getToolCountLabel({
                enabled,
                effective: server.effective !== false,
                result: discovery[server.name],
                discoveryState,
                allowEntry: toolsAllowList[server.name],
            }),
            flow,
            showAuthBtn: shouldShowAuthButton(server, enabled, flow),
        };
    });

    return { counts, rows };
}
