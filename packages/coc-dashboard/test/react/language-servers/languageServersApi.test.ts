/**
 * languageServersApi — workspace-scoped routing and request shape.
 *
 * Language-server configuration belongs to the host that owns the files. These
 * tests pin that every call is addressed to the owning workspace's client, so a
 * remote clone never reads or writes the local host's configuration.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { create, toBinary } from '@bufbuild/protobuf';
import { LanguageServerRejectionSchema } from '@plusplusoneplusplus/coc-api';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
} from '../../../src/react/repos/cloneRegistry';
import {
    languageServersApi,
    parseLanguageServerRejection,
} from '../../../src/react/features/language-servers/languageServersApi';

const REMOTE_WS = 'ws-remote-lsp';
const REMOTE_BASE = 'http://127.0.0.1:4002';
const LOCAL_WS = 'ws-local-lsp';

const CONFIG = { languageServers: { status: 'missing' } };
const RPC = '/rpc/coc.v1.ExtensionService/';

interface Call { url: string; method: string; body: unknown }

function makeFetchSpy(calls: Call[], responder?: (url: string) => Partial<Response> | undefined) {
    return vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({
            url,
            method: init?.method ?? 'GET',
            body: init?.body ? JSON.parse(typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array)) : undefined,
        });
        const custom = responder?.(url);
        if (custom) {
            return Promise.resolve(custom as Response);
        }
        return Promise.resolve(new Response(JSON.stringify(CONFIG), { headers: { 'content-type': 'application/json' } }));
    });
}

describe('languageServersApi', () => {
    let calls: Call[];

    beforeEach(() => {
        calls = [];
        resetCloneRegistryForTests();
        vi.stubGlobal('fetch', makeFetchSpy(calls));
    });

    afterEach(() => {
        resetCloneRegistryForTests();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('reads and writes a remote clone config against the owning host', async () => {
        registerCloneBaseUrls([{ workspaceId: REMOTE_WS, baseUrl: REMOTE_BASE }]);

        await languageServersApi.get(REMOTE_WS);
        await languageServersApi.update(REMOTE_WS, { definitions: [] });

        expect(calls).toHaveLength(2);
        for (const call of calls) {
            expect(call.url.startsWith(REMOTE_BASE)).toBe(true);
            expect(call.body).toMatchObject({ repoId: REMOTE_WS });
        }
        expect(calls[0].url).toBe(`${REMOTE_BASE}${RPC}GetLanguageServers`);
        expect(calls[1].url).toBe(`${REMOTE_BASE}${RPC}UpdateLanguageServers`);
        expect(calls[1].body).toEqual({ repoId: REMOTE_WS, languageServers: {}, updateMask: 'definitions' });
    });

    it('keeps a local (unregistered) workspace on the local origin', async () => {
        await languageServersApi.get(LOCAL_WS);

        expect(calls[0].url.startsWith(REMOTE_BASE)).toBe(false);
        expect(calls[0].url).toBe(`${RPC}GetLanguageServers`);
        expect(calls[0].body).toEqual({ repoId: LOCAL_WS });
    });

    it('does not leak one workspace config request onto another workspace host', async () => {
        registerCloneBaseUrls([{ workspaceId: REMOTE_WS, baseUrl: REMOTE_BASE }]);

        await languageServersApi.get(REMOTE_WS);
        await languageServersApi.get(LOCAL_WS);

        expect(calls[0].url.startsWith(REMOTE_BASE)).toBe(true);
        expect(calls[1].url.startsWith(REMOTE_BASE)).toBe(false);
    });

    it('sends a replace (no update mask) with the submitted definitions', async () => {
        const definitions = [{
            id: 'fixture',
            displayName: 'Fixture',
            languageIds: ['plaintext'],
            filePatterns: ['**/*.txt'],
            command: 'fixture-server',
            args: ['--stdio'],
            rootMarkers: ['.git'],
        }];

        await languageServersApi.replace(LOCAL_WS, { definitions });

        expect(calls[0].url).toBe(`${RPC}UpdateLanguageServers`);
        expect(calls[0].body).toEqual({ repoId: LOCAL_WS, languageServers: { definitions } });
    });

    it('surfaces a rejected write as field errors plus the last valid config', async () => {
        const detail = create(LanguageServerRejectionSchema, {
            errors: [{ field: 'definitions.0.command', message: 'command is required' }],
            searchPaths: ['~/bin'],
        });
        const rejection = {
            code: 'invalid_argument',
            message: 'Invalid language-server configuration',
            details: [{
                type: 'coc.v1.LanguageServerRejection',
                value: btoa(String.fromCharCode(...toBinary(LanguageServerRejectionSchema, detail))).replace(/=+$/, ''),
            }],
        };
        vi.stubGlobal('fetch', makeFetchSpy(calls, () =>
            new Response(JSON.stringify(rejection), { status: 400, headers: { 'content-type': 'application/json' } })));

        const error = await languageServersApi.replace(LOCAL_WS, { definitions: [] }).catch((e: unknown) => e);

        expect(parseLanguageServerRejection(error)).toEqual({
            errors: [{ field: 'definitions.0.command', message: 'command is required' }],
            config: { definitions: [], searchPaths: ['~/bin'] },
        });
        expect(parseLanguageServerRejection(new Error('offline'))).toBeNull();
    });
});
