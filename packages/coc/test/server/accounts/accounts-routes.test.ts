import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import { registerAccountsRoutes } from '../../../src/server/accounts/accounts-routes';
import { AccountsService } from '../../../src/server/accounts/accounts-service';
import type { Route } from '../../../src/server/types';

describe('accounts routes', () => {
    let dataDir: string;
    let server: http.Server;
    let base: string;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-accounts-routes-'));
        const service = new AccountsService(dataDir, {
            fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'me' }) }),
            runAz: async () => JSON.stringify([{ id: 's', tenantId: 't', isDefault: true, user: { name: 'a@b.test', type: 'user' } }]),
            clientId: () => undefined,
            listGhAccounts: async () => [{ host: 'github.com', login: 'me' }],
            readGhToken: async () => 'gho_cli',
        });
        const routes: Route[] = [];
        registerAccountsRoutes(routes, dataDir, service);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const call = async (method: string, pathname: string, body?: unknown) => {
        const res = await fetch(`${base}${pathname}`, {
            method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };

    it('adds, lists, binds, sets rules and removes accounts without exposing tokens', async () => {
        expect((await call('GET', '/api/accounts')).body).toEqual({ accounts: [], rules: [], bindings: [], githubSignIn: false });
        expect((await call('POST', '/api/accounts/github/token', { token: 'ghp_secret' })).body).toMatchObject({ login: 'me' });
        expect((await call('POST', '/api/accounts/github/token', {})).status).toBe(400);
        expect((await call('GET', '/api/accounts/ado/cli-accounts')).body).toEqual({ accounts: [expect.objectContaining({ upn: 'a@b.test' })] });
        expect((await call('POST', '/api/accounts/ado', { upn: 'a@b.test', tenant: 't' })).status).toBe(200);

        const rules = await call('PUT', '/api/accounts/rules', { rules: [{ pattern: 'github.com/acme', login: 'me' }] });
        expect(rules.body.rules).toEqual([{ pattern: 'github.com/acme', login: 'me' }]);
        expect((await call('PUT', '/api/accounts/rules', { rules: [{ pattern: '', login: 'me' }] })).status).toBe(400);

        const bound = await call('PUT', '/api/accounts/bindings', { scope: 'repo', key: 'ws', host: 'github.com', login: 'me' });
        expect(bound.body.bindings).toEqual([{ scope: 'repo', key: 'ws', host: 'github.com', login: 'me' }]);
        expect((await call('PUT', '/api/accounts/bindings', { scope: 'nope' })).status).toBe(400);

        const list = await call('GET', '/api/accounts');
        expect(JSON.stringify(list.body)).not.toContain('ghp_secret');
        expect(list.body.accounts.map((a: { id: string; isDefault: boolean }) => [a.id, a.isDefault])).toEqual([
            ['github:github.com:me', true],
            ['ado:dev.azure.com:a@b.test:t', true],
        ]);

        expect((await call('POST', `/api/accounts/${encodeURIComponent('ado:dev.azure.com:a@b.test:t')}/default`)).status).toBe(200);
        expect((await call('DELETE', `/api/accounts/${encodeURIComponent('github:github.com:me')}`)).status).toBe(204);
        expect((await call('DELETE', '/api/accounts/unknown')).status).toBe(404);
        expect((await call('GET', '/api/accounts/sign-in/nope')).status).toBe(404);
    });

    it('explains that GitHub sign-in is not set up', async () => {
        const res = await call('POST', '/api/accounts/github/sign-in', {});
        expect(res.status).toBe(502);
        expect(res.body.error).toMatch(/COC_GITHUB_CLIENT_ID/);
    });
    it('imports GitHub CLI sign-ins without returning tokens', async () => {
        const res = await call('POST', '/api/accounts/github/import-gh-cli', {});
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ imported: [expect.objectContaining({ login: 'me', source: 'gh-cli' })], failed: [] });
        expect(JSON.stringify(res.body)).not.toContain('gho_cli');
    });
});
