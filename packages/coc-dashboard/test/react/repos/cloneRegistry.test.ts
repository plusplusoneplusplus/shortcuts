/**
 * AC-07 — workspace→baseUrl LOOKUP registry.
 *
 * The registry is the seam non-React services (explorerApi, notesApi, etc.) use
 * to route a remote clone's per-clone REST/WS to its server, while local clones
 * fall through to the default origin client. AC-01's aggregation populates it.
 *
 * Guarantees under test:
 *   • local / unknown ids → undefined → default client (no fallthrough surprises)
 *   • remote ids → their baseUrl → a client pinned to that origin (no LOCAL client)
 *   • registration is a FULL replace (dropped remotes stop resolving)
 *   • cloneApiBase builds an absolute remote REST base for hand-built URLs
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    activateWorkspaceRouteForBaseUrl,
    cloneApiBase,
    cloneWsUrlForWorkspace,
    getCocClientForWorkspace,
    hasWorkspaceRouteForBaseUrl,
    lookupCloneBaseUrl,
    registerCloneBaseUrls,
    registerLocalWorkspaceIds,
    remoteCloneApiBase,
    resolveCloneRoute,
    selectionIdForWorkspace,
    resetCloneRegistryForTests,
    setActiveCloneForRouting,
    setProjectRouteForRouting,
    subscribeCloneBaseUrl,
} from '../../../src/react/repos/cloneRegistry';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';
import {
    getCocClientFor,
    getSpaCocClient,
    resetSpaCocClientForTests,
} from '../../../src/react/api/cocClient';

beforeEach(() => {
    resetCloneRegistryForTests();
    resetSpaCocClientForTests();
});

afterEach(() => {
    resetCloneRegistryForTests();
    resetSpaCocClientForTests();
});

describe('lookupCloneBaseUrl', () => {
    it('returns undefined for a local / unregistered workspace id', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(lookupCloneBaseUrl('local-1')).toBeUndefined();
    });

    describe('resolveCloneRoute', () => {
        it('distinguishes local, resolved remote, and unresolved clone-qualified targets', () => {
            const remoteKey = buildRemoteCloneKey('srv-1', 'ws-remote');
            expect(resolveCloneRoute('ws-local')).toEqual({ kind: 'local' });
            expect(resolveCloneRoute(remoteKey)).toEqual({ kind: 'unresolved-remote' });

            registerCloneBaseUrls([{
                workspaceId: 'ws-remote',
                serverId: 'srv-1',
                cloneKey: remoteKey,
                baseUrl: 'http://127.0.0.1:4000',
            }]);

            expect(resolveCloneRoute(remoteKey)).toEqual({
                kind: 'remote',
                baseUrl: 'http://127.0.0.1:4000',
            });
        });

        it('treats an ambiguous registered workspace id as unresolved remote', () => {
            registerCloneBaseUrls([
                {
                    workspaceId: 'ws-shared',
                    cloneKey: buildRemoteCloneKey('srv-1', 'ws-shared'),
                    baseUrl: 'http://127.0.0.1:4000',
                },
                {
                    workspaceId: 'ws-shared',
                    cloneKey: buildRemoteCloneKey('srv-2', 'ws-shared'),
                    baseUrl: 'http://127.0.0.1:4001',
                },
            ]);

            expect(resolveCloneRoute('ws-shared')).toEqual({ kind: 'unresolved-remote' });
        });
    });

    it('returns the remote baseUrl for a registered remote workspace id', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(lookupCloneBaseUrl('remote-1')).toBe('http://127.0.0.1:4000');
    });

    it('returns undefined for null/undefined/empty ids', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(lookupCloneBaseUrl(undefined)).toBeUndefined();
        expect(lookupCloneBaseUrl(null)).toBeUndefined();
        expect(lookupCloneBaseUrl('')).toBeUndefined();
    });

    it('full-replaces on each registration (a dropped remote stops resolving)', () => {
        registerCloneBaseUrls([
            { workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' },
            { workspaceId: 'remote-2', baseUrl: 'http://127.0.0.1:4001' },
        ]);
        expect(lookupCloneBaseUrl('remote-2')).toBe('http://127.0.0.1:4001');

        // A later refresh only sees remote-1 (remote-2's server went away).
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(lookupCloneBaseUrl('remote-1')).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl('remote-2')).toBeUndefined();
    });

    it('tracks devtunnel port reassignment (same id, new baseUrl)', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:9999' }]);
        expect(lookupCloneBaseUrl('remote-1')).toBe('http://127.0.0.1:9999');
    });

    it('routes duplicate remote workspace ids by server-scoped clone key', () => {
        const key1 = buildRemoteCloneKey('srv-1', 'ws-shared');
        const key2 = buildRemoteCloneKey('srv-2', 'ws-shared');
        registerCloneBaseUrls([
            { workspaceId: 'ws-shared', serverId: 'srv-1', cloneKey: key1, baseUrl: 'http://127.0.0.1:4000' },
            { workspaceId: 'ws-shared', serverId: 'srv-2', cloneKey: key2, baseUrl: 'http://127.0.0.1:4001' },
        ]);

        expect(lookupCloneBaseUrl(key1)).toBe('http://127.0.0.1:4000');
        expect(lookupCloneBaseUrl(key2)).toBe('http://127.0.0.1:4001');
        expect(lookupCloneBaseUrl({ workspaceId: 'ws-shared', serverId: 'srv-2' })).toBe('http://127.0.0.1:4001');
        expect(lookupCloneBaseUrl('ws-shared')).toBeUndefined();

        setActiveCloneForRouting(key2);
        expect(lookupCloneBaseUrl('ws-shared')).toBe('http://127.0.0.1:4001');
    });

    it('keeps a selected local group local when a remote group has the same id', () => {
        const groupId = 'group-xstore';
        const key = buildRemoteCloneKey('box', groupId);
        registerCloneBaseUrls([{ workspaceId: groupId, serverId: 'box', cloneKey: key, baseUrl: 'http://127.0.0.1:4000' }]);
        setActiveCloneForRouting(groupId);
        expect(lookupCloneBaseUrl(groupId)).toBeUndefined();
        expect(resolveCloneRoute(groupId)).toEqual({ kind: 'local' });
        expect(lookupCloneBaseUrl(key)).toBe('http://127.0.0.1:4000');
        setActiveCloneForRouting(key);
        expect(lookupCloneBaseUrl(groupId)).toBe('http://127.0.0.1:4000');
    });

    it('activates a colliding member only for the exact group-owner base URL', () => {
        const key1 = buildRemoteCloneKey('srv-1', 'ws-shared');
        const key2 = buildRemoteCloneKey('srv-2', 'ws-shared');
        registerCloneBaseUrls([
            { workspaceId: 'ws-shared', cloneKey: key1, baseUrl: 'http://127.0.0.1:4000' },
            { workspaceId: 'ws-shared', cloneKey: key2, baseUrl: 'http://127.0.0.1:4001' },
        ]);

        expect(activateWorkspaceRouteForBaseUrl('ws-shared', 'http://127.0.0.1:4001')).toBe(true);
        expect(lookupCloneBaseUrl('ws-shared')).toBe('http://127.0.0.1:4001');
        expect(activateWorkspaceRouteForBaseUrl('ws-shared', 'http://127.0.0.1:4999')).toBe(false);
        expect(activateWorkspaceRouteForBaseUrl('unknown', 'http://127.0.0.1:4001')).toBe(false);
        expect(hasWorkspaceRouteForBaseUrl('ws-shared', 'http://127.0.0.1:4000')).toBe(true);
        expect(hasWorkspaceRouteForBaseUrl('ws-shared', 'http://127.0.0.1:4999')).toBe(false);
    });

    it('ignores entries with a missing id or baseUrl', () => {
        registerCloneBaseUrls([
            { workspaceId: '', baseUrl: 'http://127.0.0.1:4000' },
            { workspaceId: 'remote-1', baseUrl: '' },
        ]);
        expect(lookupCloneBaseUrl('remote-1')).toBeUndefined();
    });
});

describe('getCocClientForWorkspace', () => {
    it('returns the default LOCAL singleton for a local / unknown id (no fallthrough to a remote)', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(getCocClientForWorkspace('local-1')).toBe(getSpaCocClient());
        expect(getCocClientForWorkspace(undefined)).toBe(getSpaCocClient());
    });

    it('returns a REMOTE-routed client for a remote id, never the local singleton', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        const client = getCocClientForWorkspace('remote-1');
        expect(client).toBe(getCocClientFor('http://127.0.0.1:4000'));
        expect(client.options.baseUrl).toBe('http://127.0.0.1:4000');
        // No local fallthrough: the remote clone's client is NOT the default origin one.
        expect(client).not.toBe(getSpaCocClient());
    });

    it('routes two different remote clones to two different servers', () => {
        registerCloneBaseUrls([
            { workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' },
            { workspaceId: 'remote-2', baseUrl: 'http://127.0.0.1:4001' },
        ]);
        expect(getCocClientForWorkspace('remote-1').options.baseUrl).toBe('http://127.0.0.1:4000');
        expect(getCocClientForWorkspace('remote-2').options.baseUrl).toBe('http://127.0.0.1:4001');
    });
});

describe('cloneApiBase', () => {
    it('returns the default local /api base for a local id', () => {
        // jsdom: no remote registered → the default page-origin api base.
        expect(cloneApiBase('local-1')).toBe('/api');
    });

    it('returns an absolute remote REST base for a remote id', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(cloneApiBase('remote-1')).toBe('http://127.0.0.1:4000/api');
    });

    it('strips a trailing slash on the remote baseUrl before appending /api', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000/' }]);
        expect(cloneApiBase('remote-1')).toBe('http://127.0.0.1:4000/api');
    });
});

describe('remoteCloneApiBase', () => {
    it('returns undefined for a local id so callers keep their relative /api URL', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(remoteCloneApiBase('local-1')).toBeUndefined();
        expect(remoteCloneApiBase(null)).toBeUndefined();
    });

    it('returns the absolute remote REST base for a remote id', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(remoteCloneApiBase('remote-1')).toBe('http://127.0.0.1:4000/api');
    });
});

describe('cloneWsUrlForWorkspace', () => {
    it('builds a page-origin WS URL for a local id', () => {
        expect(cloneWsUrlForWorkspace('/ws', 'local-1')).toMatch(/^ws:\/\/localhost(:\d+)?\/ws$/);
    });

    it('builds a remote WS URL (with verbatim query) for a remote id', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-1', baseUrl: 'http://127.0.0.1:4000' }]);
        expect(cloneWsUrlForWorkspace('/ws/terminal?workspaceId=remote-1', 'remote-1'))
            .toBe('ws://127.0.0.1:4000/ws/terminal?workspaceId=remote-1');
    });
});

describe('a bare project id that exists locally AND on a remote server', () => {
    // Regression: the local "CoC" project (group-coc) loaded its orchestrator chat
    // from ubuntu-arm once that server created its own group-coc project, because
    // the Projects look never set an active route and the only registered clone
    // key for the bare id was the remote one.
    const REMOTE = 'http://127.0.0.1:4001';
    const remoteKey = buildRemoteCloneKey('ubuntu-arm', 'group-coc');
    beforeEach(() => {
        registerCloneBaseUrls([{ workspaceId: 'group-coc', serverId: 'ubuntu-arm', baseUrl: REMOTE }]);
    });

    it('routes local when this server owns the id and nothing selected the remote', () => {
        registerLocalWorkspaceIds(['group-coc', 'ws-local']);
        expect(lookupCloneBaseUrl('group-coc')).toBeUndefined();
        expect(resolveCloneRoute('group-coc')).toEqual({ kind: 'local' });
        expect(cloneApiBase('group-coc')).toBe('/api');
        expect(getCocClientForWorkspace('group-coc')).toBe(getSpaCocClient());
    });

    it('still routes a remote-only id to its server', () => {
        registerLocalWorkspaceIds(['ws-local']);
        expect(lookupCloneBaseUrl('group-coc')).toBe(REMOTE);
    });

    it('routes local when the Projects look has the local project open, before local ids load', () => {
        setProjectRouteForRouting('group-coc');
        expect(lookupCloneBaseUrl('group-coc')).toBeUndefined();
        expect(resolveCloneRoute('group-coc')).toEqual({ kind: 'local' });
    });

    it('routes remote when the Projects look has the remote project open', () => {
        registerLocalWorkspaceIds(['group-coc']);
        setProjectRouteForRouting(remoteKey);
        expect(lookupCloneBaseUrl('group-coc')).toBe(REMOTE);
        setProjectRouteForRouting(null);
        expect(lookupCloneBaseUrl('group-coc')).toBeUndefined();
    });

    it('a selected remote clone (classic look) still wins over the local id', () => {
        registerLocalWorkspaceIds(['group-coc']);
        setActiveCloneForRouting(remoteKey);
        expect(lookupCloneBaseUrl('group-coc')).toBe(REMOTE);
    });

    it('notifies subscribers when the open project changes the route', () => {
        registerLocalWorkspaceIds(['group-coc']);
        const seen: Array<string | undefined> = [];
        const unsubscribe = subscribeCloneBaseUrl('group-coc', baseUrl => seen.push(baseUrl));
        setProjectRouteForRouting(remoteKey);
        setProjectRouteForRouting('group-coc');
        unsubscribe();
        expect(seen).toEqual([REMOTE, undefined]);
    });

    it('routes an unregistered workspace key (a sandbox\'s) to the server it names, and never to this machine', () => {
        registerCloneBaseUrls([{ workspaceId: 'group-coc', serverId: 'ubuntu-arm', baseUrl: REMOTE, cloneKey: remoteKey }]);
        expect(lookupCloneBaseUrl('remote:ubuntu-arm:sandbox-s1')).toBe(REMOTE);
        expect(lookupCloneBaseUrl({ serverId: 'ubuntu-arm', workspaceId: 'sandbox-s1' })).toBe(REMOTE);
        expect(lookupCloneBaseUrl('remote:other:sandbox-s1')).toBeUndefined();
        expect(resolveCloneRoute('remote:other:sandbox-s1')).toEqual({ kind: 'unresolved-remote' });
    });
});

describe('selectionIdForWorkspace', () => {
    it('gives a repo on a connected server its clone key, and keeps local and unknown ids bare', () => {
        registerCloneBaseUrls([{ workspaceId: 'rws', baseUrl: 'http://remote.test', serverId: 'box', cloneKey: buildRemoteCloneKey('box', 'rws') }]);
        registerLocalWorkspaceIds(['loc']);
        expect(selectionIdForWorkspace('rws')).toBe(buildRemoteCloneKey('box', 'rws'));
        expect(selectionIdForWorkspace(buildRemoteCloneKey('box', 'rws'))).toBe(buildRemoteCloneKey('box', 'rws'));
        expect(selectionIdForWorkspace('loc')).toBe('loc');
        expect(selectionIdForWorkspace('unknown')).toBe('unknown');
    });
});
