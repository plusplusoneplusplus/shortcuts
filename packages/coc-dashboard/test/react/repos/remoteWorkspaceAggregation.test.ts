/**
 * Tests for remote workspace aggregation (AC-01):
 *   • tag + merge logic (tagRemoteWorkspaces / aggregateRemoteWorkspaces)
 *   • offline-cache fallback (offline server → cached entries flagged offline)
 *
 * All remote I/O is mocked — no live remote server is required.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteServer, WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';

// ── Mocks ──────────────────────────────────────────────────────────────────

// Registry client: getSpaCocClient().servers.list()
const serversList = vi.fn<[], Promise<RemoteServer[]>>();
// The registry is read over RPC now; answer it from the same fake list.
vi.mock('../../../src/react/utils/serverRegistry', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/react/utils/serverRegistry')>()),
    fetchRemoteServers: () => serversList(),
}));
vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ servers: { list: serversList } }),
}));

// Per-server remote CocClient: replace only the constructor, keep real exports/types.
// Each base URL gets its own canned workspaces.list() + gitInfoBatch() response.
interface QueueRepoEntry {
    repoId: string;
    rootPath?: string;
    isPaused?: boolean;
    taskCount?: number;
    queuedCount?: number;
    runningCount?: number;
}
interface RemoteResponse {
    workspaces?: WorkspaceInfo[];
    gitInfo?: Record<string, unknown>;
    listError?: Error;
    /** Canned `/api/queue/repos` rows for this base URL (AC-05). */
    queueRepos?: QueueRepoEntry[];
    /** When set, queue.repos() rejects (queue fetch must stay resilient). */
    queueError?: Error;
}
const remoteResponses = new Map<string, RemoteResponse>();
const constructedBaseUrls: string[] = [];
const summaryCalls: string[] = [];

vi.mock('../../../src/react/api/coc-client', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/api/coc-client')>();
    class MockCocClient {
        private readonly baseUrl: string;
        readonly workspaces: {
            list: () => Promise<{ workspaces: WorkspaceInfo[] }>;
            gitInfoBatch: (ids: string[]) => Promise<{ results: Record<string, unknown> }>;
            summary: (workspaceId: string) => Promise<{ tasks: unknown }>;
        };
        readonly queue: {
            repos: () => Promise<{ repos: QueueRepoEntry[] }>;
        };
        constructor(options: { baseUrl?: string }) {
            this.baseUrl = options.baseUrl ?? '';
            constructedBaseUrls.push(this.baseUrl);
            const resp = remoteResponses.get(this.baseUrl) ?? {};
            this.workspaces = {
                list: async () => {
                    if (resp.listError) throw resp.listError;
                    return { workspaces: resp.workspaces ?? [] };
                },
                gitInfoBatch: async () => ({ results: resp.gitInfo ?? {} }),
                summary: async (workspaceId: string) => {
                    summaryCalls.push(workspaceId);
                    return { tasks: null };
                },
            };
            this.queue = {
                repos: async () => {
                    if (resp.queueError) throw resp.queueError;
                    return { repos: resp.queueRepos ?? [] };
                },
            };
        }
    }
    return { ...actual, CocClient: MockCocClient };
});

// Import after mocks are registered.
import { Code, ConnectError } from '@connectrpc/connect';
import {
    OUTDATED_SERVER_MESSAGE,
    aggregateRemoteWorkspaces,
    describeRemoteLoadError,
    getRemoteWorkspacesSnapshot,
    isRemoteWorkspace,
    remoteQueueStatusFromRepo,
    tagRemoteWorkspaces,
} from '../../../src/react/repos/remoteWorkspaceAggregation';
import { getRemoteReachability, markRemoteAnswered, resetRemoteConnectionStoreForTests, setRemoteSocketState } from '../../../src/react/features/remote-shell/remoteConnectionStatus';
import type { RemoteServerRuntimeStatus } from '@plusplusoneplusplus/coc-shared/coc';
import {
    _resetRemoteWorkspaceCache,
    loadRemoteWorkspaceCache,
    saveRemoteWorkspaceCacheEntry,
} from '../../../src/react/repos/remoteWorkspaceCache';
import {
    lookupCloneBaseUrl,
    resetCloneRegistryForTests,
} from '../../../src/react/repos/cloneRegistry';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';

// ── Helpers ──────────────────────────────────────────────────────────────────

function ws(id: string, name = id, extra: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
    return { id, name, rootPath: `/repos/${id}`, ...extra };
}

function onlineServer(id: string, label: string, effectiveUrl: string): RemoteServer {
    return {
        id,
        label,
        kind: 'ssh',
        host: id,
        localPort: 4000,
        addedAt: 0,
        updatedAt: 0,
        status: 'online',
        effectiveUrl,
    } as RemoteServer;
}

function offlineServer(id: string, label: string, effectiveUrl?: string): RemoteServer {
    return {
        id,
        label,
        kind: 'ssh',
        host: id,
        localPort: 4000,
        addedAt: 0,
        updatedAt: 0,
        status: 'offline',
        ...(effectiveUrl ? { effectiveUrl } : {}),
    } as RemoteServer;
}

/** A non-online server (e.g. 'connecting' | 'failed' | 'idle') for the status dot. */
function serverWithStatus(id: string, label: string, status: RemoteServerRuntimeStatus, effectiveUrl?: string): RemoteServer {
    return {
        id,
        label,
        kind: 'ssh',
        host: id,
        localPort: 4000,
        addedAt: 0,
        updatedAt: 0,
        status,
        ...(effectiveUrl ? { effectiveUrl } : {}),
    } as RemoteServer;
}

beforeEach(() => {
    serversList.mockReset();
    remoteResponses.clear();
    constructedBaseUrls.length = 0;
    _resetRemoteWorkspaceCache();
    resetCloneRegistryForTests();
});

afterEach(() => {
    _resetRemoteWorkspaceCache();
    resetCloneRegistryForTests();
});

// ── tag logic ─────────────────────────────────────────────────────────────────

describe('tagRemoteWorkspaces', () => {
    it('tags each workspace with baseUrl + serverId + serverLabel and a remote marker', () => {
        const tagged = tagRemoteWorkspaces(
            { id: 'srv-1', label: 'Ubuntu ARM' },
            'http://127.0.0.1:4000',
            [ws('a'), ws('b')],
            false,
        );
        expect(tagged).toHaveLength(2);
        for (const t of tagged) {
            expect(t.baseUrl).toBe('http://127.0.0.1:4000');
            expect(t.remote).toEqual({
                baseUrl: 'http://127.0.0.1:4000',
                serverId: 'srv-1',
                serverLabel: 'Ubuntu ARM',
                cloneKey: `remote:${encodeURIComponent('srv-1')}:${encodeURIComponent(t.id)}`,
                offline: false,
                // AC-05: an online (offline=false) tag defaults to an online
                // connection + idle queue when no explicit status is supplied.
                connection: 'online',
                queue: 'idle',
            });
            expect(isRemoteWorkspace(t)).toBe(true);
        }
    });

    it('defaults connection to offline + idle queue when offline=true and no status given', () => {
        const tagged = tagRemoteWorkspaces({ id: 'srv-2', label: '' }, 'http://127.0.0.1:5000', [ws('a')], true);
        expect(tagged[0].remote.offline).toBe(true);
        expect(tagged[0].remote.serverLabel).toBe('srv-2');
        expect(tagged[0].remote.connection).toBe('offline');
        expect(tagged[0].remote.queue).toBe('idle');
    });

    it('applies an explicit connection + per-workspace queue status (AC-05)', () => {
        const tagged = tagRemoteWorkspaces(
            { id: 'srv-3', label: 'S3' },
            'http://127.0.0.1:6000',
            [ws('busy'), ws('calm')],
            false,
            { connection: 'online', queueByWorkspace: { busy: 'running' } },
        );
        const byId = new Map(tagged.map(t => [t.id, t]));
        expect(byId.get('busy')!.remote.queue).toBe('running');
        expect(byId.get('calm')!.remote.queue).toBe('idle'); // missing ⇒ idle
        expect(byId.get('busy')!.remote.connection).toBe('online');
    });

    it('preserves original workspace fields', () => {
        const tagged = tagRemoteWorkspaces(
            { id: 's', label: 'L' },
            'http://127.0.0.1:4000',
            [ws('a', 'Repo A', { remoteUrl: 'git@github.com:org/repo.git', isGitRepo: true })],
            false,
        );
        expect(tagged[0].name).toBe('Repo A');
        expect(tagged[0].remoteUrl).toBe('git@github.com:org/repo.git');
        expect(tagged[0].isGitRepo).toBe(true);
    });
});

describe('isRemoteWorkspace', () => {
    it('returns false for local workspaces (no baseUrl/remote)', () => {
        expect(isRemoteWorkspace(ws('local'))).toBe(false);
        expect(isRemoteWorkspace(null)).toBe(false);
        expect(isRemoteWorkspace({ baseUrl: 'x' })).toBe(false); // missing remote marker
    });
});

// ── merge (online) ──────────────────────────────────────────────────────────

describe('aggregateRemoteWorkspaces — online merge', () => {
    it('can load topology without waiting for any Git status reads', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'Server', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('repo')],
            gitInfo: { repo: { branch: 'main', dirty: true, isGitRepo: true } },
        });

        const topology = await aggregateRemoteWorkspaces({ includeGit: false });
        expect(topology.workspaces.map(repo => repo.id)).toEqual(['repo']);
        expect(topology.gitInfo).toEqual({});
        expect(topology.failures).toEqual([]);
        const withGit = await aggregateRemoteWorkspaces();
        expect(withGit.gitInfo[buildRemoteCloneKey('srv-1', 'repo')]).toMatchObject({ branch: 'main', dirty: true });
    });

    it.each(['http://100.64.0.2:4000', 'http://192.168.1.2:4000'])('enumerates projects through the relay without replacing their owner: %s', async origin => {
        const original = window.location;
        Object.defineProperty(window, 'location', { value: new URL(origin), configurable: true, writable: true });
        const endpoint = 'http://127.0.0.1:4001';
        const relay = `${origin}/remote/${encodeURIComponent(endpoint)}`;
        serversList.mockResolvedValue([onlineServer('srv-remote', 'Remote', endpoint)]);
        remoteResponses.set(relay, { workspaces: [ws('group-remote'), ws('repo-remote')] });
        try {
            const result = await aggregateRemoteWorkspaces();
            expect(result.failures).toEqual([]);
            expect(constructedBaseUrls).toEqual([relay]);
            expect(result.groupWorkspaces).toHaveLength(1);
            expect(result.groupWorkspaces[0].remote).toMatchObject({
                baseUrl: endpoint, serverId: 'srv-remote', cloneKey: buildRemoteCloneKey('srv-remote', 'group-remote'), offline: false,
            });
            expect(lookupCloneBaseUrl(buildRemoteCloneKey('srv-remote', 'repo-remote'))).toBe(endpoint);
        } finally {
            Object.defineProperty(window, 'location', { value: original, configurable: true, writable: true });
        }
    });

    it('fetches each online server at its effectiveUrl and merges tagged workspaces + git-info', async () => {
        serversList.mockResolvedValue([
            onlineServer('srv-1', 'Server One', 'http://127.0.0.1:4000'),
            onlineServer('srv-2', 'Server Two', 'http://127.0.0.1:4001'),
        ]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('w1'), ws('w2')],
            gitInfo: { w1: { branch: 'main', dirty: false, isGitRepo: true, remoteUrl: null } },
        });
        remoteResponses.set('http://127.0.0.1:4001', {
            workspaces: [ws('w3')],
            gitInfo: { w3: { branch: 'dev', dirty: true, isGitRepo: true, remoteUrl: null } },
        });

        const result = await aggregateRemoteWorkspaces();

        // Fetched directly at each effectiveUrl.
        expect(constructedBaseUrls).toContain('http://127.0.0.1:4000');
        expect(constructedBaseUrls).toContain('http://127.0.0.1:4001');

        expect(result.sources).toHaveLength(2);
        expect(result.workspaces.map(w => w.id).sort()).toEqual(['w1', 'w2', 'w3']);

        // Tagging carries through the merge.
        const w1 = result.workspaces.find(w => w.id === 'w1')!;
        expect(w1.remote.serverId).toBe('srv-1');
        expect(w1.remote.serverLabel).toBe('Server One');
        expect(w1.remote.offline).toBe(false);
        expect(w1.baseUrl).toBe('http://127.0.0.1:4000');

        // git-info merged across sources, keyed by workspace id.
        expect(result.gitInfo.w1).toMatchObject({ branch: 'main' });
        expect(result.gitInfo.w3).toMatchObject({ branch: 'dev', dirty: true });
        expect(result.warnings).toHaveLength(0);
    });

    it('excludes virtual workspaces from the remote source', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('real'), ws('global', 'Global', { virtual: true })],
        });

        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces.map(w => w.id)).toEqual(['real']);
    });

    it('caches the online list so a later offline load can reuse it', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1'), ws('w2')] });

        await aggregateRemoteWorkspaces();

        const cache = loadRemoteWorkspaceCache();
        expect(cache['srv-1'].baseUrl).toBe('http://127.0.0.1:4000');
        expect(cache['srv-1'].workspaces.map(w => w.id)).toEqual(['w1', 'w2']);
        // Cached list is untagged so it can be re-tagged offline.
        expect((cache['srv-1'].workspaces[0] as { remote?: unknown }).remote).toBeUndefined();
    });
});

// ── offline-cache fallback ──────────────────────────────────────────────────

describe('aggregateRemoteWorkspaces — per-workspace summary', () => {
    it('loads online workspaces without fetching each workspace summary', async () => {
        summaryCalls.length = 0;
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1'), ws('w2')] });

        const result = await aggregateRemoteWorkspaces();

        expect(result.workspaces.map(w => w.id).sort()).toEqual(['w1', 'w2']);
        expect(summaryCalls).toEqual([]);
        expect(result).not.toHaveProperty('workflows');
    });
});

describe('aggregateRemoteWorkspaces — offline cache fallback', () => {
    it('returns last-known cached entries flagged offline when the server is offline', async () => {
        // Seed cache as if a prior online fetch happened.
        saveRemoteWorkspaceCacheEntry('srv-1', {
            baseUrl: 'http://127.0.0.1:4000',
            workspaces: [ws('w1'), ws('w2')],
        });
        serversList.mockResolvedValue([offlineServer('srv-1', 'Server One')]);

        const result = await aggregateRemoteWorkspaces();

        // No live fetch attempted for an offline server.
        expect(constructedBaseUrls).toHaveLength(0);

        expect(result.sources).toHaveLength(1);
        expect(result.sources[0].online).toBe(false);
        expect(result.workspaces.map(w => w.id)).toEqual(['w1', 'w2']);
        for (const w of result.workspaces) {
            expect(w.remote.offline).toBe(true);
            expect(w.remote.serverId).toBe('srv-1');
            // Falls back to cached baseUrl when the offline server has none.
            expect(w.baseUrl).toBe('http://127.0.0.1:4000');
        }
        // No git-info for cached (offline) sources.
        expect(result.gitInfo).toEqual({});
    });

    it('uses the cached baseUrl as fallback but prefers a current effectiveUrl when present', async () => {
        saveRemoteWorkspaceCacheEntry('srv-1', {
            baseUrl: 'http://127.0.0.1:4000',
            workspaces: [ws('w1')],
        });
        // devtunnel port reassignment: server reports a new effectiveUrl while offline.
        serversList.mockResolvedValue([offlineServer('srv-1', 'S1', 'http://127.0.0.1:9999')]);

        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].baseUrl).toBe('http://127.0.0.1:9999');
    });

    it('omits an offline server with no cached entries (no phantom rows)', async () => {
        serversList.mockResolvedValue([offlineServer('srv-1', 'S1')]);
        const result = await aggregateRemoteWorkspaces();
        expect(result.sources).toHaveLength(0);
        expect(result.workspaces).toHaveLength(0);
    });

    it('falls back to cached offline entries when an online fetch throws', async () => {
        saveRemoteWorkspaceCacheEntry('srv-1', {
            baseUrl: 'http://127.0.0.1:4000',
            workspaces: [ws('w1')],
        });
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { listError: new Error('ECONNREFUSED') });

        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces).toHaveLength(1);
        expect(result.workspaces[0].remote.offline).toBe(true);
        expect(result.warnings[0]).toContain('ECONNREFUSED');
    });

    it('mixes online and offline servers in one aggregate', async () => {
        saveRemoteWorkspaceCacheEntry('srv-off', {
            baseUrl: 'http://127.0.0.1:5000',
            workspaces: [ws('cached')],
        });
        serversList.mockResolvedValue([
            onlineServer('srv-on', 'Online', 'http://127.0.0.1:4000'),
            offlineServer('srv-off', 'Offline'),
        ]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('live')] });

        const result = await aggregateRemoteWorkspaces();
        const byId = new Map(result.workspaces.map(w => [w.id, w]));
        expect(byId.get('live')!.remote.offline).toBe(false);
        expect(byId.get('cached')!.remote.offline).toBe(true);
        expect(result.sources).toHaveLength(2);
    });
});

describe('aggregateRemoteWorkspaces — registry failures', () => {
    it('returns an empty aggregate when the registry list fails', async () => {
        serversList.mockRejectedValue(new Error('registry down'));
        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces).toHaveLength(0);
        expect(result.sources).toHaveLength(0);
    });
});

// ── AC-05: connection status + remote queue sourcing ──────────────────────────

describe('remoteQueueStatusFromRepo', () => {
    it('maps paused > running > queued > idle', () => {
        expect(remoteQueueStatusFromRepo({ isPaused: true, runningCount: 3, queuedCount: 2 })).toBe('paused');
        expect(remoteQueueStatusFromRepo({ runningCount: 1, queuedCount: 5 })).toBe('running');
        expect(remoteQueueStatusFromRepo({ runningCount: 0, queuedCount: 2 })).toBe('queued');
        expect(remoteQueueStatusFromRepo({ runningCount: 0, queuedCount: 0 })).toBe('idle');
        expect(remoteQueueStatusFromRepo(undefined)).toBe('idle');
    });
});

describe('aggregateRemoteWorkspaces — connection + remote queue (AC-05)', () => {
    it('tags online workspaces with connection=online and their remote queue status', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('busy'), ws('calm')],
            queueRepos: [
                { repoId: 'busy', runningCount: 2, queuedCount: 0, isPaused: false },
                { repoId: 'calm', runningCount: 0, queuedCount: 0, isPaused: false },
            ],
        });

        const result = await aggregateRemoteWorkspaces();
        const byId = new Map(result.workspaces.map(w => [w.id, w]));
        expect(byId.get('busy')!.remote.connection).toBe('online');
        expect(byId.get('busy')!.remote.queue).toBe('running');
        expect(byId.get('calm')!.remote.queue).toBe('idle');
    });

    it('maps a paused remote repo to queue=paused', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('w1')],
            queueRepos: [{ repoId: 'w1', isPaused: true, runningCount: 0, queuedCount: 0 }],
        });
        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].remote.queue).toBe('paused');
    });

    it('stays resilient when the remote queue fetch fails — workspaces survive with idle queue', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('w1')],
            queueError: new Error('queue 500'),
        });
        const result = await aggregateRemoteWorkspaces();
        // Server is NOT dropped; queue defaults to idle.
        expect(result.workspaces.map(w => w.id)).toEqual(['w1']);
        expect(result.workspaces[0].remote.connection).toBe('online');
        expect(result.workspaces[0].remote.queue).toBe('idle');
    });

    it('records connection=connecting for a connecting server (cached rows)', async () => {
        saveRemoteWorkspaceCacheEntry('srv-c', { baseUrl: 'http://127.0.0.1:4000', workspaces: [ws('w1')] });
        serversList.mockResolvedValue([serverWithStatus('srv-c', 'Connecting', 'connecting')]);

        const result = await aggregateRemoteWorkspaces();
        // No live fetch for a non-online server.
        expect(constructedBaseUrls).toHaveLength(0);
        expect(result.workspaces[0].remote.connection).toBe('connecting');
        expect(result.workspaces[0].remote.offline).toBe(true); // still cache-sourced
        expect(result.workspaces[0].remote.queue).toBe('idle');
    });

    it('records connection=offline for an offline server (cached rows)', async () => {
        saveRemoteWorkspaceCacheEntry('srv-o', { baseUrl: 'http://127.0.0.1:4000', workspaces: [ws('w1')] });
        serversList.mockResolvedValue([offlineServer('srv-o', 'Offline')]);

        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].remote.connection).toBe('offline');
    });

    it('records connection=failed for a failed server (cached rows)', async () => {
        saveRemoteWorkspaceCacheEntry('srv-f', { baseUrl: 'http://127.0.0.1:4000', workspaces: [ws('w1')] });
        serversList.mockResolvedValue([serverWithStatus('srv-f', 'Failed', 'failed')]);

        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].remote.connection).toBe('failed');
    });
});

// ── AC-07: populate the workspace→baseUrl LOOKUP registry ───────────────────
describe('aggregateRemoteWorkspaces — clone lookup registry (AC-07)', () => {
    it('registers every remote workspace id → its baseUrl for per-clone routing', async () => {
        serversList.mockResolvedValue([
            onlineServer('srv-1', 'Server One', 'http://127.0.0.1:4000'),
            onlineServer('srv-2', 'Server Two', 'http://127.0.0.1:4001'),
        ]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1'), ws('w2')] });
        remoteResponses.set('http://127.0.0.1:4001', { workspaces: [ws('w3')] });

        await aggregateRemoteWorkspaces();

        expect(lookupCloneBaseUrl('w1')).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl('w2')).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl('w3')).toBe('http://127.0.0.1:4001');
        // A local id is never registered → resolves to undefined (default client).
        expect(lookupCloneBaseUrl('local-only')).toBeUndefined();
    });

    it('registers OFFLINE (cached) clones too, so an offline-selected clone still resolves to its server (not local)', async () => {
        saveRemoteWorkspaceCacheEntry('srv-o', { baseUrl: 'http://127.0.0.1:4000', workspaces: [ws('w1')] });
        serversList.mockResolvedValue([offlineServer('srv-o', 'Offline')]);

        await aggregateRemoteWorkspaces();
        expect(lookupCloneBaseUrl('w1')).toBe('http://127.0.0.1:4000');
    });

    it('keeps duplicate legacy workspace ids as distinct server-scoped clone routes', async () => {
        serversList.mockResolvedValue([
            onlineServer('srv-1', 'Server One', 'http://127.0.0.1:4000'),
            onlineServer('srv-2', 'Server Two', 'http://127.0.0.1:4001'),
        ]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('ws-legacy', 'same path')] });
        remoteResponses.set('http://127.0.0.1:4001', { workspaces: [ws('ws-legacy', 'same path')] });

        const result = await aggregateRemoteWorkspaces();

        expect(result.workspaces).toHaveLength(2);
        expect(result.workspaces.map(w => w.remote.serverId).sort()).toEqual(['srv-1', 'srv-2']);
        expect(lookupCloneBaseUrl(buildRemoteCloneKey('srv-1', 'ws-legacy'))).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl(buildRemoteCloneKey('srv-2', 'ws-legacy'))).toBe('http://127.0.0.1:4001');
        expect(lookupCloneBaseUrl('ws-legacy')).toBeUndefined();
    });

    it('clears the registry when the server registry is unavailable', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1')] });
        await aggregateRemoteWorkspaces();
        expect(lookupCloneBaseUrl('w1')).toBe('http://127.0.0.1:4000');

        serversList.mockRejectedValue(new Error('registry down'));
        await aggregateRemoteWorkspaces();
        expect(lookupCloneBaseUrl('w1')).toBeUndefined();
    });
});

describe('aggregateRemoteWorkspaces — remote workspace snapshot', () => {
    it('publishes the aggregated remote workspaces for non-React path resolution', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1'), ws('w2')] });

        await aggregateRemoteWorkspaces();

        expect(getRemoteWorkspacesSnapshot().map(w => w.id)).toEqual(['w1', 'w2']);
    });

    it('clears the snapshot when the server registry is unavailable', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'S1', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', { workspaces: [ws('w1')] });
        await aggregateRemoteWorkspaces();
        expect(getRemoteWorkspacesSnapshot()).toHaveLength(1);

        serversList.mockRejectedValue(new Error('registry down'));
        await aggregateRemoteWorkspaces();
        expect(getRemoteWorkspacesSnapshot()).toEqual([]);
    });
});

// ── Remote repo groups (AC-02 / AC-04) ───────────────────────────────────────

describe('aggregateRemoteWorkspaces — remote repo groups', () => {
    it('keeps group-* virtual workspaces out of the repo list and in groupWorkspaces', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'Devbox', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [
                ws('w1'),
                ws('group-svc', 'Services', { virtual: true } as Partial<WorkspaceInfo>),
                // A non-group virtual workspace stays filtered out as before.
                ws('my_work', 'My Work', { virtual: true } as Partial<WorkspaceInfo>),
            ],
        });

        const result = await aggregateRemoteWorkspaces();

        expect(result.workspaces.map(w => w.id)).toEqual(['w1']);
        expect(result.groupWorkspaces.map(w => w.id)).toEqual(['group-svc']);
        expect(result.groupWorkspaces[0].remote.serverLabel).toBe('Devbox');
        expect(result.groupWorkspaces[0].baseUrl).toBe('http://127.0.0.1:4000');
        expect(result.groupWorkspaces[0].remote.offline).toBe(false);
        // Groups get no git-info fetch — only the repo row does.
        expect(Object.keys(result.gitInfo)).not.toContain('group-svc');
    });

    it('routes a remote group id to its server base URL through the clone registry', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'Devbox', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('w1'), ws('group-svc', 'Services', { virtual: true } as Partial<WorkspaceInfo>)],
        });

        await aggregateRemoteWorkspaces();

        expect(lookupCloneBaseUrl({ workspaceId: 'group-svc' })).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl({ cloneKey: buildRemoteCloneKey('srv-1', 'group-svc') }))
            .toBe('http://127.0.0.1:4000');
    });

    it('replays an offline server\'s groups from cache, flagged offline (AC-04)', async () => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'Devbox', 'http://127.0.0.1:4000')]);
        remoteResponses.set('http://127.0.0.1:4000', {
            workspaces: [ws('w1'), ws('group-svc', 'Services', { virtual: true } as Partial<WorkspaceInfo>)],
        });
        await aggregateRemoteWorkspaces();
        // The cache must carry the group, or it would vanish the moment the
        // server drops off.
        expect(loadRemoteWorkspaceCache()['srv-1'].workspaces.map(w => w.id)).toEqual(['w1', 'group-svc']);

        serversList.mockResolvedValue([offlineServer('srv-1', 'Devbox', 'http://127.0.0.1:4000')]);
        const offlineResult = await aggregateRemoteWorkspaces();

        expect(offlineResult.workspaces.map(w => w.id)).toEqual(['w1']);
        expect(offlineResult.groupWorkspaces.map(w => w.id)).toEqual(['group-svc']);
        expect(offlineResult.groupWorkspaces[0].remote.offline).toBe(true);
        // Still routable, so an offline-selected group resolves to its last-known server.
        expect(lookupCloneBaseUrl({ workspaceId: 'group-svc' })).toBe('http://127.0.0.1:4000');
    });
});

describe('aggregateRemoteWorkspaces — destination identity', () => {
    it.each(['ssh', 'devtunnel'] as const)('retains %s identity offline and after a forwarded-port change', async kind => {
        const server = { ...onlineServer('route', 'Remote', 'http://127.0.0.1:4000'), kind, serverIdentity: 'installation-a' } as RemoteServer;
        serversList.mockResolvedValue([server]);
        remoteResponses.set(server.effectiveUrl!, { workspaces: [ws('shared'), ws('group-a', 'Group', { virtual: true })] });
        const live = await aggregateRemoteWorkspaces();
        expect(live.sources[0].serverIdentity).toBe('installation-a');
        expect([...live.workspaces, ...live.groupWorkspaces].map(row => row.remote.serverIdentity))
            .toEqual(['installation-a', 'installation-a']);
        expect(loadRemoteWorkspaceCache().route.serverIdentity).toBe('installation-a');

        serversList.mockResolvedValue([{ ...server, status: 'offline', effectiveUrl: undefined, serverIdentity: undefined }]);
        const offline = await aggregateRemoteWorkspaces();
        expect(offline.sources[0].serverIdentity).toBe('installation-a');
        expect(offline.workspaces[0].remote).toMatchObject({ serverIdentity: 'installation-a', offline: true });
        expect(offline.groupWorkspaces[0].remote.serverIdentity).toBe('installation-a');
        expect(constructedBaseUrls).toEqual(['http://127.0.0.1:4000']);

        const newUrl = 'http://127.0.0.1:5678';
        serversList.mockResolvedValue([{ ...server, effectiveUrl: newUrl }]);
        remoteResponses.set(newUrl, { workspaces: [ws('shared')] });
        const reconnected = await aggregateRemoteWorkspaces();
        expect(reconnected.workspaces[0].remote).toMatchObject({ serverIdentity: 'installation-a', baseUrl: newUrl, offline: false });
        expect(lookupCloneBaseUrl(buildRemoteCloneKey('route', 'shared'))).toBe(newUrl);
    });

    it('keeps equal workspace ids on distinct servers qualified by their destination identities', async () => {
        serversList.mockResolvedValue(['a', 'b'].map(id => ({
            ...onlineServer(id, id, `http://${id}`), serverIdentity: `installation-${id}`,
        })));
        remoteResponses.set('http://a', { workspaces: [ws('shared')] });
        remoteResponses.set('http://b', { workspaces: [ws('shared')] });
        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces.map(row => [row.id, row.remote.serverId, row.remote.serverIdentity]))
            .toEqual([['shared', 'a', 'installation-a'], ['shared', 'b', 'installation-b']]);
    });

    it.each(['offline', 'failed-read'] as const)('does not attribute cached rows to a replacement installation (%s)', async mode => {
        saveRemoteWorkspaceCacheEntry('route', {
            baseUrl: 'http://old', serverIdentity: 'installation-a', workspaces: [ws('shared')],
        });
        const server = { ...onlineServer('route', 'Replacement', 'http://new'), serverIdentity: 'installation-b' };
        serversList.mockResolvedValue([{ ...server, status: mode === 'offline' ? 'offline' : 'online' }]);
        remoteResponses.set('http://new', { listError: new Error('unreachable') });
        const result = await aggregateRemoteWorkspaces();
        expect(result.sources).toEqual([]);
        expect(result.workspaces).toEqual([]);
        expect(lookupCloneBaseUrl(buildRemoteCloneKey('route', 'shared'))).toBeUndefined();
        expect(loadRemoteWorkspaceCache().route.serverIdentity).toBe('installation-a');
    });

    it('replaces cached ownership on a successful read from a replacement server', async () => {
        saveRemoteWorkspaceCacheEntry('route', { baseUrl: 'http://old', serverIdentity: 'installation-a', workspaces: [ws('old')] });
        serversList.mockResolvedValue([{ ...onlineServer('route', 'Replacement', 'http://new'), serverIdentity: 'installation-b' }]);
        remoteResponses.set('http://new', { workspaces: [ws('shared')] });
        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].remote.serverIdentity).toBe('installation-b');
        expect(loadRemoteWorkspaceCache().route).toMatchObject({ serverIdentity: 'installation-b', workspaces: [ws('shared')] });
    });

    it('keeps unknown cached ownership unknown even when the current runtime has an identity', async () => {
        saveRemoteWorkspaceCacheEntry('route', { baseUrl: 'http://old', workspaces: [ws('shared')] });
        serversList.mockResolvedValue([{ ...offlineServer('route', 'Remote'), serverIdentity: 'installation-b' }]);
        const result = await aggregateRemoteWorkspaces();
        expect(result.sources[0].serverIdentity).toBeUndefined();
        expect(result.workspaces[0].remote.serverIdentity).toBeUndefined();
    });

    it('clears cached identity when a successful workspace read has no runtime identity', async () => {
        saveRemoteWorkspaceCacheEntry('route', { baseUrl: 'http://old', serverIdentity: 'installation-a', workspaces: [ws('old')] });
        serversList.mockResolvedValue([onlineServer('route', 'Remote', 'http://new')]);
        remoteResponses.set('http://new', { workspaces: [ws('shared')] });
        const result = await aggregateRemoteWorkspaces();
        expect(result.workspaces[0].remote.serverIdentity).toBeUndefined();
        expect(loadRemoteWorkspaceCache().route.serverIdentity).toBeUndefined();
    });
});

describe('aggregateRemoteWorkspaces — online server read failures', () => {
    const url = 'http://127.0.0.1:4000';
    const failWith = (listError: Error) => {
        serversList.mockResolvedValue([onlineServer('srv-1', 'ubuntu-arm', url)]);
        remoteResponses.set(url, { listError });
    };

    it('reports an older server when the project RPC is missing (unimplemented)', async () => {
        failWith(new ConnectError('HTTP 404', Code.Unimplemented));
        const result = await aggregateRemoteWorkspaces();
        expect(result.sources).toHaveLength(0);
        expect(result.failures).toEqual([{
            serverId: 'srv-1', serverLabel: 'ubuntu-arm', baseUrl: url, message: OUTDATED_SERVER_MESSAGE, outdated: true,
        }]);
    });

    it('reports an older server when a route answers 404', async () => {
        failWith(Object.assign(new Error('Not Found'), { status: 404 }));
        const [failure] = (await aggregateRemoteWorkspaces()).failures;
        expect(failure).toMatchObject({ outdated: true, message: OUTDATED_SERVER_MESSAGE });
    });

    it('shows the real error for any other failure', async () => {
        failWith(new ConnectError('database is locked', Code.Internal));
        expect((await aggregateRemoteWorkspaces()).failures[0]).toMatchObject({ outdated: false, message: 'database is locked' });

        failWith(Object.assign(new Error('Internal Server Error'), { status: 500 }));
        expect((await aggregateRemoteWorkspaces()).failures[0]).toMatchObject({ outdated: false, message: 'Internal Server Error' });
    });

    it('says "Can\'t reach" instead of the raw browser error when the server does not answer', async () => {
        resetRemoteConnectionStoreForTests();
        for (const error of [
            new TypeError('Failed to fetch'),
            new TypeError('NetworkError when attempting to fetch resource.'),
            new TypeError('Load failed'),
            new Error('ECONNREFUSED'),
            Object.assign(new Error('timeout'), { name: 'AbortError' }),
            new ConnectError('Failed to fetch', Code.Unavailable),
            Object.assign(new Error('Bad Gateway'), { status: 502 }),
        ]) {
            failWith(error);
            expect((await aggregateRemoteWorkspaces()).failures[0], String(error)).toMatchObject({
                outdated: false, unreachable: true, message: "Can't reach ubuntu-arm",
            });
        }
    });

    describe('a timeout from a server that is alive', () => {
        const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

        it('is offline when there is no live stream and no recent answer', async () => {
            resetRemoteConnectionStoreForTests();
            failWith(timeout());
            expect((await aggregateRemoteWorkspaces()).failures[0]).toMatchObject({ unreachable: true, message: "Can't reach ubuntu-arm" });
            expect(getRemoteReachability('srv-1')).toBe(false);
        });

        it('is slow, not offline, while the live stream is open', async () => {
            resetRemoteConnectionStoreForTests();
            saveRemoteWorkspaceCacheEntry('srv-1', { baseUrl: url, workspaces: [ws('w-cached')] });
            setRemoteSocketState(url, 'open');
            failWith(timeout());
            const result = await aggregateRemoteWorkspaces();
            expect(result.failures[0]).toMatchObject({ slow: true, message: 'ubuntu-arm is slow to answer' });
            expect(result.failures[0].unreachable).toBeFalsy();
            expect(getRemoteReachability('srv-1')).toBe(true);
            expect(result.workspaces[0].remote).toMatchObject({ offline: false, connection: 'online' });
        });

        it('is slow when another read was answered a moment ago, and a refused connection is still offline', async () => {
            resetRemoteConnectionStoreForTests();
            markRemoteAnswered('srv-1');
            failWith(new ConnectError('slow', Code.DeadlineExceeded));
            expect((await aggregateRemoteWorkspaces()).failures[0]).toMatchObject({ slow: true });
            failWith(new TypeError('Failed to fetch'));
            expect((await aggregateRemoteWorkspaces()).failures[0]).toMatchObject({ unreachable: true });
        });
    });

    it('does not call a server unreachable when it answered with an error', async () => {
        failWith(new ConnectError('database is locked', Code.Internal));
        expect((await aggregateRemoteWorkspaces()).failures[0].unreachable).toBeFalsy();
    });

    it('keeps the last known projects, marked offline, when the server stops answering', async () => {
        saveRemoteWorkspaceCacheEntry('srv-1', { baseUrl: url, workspaces: [ws('group-cached', 'Cached', { virtual: true }), ws('w-cached')] });
        failWith(new TypeError('Failed to fetch'));
        const result = await aggregateRemoteWorkspaces();
        const rows = [...result.workspaces, ...result.groupWorkspaces];
        expect(rows.map(w => w.id).sort()).toEqual(['group-cached', 'w-cached']);
        for (const row of rows) { expect(row.remote).toMatchObject({ offline: true, connection: 'offline' }); }
    });

    it('records whether the server answered, for the status dot', async () => {
        resetRemoteConnectionStoreForTests();
        failWith(new TypeError('Failed to fetch'));
        await aggregateRemoteWorkspaces();
        expect(getRemoteReachability('srv-1')).toBe(false);
        remoteResponses.set(url, { workspaces: [ws('w1')] });
        await aggregateRemoteWorkspaces();
        expect(getRemoteReachability('srv-1')).toBe(true);
        failWith(new ConnectError('database is locked', Code.Internal));
        await aggregateRemoteWorkspaces();
        expect(getRemoteReachability('srv-1')).toBe(true);
    });

    it('keeps cached rows next to the failure when the server has a cache', async () => {
        saveRemoteWorkspaceCacheEntry('srv-1', { baseUrl: url, workspaces: [ws('group-cached', 'Cached', { virtual: true })] });
        failWith(new ConnectError('HTTP 404', Code.Unimplemented));
        const result = await aggregateRemoteWorkspaces();
        expect(result.groupWorkspaces.map(w => w.id)).toEqual(['group-cached']);
        expect(result.failures).toHaveLength(1);
    });

    it('clears the failure once a retry succeeds', async () => {
        failWith(new ConnectError('HTTP 404', Code.Unimplemented));
        expect((await aggregateRemoteWorkspaces()).failures).toHaveLength(1);

        remoteResponses.set(url, { workspaces: [ws('group-p', 'P', { virtual: true })] });
        const result = await aggregateRemoteWorkspaces();
        expect(result.failures).toEqual([]);
        expect(result.groupWorkspaces.map(w => w.id)).toEqual(['group-p']);
    });

    it('records no failure for offline, empty or healthy servers', async () => {
        serversList.mockResolvedValue([
            offlineServer('srv-off', 'Off'),
            onlineServer('srv-empty', 'Empty', 'http://127.0.0.1:5000'),
            onlineServer('srv-ok', 'Ok', 'http://127.0.0.1:6000'),
        ]);
        remoteResponses.set('http://127.0.0.1:6000', { workspaces: [ws('w1')] });
        const result = await aggregateRemoteWorkspaces();
        expect(result.failures).toEqual([]);
        expect(result.workspaces.map(w => w.id)).toEqual(['w1']);
    });
});

describe('describeRemoteLoadError', () => {
    it('only calls unimplemented RPCs and 404 routes an older server', () => {
        expect(describeRemoteLoadError(new ConnectError('x', Code.Unimplemented)).outdated).toBe(true);
        expect(describeRemoteLoadError({ status: 404 }).outdated).toBe(true);
        expect(describeRemoteLoadError(new ConnectError('gone', Code.NotFound))).toEqual({ message: 'gone', outdated: false });
        expect(describeRemoteLoadError(new ConnectError('x', Code.DeadlineExceeded)).outdated).toBe(false);
        expect(describeRemoteLoadError('weird')).toEqual({ message: 'Could not load projects', outdated: false });
    });
});
