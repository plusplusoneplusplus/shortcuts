import { getGitNetworkEnvProvider, gitNetworkEnv } from '@plusplusoneplusplus/coc-native';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resetAccountsServicesForTests } from '../../../src/server/accounts/accounts-service';
import {
    accountContextForRoot,
    gitAuthHeader,
    gitHeaderEnv,
    gitNetworkEnvForRoot,
    registerGitNetworkCredentials,
} from '../../../src/server/accounts/git-credentials';
import { withWslCredentialHelper } from '../../../src/server/sandboxes/sandbox-wsl';

const basic = (token: string) => `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

describe('git credentials from connected accounts', () => {
    let dataDir: string;
    const repoRoot = path.join(os.tmpdir(), 'coc-git-creds-repo');
    const workspaces = [
        { id: 'ws-app', name: 'app', rootPath: repoRoot, remoteUrl: 'https://github.com/acme/app.git' },
        { id: 'group-one', name: 'One', rootPath: '/unused' },
    ];
    const store = { getWorkspaces: async () => workspaces as never };

    function writeAccounts(file: object, secrets: Record<string, string>) {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [], defaults: {}, rules: [], bindings: [], ...file }));
        fs.writeFileSync(path.join(dataDir, 'accounts-secrets.json'), JSON.stringify(secrets), { mode: 0o600 });
    }
    const gh = (login: string) => ({ id: `github:github.com:${login}`, provider: 'github', host: 'github.com', login, source: 'pat', addedAt: '2026-01-01T00:00:00Z' });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-git-creds-'));
        resetAccountsServicesForTests();
    });
    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
        resetAccountsServicesForTests();
    });

    it('builds a Basic header for GitHub and a Bearer header for Azure DevOps', async () => {
        writeAccounts({
            accounts: [gh('me'), { id: 'ado:dev.azure.com:a@b.test:t', provider: 'ado', host: 'dev.azure.com', login: 'a@b.test', tenant: 't', subscription: 's', source: 'azure-cli', addedAt: '2026-01-01T00:00:00Z' }],
            defaults: { 'github.com': 'me', 'dev.azure.com': 'a@b.test' },
        }, { 'github:github.com:me': 'ghp_me' });
        expect(await gitAuthHeader(dataDir, { remoteUrl: 'https://github.com/acme/app.git' })).toBe(basic('ghp_me'));
        const seen: unknown[] = [];
        const header = await gitAuthHeader(dataDir, { remoteUrl: 'https://dev.azure.com/o/p/_git/r' }, {
            adoToken: async options => { seen.push(options?.account); return 'ado_tok'; },
        });
        expect(header).toBe('Authorization: Bearer ado_tok');
        expect(seen).toEqual([{ upn: 'a@b.test', tenant: 't', subscription: 's' }]);
        expect(await gitAuthHeader(dataDir, { remoteUrl: 'https://gitlab.example.test/a/b.git' })).toBeUndefined();
    });

    it('scopes the header to the https host and leaves SSH remotes alone', () => {
        expect(gitHeaderEnv('https://github.com/acme/app.git', 'H')).toEqual({
            GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: 'H',
            GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '', GIT_ASKPASS: '',
        });
        expect(gitHeaderEnv('git@github.com:acme/app.git', 'H')).toBeUndefined();
        expect(gitHeaderEnv('https://github.com/acme/app.git', undefined)).toBeUndefined();
    });

    it('leaves Git no other sign-in for the host of an account, also in WSL', () => {
        const machine = path.join(dataDir, 'machine.gitconfig');
        fs.writeFileSync(machine, '[credential]\n\thelper = "!echo password=machine;:"\n[credential "https://github.com"]\n\thelper = "!echo password=machine;:"\n');
        // What Git asks for after the host refused the header.
        const fill = (host: string, env: Record<string, string> | undefined) => spawnSync('git', ['credential', 'fill'], {
            cwd: dataDir, encoding: 'utf8', input: `protocol=https\nhost=${host}\nusername=me\n\n`,
            env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: machine, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', ...env },
        });
        const account = gitHeaderEnv('https://github.com/acme/app.git', 'H');
        for (const env of [account, withWslCredentialHelper(account, 'C:\\Git\\cmd\\git.exe')]) {
            const refused = fill('github.com', env);
            expect(refused.status).not.toBe(0);
            expect(refused.stdout).not.toContain('password=');
            expect(fill('git.example.test', env).stdout).toContain('password=machine');
        }
        expect(fill('github.com', undefined).stdout).toContain('password=machine');
    });

    it('finds the repo and its only project for a folder, and falls back to origin for unknown folders', async () => {
        fs.mkdirSync(path.join(dataDir, 'repos', 'group-one'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', 'group-one', 'group.json'), JSON.stringify({ name: 'One', members: ['ws-app'] }));
        expect(await accountContextForRoot(dataDir, store, repoRoot + path.sep)).toEqual({
            remoteUrl: 'https://github.com/acme/app.git', repoId: 'ws-app', projectId: 'group-one',
        });
        expect(await accountContextForRoot(dataDir, store, '/elsewhere', async () => 'https://github.com/x/y.git\n')).toEqual({ remoteUrl: 'https://github.com/x/y.git' });
        expect(await accountContextForRoot(dataDir, store, '/elsewhere', async () => { throw new Error('no origin'); })).toBeUndefined();
    });

    it('uses the per-project choice over the host default', async () => {
        fs.mkdirSync(path.join(dataDir, 'repos', 'group-one'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', 'group-one', 'group.json'), JSON.stringify({ name: 'One', members: ['ws-app'] }));
        writeAccounts({
            accounts: [gh('me'), gh('work')],
            defaults: { 'github.com': 'me' },
            bindings: [{ scope: 'project', key: 'group-one', host: 'github.com', login: 'work' }],
        }, { 'github:github.com:me': 'ghp_me', 'github:github.com:work': 'gho_work' });
        expect(await gitNetworkEnvForRoot(dataDir, store, repoRoot)).toMatchObject({ GIT_CONFIG_VALUE_0: basic('gho_work') });
    });

    it('fails rather than falling back when the chosen account has no token', async () => {
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, {});
        await expect(gitNetworkEnvForRoot(dataDir, store, repoRoot)).rejects.toThrow(/me/);
    });

    it('registers the provider Forge uses for fetch/pull/push and unregisters it', async () => {
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, { 'github:github.com:me': 'ghp_me' });
        const dispose = registerGitNetworkCredentials(dataDir, store);
        expect(await gitNetworkEnv(repoRoot)).toMatchObject({ GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: basic('ghp_me') });
        dispose();
        expect(getGitNetworkEnvProvider()).toBeUndefined();
        expect(await gitNetworkEnv(repoRoot)).toEqual({});
    });
});
