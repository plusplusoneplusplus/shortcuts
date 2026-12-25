import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { resetAccountsServicesForTests } from '../../../src/server/accounts/accounts-service';
import { credentialForRequest, resetAgentGitCredentialsForTests } from '../../../src/server/accounts/git-credential-helper';
import { createExecutionServer } from '../../../src/server/index';
import type { ExecutionServer } from '../../../src/server/types';
import { registerRepoFolder } from '../../../src/server/workspaces/repo-registration';

let dir: string;
let dataDir: string;
let store: SqliteProcessStore;
let server: ExecutionServer | undefined;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-new-repo-account-'));
    dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir);
    vi.stubEnv('COC_SECRET_STORE', 'file');
    resetAccountsServicesForTests();
    resetAgentGitCredentialsForTests();
});
afterEach(async () => {
    await server?.close();
    server = undefined;
    store?.close();
    vi.unstubAllEnvs();
    resetAccountsServicesForTests();
    resetAgentGitCredentialsForTests();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it('Git uses the account chosen for a repo that was added to a running server', async () => {
    const gh = (login: string) => ({ id: `github:github.com:${login}`, provider: 'github', host: 'github.com', login, source: 'pat', addedAt: '2026-01-01T00:00:00Z' });
    const accounts = { version: 1, accounts: [gh('me'), gh('work')], defaults: { 'github.com': 'me' }, rules: [], bindings: [] as object[] };
    const save = () => fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(accounts));
    save();
    fs.writeFileSync(path.join(dataDir, 'accounts-secrets.json'), JSON.stringify({ 'github:github.com:me': 'made-up-1', 'github:github.com:work': 'made-up-2' }));
    store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'test.db') });
    server = await createExecutionServer({ port: 0, dataDir, store });

    // Added through a link: Git names the folder behind it.
    fs.mkdirSync(path.join(dir, 'real'));
    const rootPath = path.join(dir, 'app');
    fs.symlinkSync(path.join(dir, 'real'), rootPath, 'junction');
    execFileSync('git', ['init', '-q'], { cwd: rootPath });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: rootPath });
    const repo = await registerRepoFolder(server.store, { rootPath, name: 'app' });
    // What a repo that coc-server added sends to the open pages (front-projects.ts).
    server.wsServer.broadcastProcessEvent({ type: 'workspace-topology-changed', workspaceId: repo.id, action: 'added', timestamp: Date.now() });
    // Written straight to the file: no account change tells the server anything.
    accounts.bindings.push({ scope: 'repo', key: repo.id, host: 'github.com', login: 'work' });
    save();

    const ask = () => credentialForRequest(dataDir, { protocol: 'https', host: 'github.com', path: 'acme/app.git' }, rootPath);
    await vi.waitFor(async () => expect(await ask()).toMatchObject({ username: 'work' }), { timeout: 10_000, interval: 50 });
}, 60_000);
