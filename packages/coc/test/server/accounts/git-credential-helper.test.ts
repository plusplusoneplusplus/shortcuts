import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gitCredentialHelperEnv, parseCredentialRequest } from '@plusplusoneplusplus/coc-native';
import { ServerChangeFeed } from '../../../src/server/rpc/change-feed';
import { resetAccountsServicesForTests } from '../../../src/server/accounts/accounts-service';
import {
    applyAgentGitCredentials,
    credentialForRequest,
    keepGitRootsCurrent,
    resetAgentGitCredentialsForTests,
    startAgentGitCredentials,
    runGitCredentialHelper,
    writeGitRootsMap,
} from '../../../src/server/accounts/git-credential-helper';

describe('git credential helper for agents', () => {
    let dataDir: string;
    const root = path.join(os.tmpdir(), 'coc-helper-repo');
    const workspaces = [
        { id: 'ws-app', name: 'app', rootPath: root, remoteUrl: 'https://github.com/acme/app.git' },
        { id: 'group-one', name: 'One', rootPath: '/unused' },
    ];
    const store = { getWorkspaces: async () => workspaces as never };
    const gh = (login: string) => ({ id: `github:github.com:${login}`, provider: 'github', host: 'github.com', login, source: 'pat', addedAt: '2026-01-01T00:00:00Z' });

    function writeAccounts(file: object, secrets: Record<string, string>) {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [], defaults: {}, rules: [], bindings: [], ...file }));
        fs.writeFileSync(path.join(dataDir, 'accounts-secrets.json'), JSON.stringify(secrets));
    }

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-helper-'));
        resetAccountsServicesForTests();
        resetAgentGitCredentialsForTests();
    });
    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
        resetAccountsServicesForTests();
        resetAgentGitCredentialsForTests();
    });

    it('parses the credential protocol', () => {
        expect(parseCredentialRequest('protocol=https\nhost=github.com\npath=acme/app.git\n\n')).toEqual({ protocol: 'https', host: 'github.com', path: 'acme/app.git' });
    });

    it('answers with the account chosen for the repo the command runs in', async () => {
        fs.mkdirSync(path.join(dataDir, 'repos', 'group-one'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', 'group-one', 'group.json'), JSON.stringify({ name: 'One', members: ['ws-app'] }));
        writeAccounts({
            accounts: [gh('me'), gh('work'), gh('oss')],
            defaults: { 'github.com': 'me' },
            rules: [{ pattern: 'github.com/octo', login: 'oss' }],
            bindings: [{ scope: 'project', key: 'group-one', host: 'github.com', login: 'work' }],
        }, { 'github:github.com:me': 'ghp_me', 'github:github.com:work': 'gho_work', 'github:github.com:oss': 'gho_oss' });
        await writeGitRootsMap(dataDir, store);
        const topLevel = async (cwd: string) => (cwd.startsWith(root) ? root : undefined);
        const ask = (p: string, cwd: string) => credentialForRequest(dataDir, { protocol: 'https', host: 'github.com', path: p }, cwd, { topLevel });

        expect(await ask('acme/app.git', path.join(root, 'src'))).toEqual({ username: 'work', password: 'gho_work' });
        expect(await ask('octo/lib.git', '/tmp/elsewhere')).toEqual({ username: 'oss', password: 'gho_oss' });
        expect(await ask('acme/other.git', '/tmp/elsewhere')).toEqual({ username: 'me', password: 'ghp_me' });
        expect(await credentialForRequest(dataDir, { protocol: 'http', host: 'github.com' }, root, { topLevel })).toBeUndefined();
        expect(await credentialForRequest(dataDir, { protocol: 'https', host: 'gitlab.example.test', path: 'a/b' }, root, { topLevel })).toBeUndefined();

        let out = '';
        expect(await runGitCredentialHelper(dataDir, 'get', { input: 'protocol=https\nhost=github.com\npath=acme/app.git\n', cwd: root, write: t => { out += t; } }, { topLevel })).toBe(0);
        const workToken = 'gho_work';
        expect(out.split('\n')).toEqual(['username=work', `password=${workToken}`, '']);
        out = '';
        expect(await runGitCredentialHelper(dataDir, 'store', { input: 'protocol=https\nhost=github.com\n', cwd: root, write: t => { out += t; } })).toBe(0);
        expect(out).toBe('');
    });

    it('fails rather than answering for another account when the chosen one has no token', async () => {
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, {});
        await expect(credentialForRequest(dataDir, { protocol: 'https', host: 'github.com', path: 'acme/app.git' }, '/x', { topLevel: async () => undefined }))
            .rejects.toThrow(/me/);
    });

    it('builds helper config entries after any GIT_CONFIG entries already in the environment', () => {
        const env = gitCredentialHelperEnv(['github.com', 'github.com'], { node: '/n/node', cli: "/c/it's/index.js", dataDir: '/d' }, '2');
        expect(env).toEqual({
            GIT_CONFIG_KEY_2: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_2: '',
            GIT_CONFIG_KEY_3: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_3: "!'/n/node' '/c/it'\\''s/index.js' git-credential --data-dir '/d'",
            GIT_CONFIG_KEY_4: 'credential.https://github.com.useHttpPath', GIT_CONFIG_VALUE_4: 'true',
            GIT_CONFIG_COUNT: '5',
        });
        expect(gitCredentialHelperEnv([], { node: 'n', cli: 'c', dataDir: 'd' }, undefined)).toEqual({});
        expect(gitCredentialHelperEnv(['github.com'], { node: 'n', cli: 'c', dataDir: 'd', electron: true }, undefined).GIT_CONFIG_VALUE_1).toMatch(/^!ELECTRON_RUN_AS_NODE=1 'n'/);
    });

    it('applies to the environment for connected GitHub hosts and removes its entries again', async () => {
        const cli = path.join(dataDir, 'index.js');
        fs.writeFileSync(cli, '');
        const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.x', GIT_CONFIG_VALUE_0: 'y' };
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, { 'github:github.com:me': 'ghp_me' });
        await applyAgentGitCredentials(dataDir, cli, env);
        expect(env.GIT_CONFIG_COUNT).toBe('4');
        expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper');
        expect(JSON.stringify(env)).not.toContain('ghp_me');

        writeAccounts({}, {});
        resetAccountsServicesForTests();
        await applyAgentGitCredentials(dataDir, cli, env);
        expect(env).toEqual({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.x', GIT_CONFIG_VALUE_0: 'y' });

        await applyAgentGitCredentials(dataDir, path.join(dataDir, 'missing.js'), env);
        expect(env.GIT_CONFIG_COUNT).toBe('1');
    });

    it('names coc-server when it has the command line, also where its binary is missing', async () => {
        const cli = path.join(dataDir, 'index.js');
        fs.writeFileSync(cli, '');
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, {});
        const helper = async (binary: string) => {
            resetAgentGitCredentialsForTests();
            const env: NodeJS.ProcessEnv = { COC_SERVER_BIN: binary };
            await applyAgentGitCredentials(dataDir, cli, env, true);
            return env.GIT_CONFIG_VALUE_1;
        };
        expect(await helper(cli)).toBe(`!'${cli}' coc -- git-credential --data-dir '${dataDir}'`);
        expect(await helper(path.join(dataDir, 'missing'))).toBe(`!'coc-server' coc -- git-credential --data-dir '${dataDir}'`);
    });

    it('keeps Git off the machine\'s credentials while the accounts file is damaged', async () => {
        const cli = path.join(dataDir, 'index.js');
        fs.writeFileSync(cli, '');
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{');
        const env: NodeJS.ProcessEnv = {};
        await expect(applyAgentGitCredentials(dataDir, cli, env)).rejects.toThrow(/damaged/);
        expect(env).toMatchObject({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper' });
        // Git asks only coc, also where the machine has a helper for one host.
        const machine = path.join(dataDir, 'machine.gitconfig');
        fs.writeFileSync(machine, '[credential]\n\thelper = "!echo password=machine;:"\n[credential "https://git.example.test"]\n\thelper = "!echo password=machine;:"\n');
        const fill = (extra: NodeJS.ProcessEnv) => spawnSync('git', ['credential', 'fill'], {
            cwd: dataDir, encoding: 'utf8', input: 'protocol=https\nhost=git.example.test\nusername=me\n\n',
            env: { ...process.env, GIT_CONFIG_GLOBAL: machine, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', ...extra },
        });
        expect(fill({}).stdout).toContain('password=machine');
        const refused = fill(env);
        expect(refused.status).not.toBe(0);
        expect(refused.stdout).toBe('');

        await expect(credentialForRequest(dataDir, { protocol: 'https', host: 'github.com', path: 'a/b' }, '/x', { topLevel: async () => undefined })).rejects.toThrow(/damaged/);
        writeAccounts({}, {});
        await applyAgentGitCredentials(dataDir, cli, env);
        expect(env).toEqual({});
    });

    it('starts with a damaged accounts file and reports it', async () => {
        fs.writeFileSync(path.join(dataDir, 'accounts.json'), '{');
        const errors: unknown[] = [];
        const dispose = await startAgentGitCredentials(dataDir, store, error => { errors.push(error); });
        dispose();
        expect(errors.map(String).join()).toContain('damaged');
        expect(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8')).toBe('{');
    });

    it('writes nothing into the data dir at startup without a connected GitHub account', async () => {
        const dispose = await startAgentGitCredentials(dataDir, store);
        dispose();
        expect(fs.readdirSync(dataDir)).toEqual([]);
    });

    it('knows a repo added after the start, once a GitHub account is connected', async () => {
        const known: object[] = [workspaces[0]];
        const feed = new ServerChangeFeed();
        const roots = path.join(dataDir, 'accounts-git-roots.json');
        const read = () => (JSON.parse(fs.readFileSync(roots, 'utf8')) as Array<{ repoId: string }>).map(entry => entry.repoId);
        const getWorkspaces = vi.fn(async () => known as never);
        const stop = keepGitRootsCurrent(dataDir, { getWorkspaces }, feed);
        feed.notify('repos');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(fs.readdirSync(dataDir)).toEqual([]);

        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, {});
        feed.notify('chats');
        expect(getWorkspaces).not.toHaveBeenCalled();
        known.push({ id: 'ws-new', name: 'new', rootPath: `${root}-new`, remoteUrl: 'https://github.com/acme/new.git' });
        // Many signals at once.
        for (let i = 0; i < 20; i++) feed.notify('repos');
        await vi.waitFor(() => expect(read()).toEqual(['ws-app', 'ws-new']));

        stop();
        known.pop();
        feed.notify('repos');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(read()).toEqual(['ws-app', 'ws-new']);
    });

    it('writes the roots map at startup when a GitHub account is connected', async () => {
        writeAccounts({ accounts: [gh('me')], defaults: { 'github.com': 'me' } }, { 'github:github.com:me': 'ghp_me' });
        const dispose = await startAgentGitCredentials(dataDir, store);
        dispose();
        expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts-git-roots.json'), 'utf8'))).toEqual([{ root, repoId: 'ws-app' }]);
    });
});
