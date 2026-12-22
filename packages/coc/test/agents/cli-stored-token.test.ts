import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Writable } from 'stream';
import pino from 'pino';
import { readCliStoredToken, resolveCliStoredToken } from '../../src/agents/cli-stored-token';
import { initSDKLogger, resetSDKLogger } from '../../src/agents/logger';

describe('readCliStoredToken', () => {
    let home: string;
    const write = (config: string) => {
        fs.mkdirSync(path.join(home, '.copilot'), { recursive: true });
        fs.writeFileSync(path.join(home, '.copilot', 'config.json'), config);
    };

    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-token-')); });
    afterEach(() => {
        resetSDKLogger();
        fs.rmSync(home, { recursive: true, force: true });
    });

    const base = {
        lastLoggedInUser: { host: 'https://github.com', login: 'alice' },
    };

    it('reads the last logged-in account token from authTokens, tolerating JSONC comments', () => {
        write('// managed\n' + JSON.stringify({
            ...base,
            authTokens: {
                'https://github.com:alice:github': { token: 'gho_abc123' },
                'https://github.com:bob:github': { token: 'gho_other' },
            },
        }));
        expect(readCliStoredToken({}, home)).toBe('gho_abc123');
    });

    it('falls back to the bare account key and legacy copilotTokens', () => {
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:alice': { token: 'ghu_bare' } } }));
        expect(readCliStoredToken({}, home)).toBe('ghu_bare');
        write(JSON.stringify({ ...base, copilotTokens: { 'https://github.com:alice': 'gho_legacy' } }));
        expect(readCliStoredToken({}, home)).toBe('gho_legacy');
    });

    it('ignores other accounts and missing files but rejects malformed credentials', () => {
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:bob': { token: 'gho_bob' } } }));
        expect(readCliStoredToken({}, home)).toBeUndefined();
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:alice': { token: 'not a token' } } }));
        expect(() => readCliStoredToken({}, home)).toThrow('invalid credentials');
        write('{ not json');
        expect(() => readCliStoredToken({}, home)).toThrow('invalid credentials');
        fs.rmSync(path.join(home, '.copilot'), { recursive: true });
        expect(readCliStoredToken({}, home)).toBeUndefined();
    });

    it('defers to explicit environment tokens', () => {
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:alice': { token: 'gho_abc' } } }));
        expect(readCliStoredToken({ GH_TOKEN: 'gho_env' }, home)).toBeUndefined();
    });

    it('rejects oversized config and malformed selected accounts', () => {
        write(' '.repeat(1024 * 1024 + 1));
        expect(() => readCliStoredToken({}, home)).toThrow('invalid credentials');
        write(JSON.stringify({ lastLoggedInUser: { host: '', login: 'fixture' } }));
        expect(() => readCliStoredToken({}, home)).toThrow('invalid credentials');
    });

    it('does not substitute a legacy token when the primary credential is invalid', () => {
        write(JSON.stringify({
            ...base,
            authTokens: { 'https://github.com:alice:github': { token: 'invalid fixture' } },
            copilotTokens: { 'https://github.com:alice': 'gho_fixture' },
        }));
        expect(() => readCliStoredToken({}, home)).toThrow('invalid credentials');
    });

    it('honors COPILOT_HOME', () => {
        const alt = path.join(home, 'alt');
        fs.mkdirSync(alt);
        fs.writeFileSync(path.join(alt, 'config.json'), JSON.stringify({
            ...base, authTokens: { 'https://github.com:alice': { token: 'gho_alt' } },
        }));
        expect(readCliStoredToken({ COPILOT_HOME: alt }, home)).toBe('gho_alt');
    });

    function runtime(type: string | undefined) {
        const start = vi.fn().mockResolvedValue(undefined);
        const stop = vi.fn().mockResolvedValue(undefined);
        const getCurrentAuth = vi.fn().mockResolvedValue({ authInfo: type ? { type } : undefined });
        const client = { start, stop, rpc: { account: { getCurrentAuth } } };
        return { client, start, stop, getCurrentAuth };
    }

    it.each(['user', 'env', 'token', 'hmac'])('preserves runtime %s credentials before reading config', async type => {
        write('{ invalid json');
        const probe = runtime(type);
        expect(await resolveCliStoredToken(() => probe.client, {}, home)).toBeUndefined();
        expect(probe.stop).toHaveBeenCalledOnce();
    });

    it.each(['gh-cli', undefined])('uses the selected file account when runtime auth is %s', async type => {
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:alice:github': { token: 'gho_fixture' } } }));
        const probe = runtime(type);
        expect(await resolveCliStoredToken(() => probe.client, {}, home)).toBe('gho_fixture');
        expect(probe.start).toHaveBeenCalledOnce();
        expect(probe.getCurrentAuth).toHaveBeenCalledOnce();
        expect(probe.stop).toHaveBeenCalledOnce();
    });

    it('leaves gh fallback intact when the selected file account has no token', async () => {
        write(JSON.stringify(base));
        const probe = runtime('gh-cli');
        expect(await resolveCliStoredToken(() => probe.client, {}, home)).toBeUndefined();
        expect(probe.stop).toHaveBeenCalledOnce();
    });

    it('does not probe for ambient auth, in-process runtimes, or missing config', async () => {
        const create = vi.fn();
        expect(await resolveCliStoredToken(create, {}, home)).toBeUndefined();
        write(JSON.stringify(base));
        for (const env of [{ GH_TOKEN: 'gho_fixture' }, { COPILOT_SDK_AUTH_TOKEN: 'gho_fixture' }, { COPILOT_SDK_DEFAULT_CONNECTION: 'inprocess' }]) {
            expect(await resolveCliStoredToken(create, env, home)).toBeUndefined();
        }
        expect(create).not.toHaveBeenCalled();
    });

    it('surfaces invalid file credentials rather than falling back to gh', async () => {
        write('{ invalid json');
        const probe = runtime('gh-cli');
        const create = vi.fn(() => probe.client);
        await expect(resolveCliStoredToken(create, {}, home)).rejects.toThrow('invalid credentials');
        expect(create).toHaveBeenCalledOnce();
        expect(probe.stop).toHaveBeenCalledOnce();
    });

    it('does not retry a credential config error from client creation', async () => {
        write('{ invalid json');
        const probe = runtime('gh-cli');
        const create = vi.fn(() => {
            readCliStoredToken({}, home);
            return probe.client;
        });
        await expect(resolveCliStoredToken(create, {}, home)).rejects.toThrow('invalid credentials');
        expect(create).toHaveBeenCalledOnce();
    });

    it.each(['start', 'getCurrentAuth'] as const)('retries a failed %s with a fresh stopped probe', async phase => {
        write(JSON.stringify({ ...base, authTokens: { 'https://github.com:alice:github': { token: 'gho_fixture' } } }));
        const first = runtime('gh-cli');
        const second = runtime('gh-cli');
        first[phase].mockRejectedValue(new Error('temporary error'));
        const create = vi.fn().mockReturnValueOnce(first.client).mockImplementationOnce(() => {
            expect(first.stop).toHaveBeenCalledOnce();
            return second.client;
        });
        expect(await resolveCliStoredToken(create, {}, home)).toBe('gho_fixture');
        expect(create).toHaveBeenCalledTimes(2);
        expect(second.stop).toHaveBeenCalledOnce();
    });

    it('retries a client creation failure', async () => {
        write(JSON.stringify(base));
        const probe = runtime('gh-cli');
        const create = vi.fn().mockRejectedValueOnce(new Error('temporary error')).mockResolvedValueOnce(probe.client);
        expect(await resolveCliStoredToken(create, {}, home)).toBeUndefined();
        expect(create).toHaveBeenCalledTimes(2);
        expect(probe.stop).toHaveBeenCalledOnce();
    });

    it('rethrows the second client creation error after retrying', async () => {
        write(JSON.stringify(base));
        const error = new Error('Copilot CLI runtime not found');
        const create = vi.fn().mockRejectedValueOnce(new Error('temporary error')).mockRejectedValueOnce(error);
        await expect(resolveCliStoredToken(create, {}, home)).rejects.toBe(error);
        expect(create).toHaveBeenCalledTimes(2);
    });

    it('preserves runtime credentials after a retry', async () => {
        write('{ invalid json');
        const first = runtime('gh-cli');
        const second = runtime('user');
        first.start.mockRejectedValue(new Error('temporary error'));
        const create = vi.fn().mockReturnValueOnce(first.client).mockReturnValueOnce(second.client);
        expect(await resolveCliStoredToken(create, {}, home)).toBeUndefined();
        expect(second.stop).toHaveBeenCalledOnce();
    });

    it('logs safe error details when both probes fail without leaking secrets', async () => {
        write(JSON.stringify(base));
        let logs = '';
        initSDKLogger(pino({ level: 'debug' }, new Writable({
            write(chunk, _encoding, done) { logs += String(chunk); done(); },
        })));
        const first = runtime('gh-cli');
        const second = runtime('gh-cli');
        const secret = 'gho_private_fixture';
        const error = Object.assign(new Error(`CLI server exited with code 3\nstderr: config content ${secret}`), {
            code: 'ECONNRESET',
            cause: Object.assign(new Error(`credential ${secret}`), { code: secret, name: secret }),
        });
        first.getCurrentAuth.mockRejectedValue(error);
        second.start.mockRejectedValue(Object.assign(new Error(secret), { code: secret, name: secret }));
        const create = vi.fn().mockReturnValueOnce(first.client).mockReturnValueOnce(second.client);
        await expect(resolveCliStoredToken(create, {}, home)).rejects.toThrow('Copilot runtime authentication discovery failed.');
        expect(create).toHaveBeenCalledTimes(2);
        expect(first.stop).toHaveBeenCalledOnce();
        expect(second.stop).toHaveBeenCalledOnce();
        const entries = logs.trim().split('\n').map(line => JSON.parse(line));
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({ attempt: 1, phase: 'getCurrentAuth', error: { type: 'Error', code: 'ECONNRESET', reason: 'runtime-exited', exitCode: 3, cause: { type: 'Error' } } });
        expect(entries[1]).toMatchObject({ attempt: 2, phase: 'start', error: { type: 'Error' } });
        expect(logs).not.toContain(secret);
        expect(logs).not.toContain('config content');
        expect(logs).not.toContain('credential');
    });

    it('does not retry if a failed probe cannot be stopped', async () => {
        write(JSON.stringify(base));
        const probe = runtime('gh-cli');
        probe.start.mockRejectedValue(new Error('failed'));
        probe.stop.mockRejectedValue(new Error('failed to stop'));
        const create = vi.fn(() => probe.client);
        await expect(resolveCliStoredToken(create, {}, home)).rejects.toThrow('probe could not be stopped');
        expect(create).toHaveBeenCalledOnce();
    });

    it('bounds each stalled discovery and closes both probes', async () => {
        vi.useFakeTimers();
        try {
            write(JSON.stringify(base));
            const first = runtime('gh-cli');
            const second = runtime('gh-cli');
            first.start.mockImplementation(() => new Promise(() => {}));
            second.start.mockImplementation(() => new Promise(() => {}));
            const create = vi.fn().mockReturnValueOnce(first.client).mockReturnValueOnce(second.client);
            const result = resolveCliStoredToken(create, {}, home);
            const rejection = expect(result).rejects.toThrow('authentication discovery failed');
            await vi.advanceTimersByTimeAsync(20_000);
            await rejection;
            expect(first.stop).toHaveBeenCalledOnce();
            expect(second.stop).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });
});
