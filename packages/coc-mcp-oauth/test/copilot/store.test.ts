import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { nullLogger } from '@plusplusoneplusplus/coc-core';
import { createCopilotMcpOAuthStore, getMcpOauthCacheDir } from '../../src';

const SERVER_URL = 'https://mcp.example.com/v1';
const NOW_SEC = Math.floor(Date.now() / 1000);

let tmpHome: string;

function seed(hash: string, tokens: Record<string, unknown>, serverUrl = SERVER_URL): void {
    const dir = getMcpOauthCacheDir(tmpHome);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${hash}.json`), JSON.stringify({ serverUrl }));
    fs.writeFileSync(path.join(dir, `${hash}.tokens.json`), JSON.stringify(tokens));
}

beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-store-'));
});

afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('createCopilotMcpOAuthStore', () => {
    it('names its provider and cache directory', () => {
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome });
        expect(store.provider).toBe('copilot');
        expect(store.location).toBe(path.join(tmpHome, '.copilot', 'mcp-oauth-config'));
    });

    it('reports status and hands out a valid access token', () => {
        seed('a', { accessToken: 'fixture-access', expiresAt: NOW_SEC + 3600, refreshToken: 'fixture-refresh' });
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome });
        expect(store.getAuthInfo(SERVER_URL, 'http')).toEqual({
            status: 'authenticated', expiresAt: NOW_SEC + 3600, hasRefreshToken: true,
        });
        expect(store.getAccessToken(SERVER_URL)).toBe('fixture-access');
    });

    it('treats stdio servers as not requiring OAuth and unknown URLs as unknown', () => {
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome });
        expect(store.getAuthInfo(undefined, 'stdio').status).toBe('not-required');
        expect(store.getAuthInfo('https://other.example.com', 'sse').status).toBe('unknown');
        expect(store.getAccessToken('https://other.example.com')).toBeUndefined();
    });

    it('withholds an expired token', () => {
        seed('a', { accessToken: 'fixture-access', expiresAt: NOW_SEC - 10 });
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome });
        expect(store.getAuthInfo(SERVER_URL).status).toBe('expired');
        expect(store.getAccessToken(SERVER_URL)).toBeUndefined();
    });

    it('clear removes the server entries and leaves others', () => {
        seed('a', { accessToken: 'one' });
        seed('b', { accessToken: 'two' }, 'https://other.example.com');
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome });
        expect(store.clear(SERVER_URL)).toBe(true);
        expect(store.clear(SERVER_URL)).toBe(false);
        expect(store.getAuthInfo(SERVER_URL).status).toBe('unknown');
        expect(store.getAccessToken('https://other.example.com')).toBe('two');
    });

    it('maintain deduplicates and honours skipServerUrls', async () => {
        seed('old', { accessToken: 'old', expiresAt: NOW_SEC + 3600 });
        seed('new', { accessToken: 'new', expiresAt: NOW_SEC + 7200 });
        const store = createCopilotMcpOAuthStore({ homeDir: tmpHome, logger: nullLogger });
        expect((await store.maintain!({ skipServerUrls: [SERVER_URL] })).dedup.duplicatesRemoved).toBe(0);
        expect((await store.maintain!()).dedup).toEqual({ groups: 1, duplicatesRemoved: 1 });
        expect(store.getAccessToken(SERVER_URL)).toBe('new');
    });
});
