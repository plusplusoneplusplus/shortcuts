/**
 * `GetServer` must say the same whoever answers: coc-server, which holds the
 * live config, the chats and voice, or Node (`?node`). Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const OWNED = ['STORE_OWNER_SETTINGS', 'SERVICE_OWNER_SERVER_SERVICE', 'SERVICE_OWNER_SETTING_SERVICE'];

describe.skipIf(why !== undefined).each([
    ['the settings', OWNED],
    ['the settings, the chats and voice', [...OWNED, 'STORE_OWNER_SQLITE', 'STORE_OWNER_VOICE']],
])(`Rust front server info with %s${why ? ` [skipped: ${why}]` : ''}`, (_name, owned) => {
    let front: RustFront;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', Object.fromEntries(owned.map(name => [`COC_${name}`, 'server'])));
    }, 120_000);
    afterAll(() => front?.close());
    const get = async (request: object = {}) => (await sameServiceAnswer(front.url, ServerService, 'getServer', request, true) as { server: Record<string, unknown> }).server;

    it('says what Node says', async () => {
        const server = await get();
        expect(server.methods).toContain('coc.v1.ServerService/GetServer');
        expect(server).toMatchObject({ dataDir: front.dataDir, bindAddress: '127.0.0.1', features: { batchReadsGzip: true } });
        expect(server).not.toHaveProperty('voice');
        expect(await get({ readMask: 'dataStats,voice' })).toMatchObject({ dataStats: { backend: 'sqlite' }, voice: { models: expect.any(Array) } });
    });

    it('follows the settings', async () => {
        const save = async (change: object) => {
            const scope = { kind: 'SETTING_SCOPE_KIND_SERVER' };
            const res = await fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope, ...change }),
            });
            expect(res.status).toBe(200);
        };
        await save({ values: { 'serve.serverName': 'Lab', 'chat.usageLimitAutoRetry': false, 'features.gitCommitLookup': true } });
        const server = await get();
        expect(server).toMatchObject({ name: 'Lab', configRevision: '1', features: { gitCommitLookupEnabled: true } });
        expect(server).not.toHaveProperty('usageLimitAutoRetry');
        await save({ removeKeys: ['serve.serverName'] });
        expect((await get()).name).not.toBe('Lab');
    });
});
