import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { decodeKeychainValue, readOsSecret } from '../src/os-secret';
import { createClaudeMcpOAuthStore, createCodexMcpOAuthStore } from '../src';

describe('decodeKeychainValue', () => {
    it('decodes hex-printed JSON and leaves plain values alone', () => {
        const json = '{"mcpOAuth":{}}';
        expect(decodeKeychainValue(Buffer.from(json).toString('hex'))).toBe(json);
        expect(decodeKeychainValue(json)).toBe(json);
        expect(decodeKeychainValue('abcd')).toBe('abcd');
    });
});

describe('readOsSecret', () => {
    it('reads an absent item as undefined, never null or a throw', () => {
        expect(readOsSecret(`coc-mcp-oauth-test-${process.pid}`, 'nobody')).toBeUndefined();
    });
});

describe('secret lookup cache', () => {
    const URL = 'https://mcp.example/v1';

    it('reuses one lookup across calls and forgets it after clear', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-cache-'));
        try {
            const file = path.join(home, '.codex', '.credentials.json');
            fs.mkdirSync(path.dirname(file));
            fs.writeFileSync(file, JSON.stringify({ 'k|1': { server_name: 'n', server_url: URL } }));
            let calls = 0;
            const store = createCodexMcpOAuthStore({
                homeDir: home, platform: 'linux', env: {}, readSecret: () => { calls++; return undefined; },
            });
            store.getAuthInfo(URL, 'http', { name: 'n' });
            store.getAccessToken(URL, { name: 'n' });
            expect(calls).toBe(1);
            expect(store.clear(URL)).toBe(true);
            store.getAccessToken(URL, { name: 'n' });
            expect(calls).toBe(2);
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    it('rethrows what an injected reader throws, uncached', () => {
        let calls = 0;
        const store = createClaudeMcpOAuthStore({
            homeDir: os.tmpdir(), platform: 'darwin', env: { USER: 'u' },
            readSecret: () => { calls++; throw new Error('keychain exploded'); },
        });
        expect(() => store.getAuthInfo(URL)).toThrow('keychain exploded');
        expect(() => store.getAccessToken(URL)).toThrow('keychain exploded');
        expect(calls).toBe(2);
    });

    it('treats a non-string answer from an injected reader as no secret', () => {
        const store = createClaudeMcpOAuthStore({
            homeDir: os.tmpdir(), platform: 'darwin', env: { USER: 'u' },
            readSecret: (() => 42) as unknown as () => string,
        });
        expect(store.getAuthInfo(URL).status).toBe('unknown');
    });
});
