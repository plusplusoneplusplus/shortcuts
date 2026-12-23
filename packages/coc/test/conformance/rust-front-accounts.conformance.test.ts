/**
 * The connected accounts must be the same whoever changes and lists them.
 * Three fronts get the same raw HTTP requests: Node owns the account list and
 * `SettingService` (today's default), coc-server owns the list and Node calls
 * it, and coc-server owns both. Answers and files must match byte for byte.
 * No request here reaches a token store or a provider.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromJsonString, toBinary, type DescMessage } from '@bufbuild/protobuf';
import { SettingService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

type Method = 'listAccounts' | 'updateAccount' | 'updateSettings';

const ACCOUNTS = {
    version: 1,
    accounts: [
        // Every field, unknown ones too, in no order.
        { login: 'Mé', id: 'github:github.com:mé', provider: 'github', host: 'github.com', source: 'oauth', later: { b: 1, a: [2] }, displayName: 'M 😀', avatarUrl: 'https://x/y.png', scopes: ['repo', 'read:org'], addedAt: 't' },
        { id: 'pat', provider: 'github', host: 'github.com', login: 'you', source: 'pat', needsSignIn: true, addedAt: 't' },
        { id: 'cli', provider: 'github', host: 'ghe.example.com', login: 'you', source: 'gh-cli', displayName: null, addedAt: 't' },
        { id: 'ado', provider: 'ado', host: 'dev.azure.com', login: 'me@example.com', source: 'azure-cli', tenant: 'T', subscription: 'S', addedAt: 't' },
        { id: 'odd', provider: 'gitlab', host: 'gitlab.com', login: 'x', source: 'magic', addedAt: 't' },
    ],
    defaults: { 'github.com': 'MÉ', 'dev.azure.com': 'me@example.com' },
    rules: [{ pattern: 'github.com/acme/*', login: 'you' }],
    bindings: [{ scope: 'repo', key: 'r1', host: 'github.com', login: 'you' }, { scope: 'project', key: 'p1', host: 'github.com', login: 'Mé' }],
};
const DEFAULT = (id: string) => ({ account: { id, isDefault: true }, updateMask: 'isDefault' });

describe.skipIf(why !== undefined)(`Rust front accounts${why ? ` [skipped: ${why}]` : ''}`, () => {
    let fronts: RustFront[] = [];
    beforeAll(async () => {
        fronts = await Promise.all([
            { COC_STORE_OWNER_ACCOUNTS: 'node', COC_SERVICE_OWNER_SETTING_SERVICE: 'node' },
            { COC_STORE_OWNER_ACCOUNTS: 'server', COC_SERVICE_OWNER_SETTING_SERVICE: 'node' },
            { COC_STORE_OWNER_ACCOUNTS: 'server', COC_SERVICE_OWNER_SETTING_SERVICE: 'server' },
        ].map(env => startRustFront('127.0.0.1', { ...env, COC_SECRET_STORE: 'file' })));
    }, 180_000);
    afterAll(async () => { await Promise.all(fronts.map(front => front.close())); });

    const file = (front: RustFront, name = 'accounts.json') => path.join(front.dataDir, name);
    const store = (content: string | undefined, name?: string) => {
        for (const front of fronts) {
            if (content === undefined) fs.rmSync(file(front, name), { force: true }); else fs.writeFileSync(file(front, name), content);
        }
    };

    /** One request to one front in both codecs: the answers, and the file afterwards. */
    async function send(front: RustFront, method: Method, request: object): Promise<unknown[]> {
        const input = SettingService.method[method].input as DescMessage;
        const proto = Buffer.from(toBinary(input, fromJsonString(input, JSON.stringify(request))));
        const answers: unknown[] = [];
        for (const [type, body] of [['application/json', JSON.stringify(request)], ['application/proto', proto]] as const) {
            const res = await fetch(new URL(`/rpc/coc.v1.SettingService/${SettingService.method[method].name}`, front.url), {
                method: 'POST', headers: { 'content-type': type, 'accept-encoding': 'identity' }, body,
            });
            answers.push(res.status, res.headers.get('content-type'), Buffer.from(await res.arrayBuffer()).toString('latin1'));
        }
        return [...answers, fs.existsSync(file(front)) ? fs.readFileSync(file(front), 'utf8') : 'none'];
    }

    async function same(method: Method, request: object, status = 200): Promise<unknown[]> {
        const [first, ...others] = await Promise.all(fronts.map(front => send(front, method, request)));
        const name = `${method} ${JSON.stringify(request)}`;
        expect([first[0], first[3]], `${name}: ${String(first[2])}`).toEqual([status, status]);
        for (const other of others) {expect(other, name).toEqual(first);}
        return first;
    }

    it('lists the same accounts', async () => {
        await same('listAccounts', {});
        for (const providers of ['{"providers":{"github":{"token":"old"}}}', '{"providers":{"github":{"token":""}}}', '{}', 'null', '{']) {
            store(providers, 'providers.json');
            await same('listAccounts', {});
        }
        store('{"providers":{"github":{"token":"old"}}}', 'providers.json');
        store(JSON.stringify(ACCOUNTS));
        const [, , json] = await same('listAccounts', {});
        expect(json).toContain('"isDefault":true');
        expect(json).not.toContain('legacyGithubToken');
        store('{"accounts":[],"rules":[{"pattern":5}]}');
        await Promise.all(fronts.map(front => send(front, 'listAccounts', {})));
    }, 60_000);

    it('makes the same changes', async () => {
        store(JSON.stringify(ACCOUNTS));
        const [, , , , , , written] = await same('updateAccount', DEFAULT('pat'));
        expect(JSON.parse(written as string)).toMatchObject({ defaults: { 'github.com': 'you' }, accounts: [{ later: { b: 1, a: [2] } }, {}, {}, {}, {}] });
        await same('updateAccount', DEFAULT('ado'));
        await same('updateAccount', DEFAULT('none'), 404);
        await same('updateAccount', { ...DEFAULT('pat'), updateMask: undefined }, 400);
        await same('updateAccount', { ...DEFAULT('pat'), updateMask: 'login' }, 400);
        await same('updateAccount', { ...DEFAULT('') }, 400);
        await same('updateAccount', { account: { id: 'pat' }, updateMask: 'isDefault' }, 400);
        await same('listAccounts', {});
    }, 60_000);

    it('refuses a damaged file the same, and recovers once it is repaired', async () => {
        for (const damaged of ['{', '{"accounts":[{"id":"x","host":"h"}],"defaults":{"h":"me"}}']) {
            store(damaged);
            await same('listAccounts', {}, 500);
        }
        store('{');
        await same('updateAccount', DEFAULT('pat'), 500);
        store(JSON.stringify(ACCOUNTS));
        await same('listAccounts', {});
        await same('listAccounts', {});
        store(undefined);
        await same('listAccounts', {});
    }, 60_000);
});
