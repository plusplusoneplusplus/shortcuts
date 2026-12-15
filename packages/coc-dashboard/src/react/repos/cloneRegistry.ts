/**
 * Per-workspace clone→baseUrl LOOKUP registry (AC-07).
 *
 * AC-03 gives React code `useCocClient(ref)` / `useCloneWsUrl(ref)`, which resolve
 * a clone's remote `baseUrl` from the live ReposContext. But plain (non-React)
 * services — `explorerApi`, `notesApi`, schedules/work-item/PR call sites — only
 * receive a bare `workspaceId` and call `getSpaCocClient()` directly; they have no
 * access to React context. This module is the seam for them.
 *
 * It holds module-level clone routing maps covering REMOTE workspaces only.
 * AC-01's `aggregateRemoteWorkspaces` populates them every refresh (so the
 * registry tracks devtunnel port reassignment). Services resolve the right client
 * via `getCocClientForWorkspace(workspaceIdOrCloneKey)`.
 *
 * Crucially this is a per-clone LOOKUP, not a broad global baseUrl override:
 *   • A LOCAL workspace id is absent from the map → `lookupCloneBaseUrl` returns
 *     `undefined` → `getCocClientFor(undefined)` → the EXISTING default
 *     `getSpaCocClient()` singleton. Local clones are byte-for-byte unchanged.
 *   • A REMOTE clone key resolves to its server's effectiveUrl → a cached
 *     CocClient pinned to that origin. A unique remote workspace id also resolves
 *     directly. If legacy/cached remote rows collide on workspace id, the active
 *     clone key disambiguates bare workspace-id calls from selected repo tabs.
 *
 * The repos-list / git-info AGGREGATION itself is never rerouted through here —
 * it keeps using the default client (AC-01 owns its own self-contained remote
 * fetch). This registry only serves per-clone, workspace-scoped tab data.
 */

import type { CocClient } from '../api/coc-client';
import { getCocClientFor, getSpaCocClient, toSpaCocRequestOptions, translateSpaCocClientError } from '../api/cocClient';
import { cloneWsUrl } from '../api/wsUrl';
import { getApiBase } from '../utils/config';
import { buildRemoteCloneKey, parseRemoteCloneKey } from './cloneIdentity';

/** cloneKey → remote baseUrl. Remote workspaces only; local ids are absent. */
const cloneBaseUrlByKey = new Map<string, string>();
/** workspaceId → cloneKeys. Multiple keys mean a legacy/cached collision exists. */
const cloneKeysByWorkspace = new Map<string, Set<string>>();
let activeCloneKey: string | null = null;
let activeLocalWorkspaceId: string | null = null;
/**
 * Ids of the workspaces THIS server owns (local repos, groups, virtual ids).
 * Project ids are name slugs (`group-coc`), so a remote server can own the same
 * id. A bare id that is also local resolves local unless the open view selected
 * that remote clone: a bare id never silently routes a local project's reads to
 * a remote server.
 */
const localWorkspaceIds = new Set<string>();
/**
 * The project the Projects look has open (its hash selection id). That look
 * routes from the hash and never sets `selectedRepoId`, so ReposContext's
 * `setActiveCloneForRouting` never sees it; this is its own route hint.
 */
let shellRemoteCloneKey: string | null = null;
let shellLocalWorkspaceId: string | null = null;

interface CloneRouteSubscription {
    ref: string | CloneRegistryLookup | null | undefined;
    routeKey: string;
    listener: (baseUrl: string | undefined) => void;
}

const routeSubscriptions = new Set<CloneRouteSubscription>();

/** A minimal remote-workspace shape: just the routing essentials. */
export interface CloneRegistryEntry {
    workspaceId: string;
    baseUrl: string;
    serverId?: string;
    cloneKey?: string;
}

export interface CloneRegistryLookup {
    workspaceId?: string | null;
    serverId?: string | null;
    cloneKey?: string | null;
}

export type CloneRouteResolution =
    | { kind: 'local' }
    | { kind: 'remote'; baseUrl: string }
    | { kind: 'unresolved-remote' };

function getEntryKey(entry: CloneRegistryEntry): string | null {
    if (entry.cloneKey && parseRemoteCloneKey(entry.cloneKey)) return entry.cloneKey;
    if (entry.serverId) return buildRemoteCloneKey(entry.serverId, entry.workspaceId);
    return entry.workspaceId || null;
}

/**
 * Replace the registry's remote entries with `entries` (remote workspaces only).
 *
 * A full replace — not a merge — so a server that drops a workspace (or goes
 * away entirely) stops resolving to a stale baseUrl. Called by AC-01's
 * aggregation on every repo refresh, so the map always mirrors the current set
 * of reachable/cached remote clones (and follows devtunnel port reassignment).
 */
export function registerCloneBaseUrls(entries: Iterable<CloneRegistryEntry>): void {
    cloneBaseUrlByKey.clear();
    cloneKeysByWorkspace.clear();
    for (const entry of entries) {
        const { workspaceId, baseUrl } = entry;
        const key = getEntryKey(entry);
        if (workspaceId && baseUrl && key) {
            cloneBaseUrlByKey.set(key, baseUrl);
            const keys = cloneKeysByWorkspace.get(workspaceId) ?? new Set<string>();
            keys.add(key);
            cloneKeysByWorkspace.set(workspaceId, keys);
        }
    }
    if (activeCloneKey && !cloneBaseUrlByKey.has(activeCloneKey)) {
        activeCloneKey = null;
    }
    notifyCloneRouteSubscriptions();
}

/**
 * Record the ids the local server owns (full replace). ReposContext calls this
 * with every refresh of the local workspace list.
 */
export function registerLocalWorkspaceIds(ids: Iterable<string>): void {
    localWorkspaceIds.clear();
    for (const id of ids) if (id) localWorkspaceIds.add(id);
    notifyCloneRouteSubscriptions();
}

/**
 * Route hint from the Projects look: the open project's selection id (a remote
 * clone key, or a bare local id), or null when no project is open.
 */
export function setProjectRouteForRouting(selectionId: string | null | undefined): void {
    const parsed = parseRemoteCloneKey(selectionId);
    const remoteKey = parsed ? buildRemoteCloneKey(parsed.serverId, parsed.workspaceId) : null;
    const localId = parsed ? null : selectionId ?? null;
    if (remoteKey === shellRemoteCloneKey && localId === shellLocalWorkspaceId) return;
    shellRemoteCloneKey = remoteKey;
    shellLocalWorkspaceId = localId;
    notifyCloneRouteSubscriptions();
}

/**
 * How a BARE workspace id routes: an explicit local selection, the selected
 * remote clone among its keys, else local when this server owns the id, else
 * its only remote clone. `undefined` = ambiguous between several remotes.
 */
function resolveBareWorkspaceId(id: string): { kind: 'local' } | { kind: 'remote'; key: string } | undefined {
    const keys = cloneKeysByWorkspace.get(id);
    // The Projects look's open project wins: it is what is on screen.
    if (shellLocalWorkspaceId === id) return { kind: 'local' };
    if (shellRemoteCloneKey && keys?.has(shellRemoteCloneKey)) return { kind: 'remote', key: shellRemoteCloneKey };
    if (activeLocalWorkspaceId === id) return { kind: 'local' };
    if (!keys || keys.size === 0) return { kind: 'local' };
    if (activeCloneKey && keys.has(activeCloneKey)) return { kind: 'remote', key: activeCloneKey };
    if (localWorkspaceIds.has(id)) return { kind: 'local' };
    if (keys.size === 1) return { kind: 'remote', key: [...keys][0] };
    return undefined;
}

/**
 * The dashboard selection id (`remote:<server>:<workspace>` for a repo on a
 * connected server, else the bare id) that a bare workspace id routes to, so a
 * link built from it opens the same repo the component's own reads go to.
 */
export function selectionIdForWorkspace(workspaceId: string): string {
    if (parseRemoteCloneKey(workspaceId)) return workspaceId;
    const route = resolveBareWorkspaceId(workspaceId);
    return route?.kind === 'remote' ? route.key : workspaceId;
}

export function setActiveCloneForRouting(selectionId: string | null | undefined): void {
    const parsed = parseRemoteCloneKey(selectionId);
    activeCloneKey = parsed ? buildRemoteCloneKey(parsed.serverId, parsed.workspaceId) : null;
    activeLocalWorkspaceId = parsed ? null : selectionId ?? null;
    notifyCloneRouteSubscriptions();
}

/**
 * Bind a bare workspace id to the clone hosted at an exact base URL.
 *
 * Repo-group results carry member ids from the group's owning server. When the
 * same id exists elsewhere, this establishes the owner context before any
 * workspace-scoped read. False means no exact remote route is registered, so a
 * caller must not fall through to the local client.
 */
function workspaceRouteKeyForBaseUrl(workspaceId: string, baseUrl: string): string | undefined {
    const keys = cloneKeysByWorkspace.get(workspaceId);
    return keys && [...keys].find(candidate => cloneBaseUrlByKey.get(candidate) === baseUrl);
}

export function hasWorkspaceRouteForBaseUrl(workspaceId: string, baseUrl: string): boolean {
    return workspaceRouteKeyForBaseUrl(workspaceId, baseUrl) !== undefined;
}

export function activateWorkspaceRouteForBaseUrl(workspaceId: string, baseUrl: string): boolean {
    const key = workspaceRouteKeyForBaseUrl(workspaceId, baseUrl);
    if (!key) return false;
    activeCloneKey = key;
    notifyCloneRouteSubscriptions();
    return true;
}

/**
 * The base URL of a connected server, from any workspace the registry holds for
 * it. A workspace the registry lacks (a sandbox's hidden one) still lives on the
 * server its clone key names, so that key routes there and never to this machine.
 */
export function lookupServerBaseUrl(serverId: string): string | undefined {
    for (const [key, baseUrl] of cloneBaseUrlByKey) {
        if (parseRemoteCloneKey(key)?.serverId === serverId) return baseUrl;
    }
    return undefined;
}

/**
 * Look up a workspace's remote `baseUrl`, or `undefined` when it is a LOCAL
 * workspace (or unknown). Local/unknown ids deliberately resolve to `undefined`
 * so downstream `getCocClientFor(undefined)` returns the default local client.
 */
export function lookupCloneBaseUrl(ref: string | CloneRegistryLookup | null | undefined): string | undefined {
    if (!ref) return undefined;
    if (typeof ref === 'object') {
        if (ref.cloneKey && cloneBaseUrlByKey.has(ref.cloneKey)) {
            return cloneBaseUrlByKey.get(ref.cloneKey);
        }
        if (ref.serverId && ref.workspaceId) {
            return cloneBaseUrlByKey.get(buildRemoteCloneKey(ref.serverId, ref.workspaceId)) ?? lookupServerBaseUrl(ref.serverId);
        }
        return ref.workspaceId ? lookupCloneBaseUrl(ref.workspaceId) : undefined;
    }

    if (cloneBaseUrlByKey.has(ref)) {
        return cloneBaseUrlByKey.get(ref);
    }
    const parsed = parseRemoteCloneKey(ref);
    if (parsed) {
        return cloneBaseUrlByKey.get(buildRemoteCloneKey(parsed.serverId, parsed.workspaceId)) ?? lookupServerBaseUrl(parsed.serverId);
    }
    const route = resolveBareWorkspaceId(ref);
    return route?.kind === 'remote' ? cloneBaseUrlByKey.get(route.key) : undefined;
}

/**
 * Resolve whether a routing target is local, remote, or a remote target whose
 * endpoint is not currently registered. Unlike lookupCloneBaseUrl, this keeps a
 * clone-qualified remote selection from being mistaken for a local workspace.
 */
export function resolveCloneRoute(
    ref: string | CloneRegistryLookup | null | undefined,
): CloneRouteResolution {
    const baseUrl = lookupCloneBaseUrl(ref);
    if (baseUrl) return { kind: 'remote', baseUrl };
    if (!ref) return { kind: 'local' };

    if (typeof ref === 'string') {
        if (parseRemoteCloneKey(ref)) return { kind: 'unresolved-remote' };
        return resolveBareWorkspaceId(ref)?.kind === 'local' ? { kind: 'local' } : { kind: 'unresolved-remote' };
    }

    if (
        (ref.cloneKey && parseRemoteCloneKey(ref.cloneKey))
        || (ref.serverId && ref.workspaceId)
    ) {
        return { kind: 'unresolved-remote' };
    }
    return ref.workspaceId ? resolveCloneRoute(ref.workspaceId) : { kind: 'local' };
}

function cloneRouteKey(ref: string | CloneRegistryLookup | null | undefined): string {
    const route = resolveCloneRoute(ref);
    if (route.kind === 'remote') return `remote:${route.baseUrl}`;
    return route.kind;
}

/**
 * Observe the resolved endpoint for one concrete clone reference.
 *
 * Language sockets are long-lived, unlike REST calls that resolve on every
 * request. A DevTunnel port can be reassigned while a document is open, and a
 * selected remote clone can become routable after the component first mounts.
 * Subscribers use this signal to replace their socket instead of retaining the
 * origin that happened to resolve at construction time.
 */
export function subscribeCloneBaseUrl(
    ref: string | CloneRegistryLookup | null | undefined,
    listener: (baseUrl: string | undefined) => void,
): () => void {
    const subscription: CloneRouteSubscription = {
        ref,
        routeKey: cloneRouteKey(ref),
        listener,
    };
    routeSubscriptions.add(subscription);
    return () => {
        routeSubscriptions.delete(subscription);
    };
}

function notifyCloneRouteSubscriptions(): void {
    for (const subscription of [...routeSubscriptions]) {
        const route = resolveCloneRoute(subscription.ref);
        const routeKey = route.kind === 'remote' ? `remote:${route.baseUrl}` : route.kind;
        if (routeKey === subscription.routeKey) {
            continue;
        }
        subscription.routeKey = routeKey;
        subscription.listener(route.kind === 'remote' ? route.baseUrl : undefined);
    }
}

/**
 * Resolve the CocClient for a workspace id: the remote-routed client for a remote
 * clone, else the default page-origin client. The single entry point services use
 * in place of `getSpaCocClient()` so their workspace-scoped calls follow the clone.
 */
export function getCocClientForWorkspace(workspaceId: string | null | undefined): CocClient {
    const baseUrl = lookupCloneBaseUrl(workspaceId);
    // Local clone: call getSpaCocClient() directly (not getCocClientFor(undefined))
    // so this is identical to the pre-AC-07 code path — byte-for-byte unchanged.
    return baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient();
}

/**
 * Fetch a RELATIVE API `url` (e.g. `/workspaces/ws-x/git/changes/...`) against a
 * workspace's clone — the non-hook seam for the git diff-viewing layer, whose
 * `DiffSource` factories build a bare path string and then need to fetch it.
 *
 *   • Local clone  → the default client: `'' + getApiBase() + url`. This is the
 *     EXACT path `fetchApi(url)` (→ `requestSpaApi`) takes today, so local clones
 *     stay byte-for-byte unchanged.
 *   • Remote clone → its client: `${baseUrl}${apiBase}${url}` (apiBase = `/api`).
 *
 * Error translation mirrors `requestSpaApi` so callers see the same `Error`
 * shape they did before routing was introduced.
 */
export async function requestForWorkspace<T = unknown>(
    workspaceId: string | null | undefined,
    url: string,
    options?: RequestInit,
): Promise<T> {
    try {
        return await getCocClientForWorkspace(workspaceId).request<T>(url, toSpaCocRequestOptions(options));
    } catch (error) {
        translateSpaCocClientError(error);
    }
}

/**
 * Absolute REST API base for a workspace's clone, suitable for call sites that
 * build a URL by hand instead of going through CocClient (e.g. the `EventSource`
 * process stream, which cannot use the client's fetch).
 *
 *   • Remote clone → `${baseUrl}${apiBasePath}` (e.g. `http://127.0.0.1:4000/api`).
 *   • Local clone  → `getApiBase()`.
 */
export function cloneApiBase(workspaceId: string | null | undefined): string {
    const baseUrl = lookupCloneBaseUrl(workspaceId);
    if (!baseUrl) {
        return getApiBase();
    }
    const apiBasePath = (globalThis as { window?: { __DASHBOARD_CONFIG__?: { apiBasePath?: string } } })
        .window?.__DASHBOARD_CONFIG__?.apiBasePath ?? '/api';
    return baseUrl.replace(/\/+$/, '') + apiBasePath;
}

/**
 * Absolute REST API base for a REMOTE clone, or `undefined` for a local/unknown
 * workspace id. For call sites that today hard-code a relative `/api/...` URL:
 * a local id keeps that literal (byte-for-byte unchanged), while a remote id
 * gets its server's absolute base so the URL doesn't hit the local server.
 */
export function remoteCloneApiBase(workspaceId: string | null | undefined): string | undefined {
    return lookupCloneBaseUrl(workspaceId) ? cloneApiBase(workspaceId) : undefined;
}

/**
 * Build a WebSocket URL for `path`, routed to a workspace's clone when remote and
 * to the page origin when local. Convenience wrapper over `cloneWsUrl` for
 * non-hook call sites that have only a `workspaceId`.
 */
export function cloneWsUrlForWorkspace(path: string, workspaceId: string | null | undefined): string {
    return cloneWsUrl(path, lookupCloneBaseUrl(workspaceId));
}

/** Test-only: clear the registry between cases. */
export function resetCloneRegistryForTests(): void {
    cloneBaseUrlByKey.clear();
    cloneKeysByWorkspace.clear();
    activeCloneKey = null;
    activeLocalWorkspaceId = null;
    localWorkspaceIds.clear();
    shellRemoteCloneKey = null;
    shellLocalWorkspaceId = null;
    notifyCloneRouteSubscriptions();
}
