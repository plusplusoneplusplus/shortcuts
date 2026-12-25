/**
 * Settings must give the same answers and the same files whoever answers the
 * call: coc-server (COC_SERVICE_OWNER_SETTING_SERVICE=server with the accounts
 * store) and a Node server, which saves through it, get the same requests. Runs
 * with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
interface Side { front: RustFront; repo: string; root: string }

const SERVER = { kind: 'SETTING_SCOPE_KIND_SERVER' };
const USER = { kind: 'SETTING_SCOPE_KIND_USER' };
const REPO = { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: '<repo>' };
const PROJECT = { kind: 'SETTING_SCOPE_KIND_PROJECT', id: 'p1' };

describe.skipIf(why !== undefined)(`Rust front settings${why ? ` [skipped: ${why}]` : ''}`, () => {
    let sides: [node: Side, rust: Side];
    let dir: string;

    const post = (side: Side, service: string, method: string, body: Body) => fetch(`${side.front.url}/rpc/coc.v1.${service}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body).replaceAll('<repo>', side.repo),
    });

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-settings-')));
        const start = async (owner: string): Promise<Side> => {
            const front = await startRustFront('127.0.0.1', {
                COC_SERVICE_OWNER_SETTING_SERVICE: owner, COC_STORE_OWNER_SETTINGS: 'server', COC_STORE_OWNER_ACCOUNTS: owner,
            });
            const side = { front, repo: '', root: path.join(dir, owner) };
            fs.mkdirSync(path.join(side.root, 'docs'), { recursive: true });
            const made = await (await post(side, 'ProjectService', 'CreateRepo', { rootPath: side.root, name: 'settings' })).json() as { repo: { id: string } };
            return { ...side, repo: made.repo.id };
        };
        sides = await Promise.all([start('node'), start('server')]);
    }, 180_000);
    afterAll(async () => {
        await Promise.all((sides ?? []).map(side => side.front.close()));
        if (dir) {fs.rmSync(dir, { recursive: true, force: true });}
    });

    /** Text with this side's own paths, port and repo id named. */
    const plain = (side: Side, text: string) => [[side.front.dataDir, '<data>'], [side.root, '<root>'], [side.repo, '<repo>']]
        .reduce((all, [own, name]) => all.replaceAll(JSON.stringify(own).slice(1, -1), name), text)
        .replace(/("(?:serve\.)?port":\s*)\d+/g, '$1"<port>"');
    const files = (side: Side) => Object.fromEntries([
        ...['config.yaml', 'preferences.json', 'providers.json', 'browser-approved-sites.json', 'accounts.json', `repos/${side.repo}/preferences.json`,
            `repos/${side.repo}/tasks-settings.json`, 'repos/p1/preferences.json'].map(name => path.join(side.front.dataDir, name)),
        ...['instructions.md', 'instructions-ask.md'].map(name => path.join(side.root, '.github', 'coc', name)),
    ].map(file => [path.basename(path.dirname(file)).replace(side.repo, '<repo>') + '/' + path.basename(file), fs.existsSync(file) ? plain(side, fs.readFileSync(file, 'utf8')) : null])
        .map(([name, text]) => [String(name).replace(path.basename(side.front.dataDir), '<data>'), text]));

    /** Asks both servers, which must answer alike and leave the same files. */
    const same = async (method: 'GetSettings' | 'UpdateSettings', body: Body, code?: string): Promise<{ values?: Body; revision?: string; restartRequired?: boolean; message?: string }> => {
        const answers = [];
        for (const side of sides) {
            const res = await post(side, 'SettingService', method, body);
            answers.push({ json: JSON.parse(plain(side, await res.text())) as Body, files: files(side) });
        }
        const asked = `${method} ${JSON.stringify(body)}`;
        expect(answers[1], asked).toEqual(answers[0]);
        expect(answers[0].json.code, `${asked}: ${JSON.stringify(answers[0].json)}`).toBe(code);
        return answers[0].json;
    };
    const get = (scope: Body | undefined, keys: string[] = [], code?: string) => same('GetSettings', { scope, keys }, code);
    const save = (scope: Body | undefined, values: Body, removeKeys: string[] = [], code?: string) => same('UpdateSettings', { scope, values, removeKeys }, code);

    it('reads and saves the config file', async () => {
        const first = await get(SERVER);
        expect(first.values).toHaveProperty('serve');
        await get(SERVER, ['serve.port', 'model', 'chat.nope', 'features']);
        expect((await save(SERVER, { 'plugins.enabled': true, timeout: 90 })).values).toMatchObject({ timeout: 90 });
        await get(SERVER, ['plugins.enabled']);
        await save(SERVER, { timeout: 120 }, ['plugins.enabled']);
        await save(SERVER, {}, ['timeout']);
        await save(SERVER, { timeout: -1 }, [], 'invalid_argument');
        await save(SERVER, { timeout: 'x' }, [], 'invalid_argument');
        await save(SERVER, { 'no.such': 1 }, ['nor.this'], 'invalid_argument');
        await save(SERVER, {}, [], 'invalid_argument');
        expect((await get(SERVER)).revision).toBe('3');
    });

    it('keeps a config edited by hand, and says so when it is broken', async () => {
        const write = (text: string) => sides.forEach(side => fs.writeFileSync(path.join(side.front.dataDir, 'config.yaml'), text));
        write('# mine\ntimeout: 45\nserve:\n  theme: dark\n');
        // Taken up with the next save, not before.
        expect((await get(SERVER, ['timeout'])).values).not.toEqual({ timeout: 45 });
        await save(SERVER, { model: 'm-1' });
        write('timeout: [\n');
        await save(SERVER, { model: 'm-2' }, [], 'invalid_argument');
        expect((await get(SERVER, ['model'])).values).toEqual({ model: 'm-1' });
        write('timeout: 45\n');
        await save(SERVER, { model: 'm-3' });
    });

    it('reads and saves user, repo and project preferences', async () => {
        await get(USER);
        await save(USER, { theme: 'dark', nope: 1, activityFilters: { a: 1 } });
        await get(USER, ['theme', 'nope']);
        await save(USER, { diffWordWrap: true }, ['theme']);
        for (const scope of [REPO, PROJECT]) {
            await get(scope);
            await save(scope, { lastEffort: 'high', autoPull: { enabled: true, intervalMinutes: 30 }, sync: { gitRemote: '', intervalMinutes: 5 } });
            await get(scope, ['autoPull', 'gone']);
            await save(scope, { disabledLlmTools: ['web_search'] }, ['autoPull', 'sync']);
            await get(scope);
        }
    });

    it('reads and saves task folders', async () => {
        const keys = ['tasks.folderPaths', 'tasks.hasDefaultFolderPaths', 'tasks.rootPath'];
        await get(REPO, keys);
        await save(REPO, { 'tasks.folderPaths': ['docs'] });
        await save(REPO, { 'tasks.folderPaths': ['docs'], lastEffort: 'low' });
        await get(REPO, [...keys, 'lastEffort']);
        await save(REPO, { 'tasks.folderPaths': [' '] }, [], 'invalid_argument');
        await save(REPO, { 'tasks.folderPaths': ['/nowhere/outside'] }, [], 'permission_denied');
        await save(REPO, { 'tasks.folderPaths': 'docs' }, [], 'invalid_argument');
        await save(REPO, { 'tasks.folderPaths': [1] }, [], 'invalid_argument');
        await save(REPO, { 'tasks.rootPath': '/x' }, [], 'invalid_argument');
        await save(REPO, {}, ['tasks.folderPaths']);
        await get({ ...REPO, id: 'gone' }, keys, 'not_found');
        await save({ ...REPO, id: 'gone' }, { 'tasks.folderPaths': [] }, [], 'not_found');
        await get(USER, keys, 'invalid_argument');
    });

    it('reads and saves integrations and browser sites', async () => {
        const keys = ['integrations.adoOrgUrl', 'integrations.tavilyApiKey', 'integrations.hasTavilyApiKey', 'browser.approvedSites'];
        await get(SERVER, keys);
        const saved = await save(SERVER, { 'integrations.adoOrgUrl': ' https://dev.azure.com/o ', 'integrations.tavilyApiKey': 'tv-key', timeout: 60 });
        expect(JSON.stringify(saved)).not.toContain('tv-key');
        await get(SERVER, [...keys, 'timeout']);
        await save(SERVER, { 'browser.approvedSites': ['https://Docs.Example.com/x', 'example.org'] });
        await save(SERVER, { 'browser.approvedSites': ['ftp://example.com'] }, [], 'invalid_argument');
        await save(SERVER, { 'browser.approvedSites': [1] }, [], 'invalid_argument');
        await save(SERVER, { 'browser.approvedSites': 'x' }, [], 'invalid_argument');
        await save(SERVER, { 'integrations.tavilyApiKey': ' ' }, [], 'invalid_argument');
        await save(SERVER, { 'integrations.hasTavilyApiKey': true }, [], 'invalid_argument');
        await save(SERVER, {}, ['integrations.adoOrgUrl', 'browser.approvedSites']);
        await get(USER, keys);
    });

    it('reads and saves account rules and bindings', async () => {
        await get(SERVER, ['accounts.rules']);
        await save(SERVER, { 'accounts.rules': [{ pattern: 'github.com/acme/*', login: ' me ' }] });
        await save(SERVER, { 'accounts.rules': [{ pattern: ' ', login: 'me' }] }, [], 'invalid_argument');
        await save(SERVER, { 'accounts.rules': [{ pattern: 'x' }] }, [], 'invalid_argument');
        for (const scope of [REPO, PROJECT]) {
            await save(scope, { 'accounts.bindings.GitHub.com': 'me' });
            await get(scope, ['accounts.bindings.github.com', 'accounts.bindings.other.com']);
            await save(scope, { 'accounts.bindings.github.com': 1 }, [], 'invalid_argument');
            await save(scope, { 'accounts.bindings.': 'me' }, [], 'invalid_argument');
        }
        await save(REPO, {}, ['accounts.bindings.github.com']);
        await save(SERVER, {}, ['accounts.rules']);
    });

    it('reads and saves a repo\'s instructions', async () => {
        const keys = ['instructions.base', 'instructions.ask', 'instructions.autopilot'];
        await get(REPO, keys);
        await save(REPO, { 'instructions.base': 'Be brief.\n', 'instructions.ask': '' });
        await get(REPO, keys);
        await save(REPO, { 'instructions.base': 1 }, [], 'invalid_argument');
        await save(REPO, {}, ['instructions.base', 'instructions.autopilot']);
        await get({ ...REPO, id: 'gone' }, keys, 'not_found');
        await get({ ...REPO, id: '' }, keys, 'invalid_argument');
        await get(PROJECT, keys);
    });

    it('refuses a scope that has no settings', async () => {
        await get(undefined, [], 'invalid_argument');
        await get({}, [], 'invalid_argument');
        await get({ ...REPO, id: '' }, [], 'invalid_argument');
        await get({ kind: 'SETTING_SCOPE_KIND_CHAT', id: 'c' }, [], 'unimplemented');
        await save(undefined, { theme: 'dark' }, [], 'invalid_argument');
    });

    it('applies what coc-server saved to the running Node server', async () => {
        await save(SERVER, { 'plugins.enabled': false });
        for (const [enabled, code] of [[true, undefined], [false, 'failed_precondition']] as const) {
            await save(SERVER, { 'plugins.enabled': enabled });
            for (const side of sides) {
                const answer = await (await post(side, 'ExtensionService', 'ListExtensions', { kinds: ['EXTENSION_KIND_PLUGIN'] })).json() as Body;
                expect(answer.code).toBe(code);
            }
        }
    });

    // Last: it changes only the second server.
    it('has one live config, whichever process saves', async () => {
        const [, { front }] = sides;
        const ask = async (method: string, node: boolean, body: Body) => (await fetch(`${front.url}/rpc/coc.v1.SettingService/${method}${node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: SERVER, ...body }),
        })).json() as Promise<{ values: Body; revision: string }>;
        for (const [node, timeout] of [[true, 71], [false, 72], [true, 73]] as const) {
            const saved = await ask('UpdateSettings', node, { values: { timeout } });
            const read = await Promise.all([true, false].map(from => ask('GetSettings', from, { keys: ['timeout'] })));
            expect(read[0]).toEqual(read[1]);
            expect([read[0].values, read[0].revision]).toEqual([{ timeout }, saved.revision]);
        }
    });
});
