/**
 * N-API boundary tests for MCP OAuth token storage.
 *
 * The store semantics — keys, lookups, status, and the exact bytes `clear`
 * writes — are pinned against the TypeScript they replaced by
 * `rust/core/tests/mcp_oauth.rs`. What is only testable here is the crossing:
 * camelCase fields, `null` for absence, header order, synchronous results,
 * and a JavaScript secret reader called (and its exceptions surfaced) from
 * Rust.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadNativeMcpOAuth, nativeMcpOAuthStatus } from '../src/mcp-oauth';

const addon = loadNativeMcpOAuth();
const URL = 'http://127.0.0.1:8765/mcp';
const NOW = 1_797_000_000_000;
const KEY = 'fixture|c52143f84584caf9';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-boundary-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('free functions', () => {
    it('reports the capability as loaded', () => {
        expect(nativeMcpOAuthStatus().loaded).toBe(true);
    });

    it('hashes headers in the order given', () => {
        expect(addon.mcpServerStoreKey('fixture', 'http', URL)).toBe(KEY);
        expect(addon.mcpServerStoreKey('fixture', 'http', URL, [])).toBe(KEY);
        const ab = addon.mcpServerStoreKey('s', 'http', URL, [{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
        const ba = addon.mcpServerStoreKey('s', 'http', URL, [{ name: 'b', value: '2' }, { name: 'a', value: '1' }]);
        expect(ab).not.toBe(ba);
    });

    it('returns null for an absent OS secret, synchronously', () => {
        const value = addon.readOsSecret(`coc-native-mcp-oauth-${process.pid}`, 'nobody');
        expect(value).toBeNull();
    });

    it('reads the Copilot cache with camelCase fields', () => {
        const dir = path.join(home, 'cache');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'h.json'), JSON.stringify({ serverUrl: URL }));
        fs.writeFileSync(path.join(dir, 'h.tokens.json'), JSON.stringify({ accessToken: 't', expiresAt: 4e9, refreshToken: 'r' }));
        const auth = addon.readCopilotMcpServerAuth(dir, NOW, URL);
        expect(auth).not.toBeInstanceOf(Promise);
        expect(auth.info).toEqual({ status: 'authenticated', expiresAt: 4e9, hasRefreshToken: true });
        expect(auth.accessToken).toBe('t');
        expect(addon.readCopilotMcpServerAuth(dir, NOW, undefined, 'stdio').info.status).toBe('not-required');
        expect(addon.clearCopilotMcpServerAuth(dir, URL)).toBe(true);
        expect(fs.readdirSync(dir)).toEqual([]);
    });
});

describe('store classes', () => {
    it('calls the injected reader with service and account, through the cache', () => {
        const calls: string[][] = [];
        const store = new addon.ClaudeMcpOAuthStore(
            { file: path.join(home, '.credentials.json'), platform: 'darwin', defaultUsername: 'u' },
            (service: string, account: string) => {
                calls.push([service, account]);
                return JSON.stringify({ mcpOAuth: { [KEY]: { serverName: 'fixture', serverUrl: URL, accessToken: 'k', expiresAt: NOW + 3_600_000 } } });
            },
        );
        expect(store.location).toBe(`Keychain: Claude Code-credentials (fallback ${path.join(home, '.credentials.json')})`);
        expect(store.getAccessToken(NOW, URL, 'fixture')).toBe('k');
        expect(store.getAuthInfo(NOW, URL, 'http', 'fixture').status).toBe('authenticated');
        expect(calls).toEqual([['Claude Code-credentials', 'u']]);
    });

    it('surfaces the exception an injected reader throws', () => {
        const store = new addon.CodexMcpOAuthStore({ file: path.join(home, 'c.json'), platform: 'linux' }, () => {
            throw new TypeError('reader failed');
        });
        expect(() => store.getAccessToken(NOW, URL, 'fixture')).toThrow(TypeError);
        expect(() => store.getAccessToken(NOW, URL, 'fixture')).toThrow('reader failed');
    });

    it('rejects a clear it cannot write with an Error', () => {
        const dir = path.join(home, 'ro');
        fs.mkdirSync(dir);
        const file = path.join(dir, '.credentials.json');
        fs.writeFileSync(file, JSON.stringify({ k: { server_url: URL } }));
        const store = new addon.CodexMcpOAuthStore({ file, platform: 'win32' });
        if (process.platform !== 'win32' && process.getuid?.() !== 0) {
            fs.chmodSync(dir, 0o500);
            try {
                expect(() => store.clear(URL)).toThrow();
            } finally {
                fs.chmodSync(dir, 0o700);
            }
        }
        expect(store.clear(URL)).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({});
    });
});
