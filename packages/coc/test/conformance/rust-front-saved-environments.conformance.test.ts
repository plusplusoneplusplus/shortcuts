/**
 * Saved environments must give the same answers and the same files asked
 * directly and through the Node server, which passes the calls on, and the ones
 * in the snapshots. No answer has a secret value. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { waitForChange } from '../helpers/watch-changes';
import { expectLogged } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
interface Side { front: RustFront; ids: string[] }

const SECRET = 'n0t-to-be-shown';

describe.skipIf(why !== undefined)(`Rust front saved environments${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let sides: [node: Side, rust: Side];
    let log: unknown[];

    beforeAll(async () => {
        const start = async (): Promise<Side> => ({
            front: await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' }), ids: [],
        });
        sides = await Promise.all([start(), start()]);
    }, 180_000);
    afterAll(async () => { await Promise.all((sides ?? []).map(side => side.front.close())); });

    /** This side's environment ids as `<n>`, and no times. */
    const plain = ({ ids }: Side, text: string) => ids.reduce((all, id, n) => all.replaceAll(id, `<${n}>`), text)
        .replace(/"20\d\d-[^"]*Z"/g, '"<now>"');
    const files = (side: Side) => ['environments.json', 'environments-secrets.json'].map(name => {
        const file = path.join(side.front.dataDir, name);
        return fs.existsSync(file) ? JSON.parse(plain(side, fs.readFileSync(file, 'utf8'))) as Body : undefined;
    });
    /** Asks both servers, which must answer alike and leave the same files. `<n>` in a request is the nth environment. */
    const same = async (method: string, body: Body, status = 200): Promise<Body> => {
        const answers = [];
        for (const side of sides) {
            const res = await fetch(`${side.front.url}/rpc/coc.v1.ProjectService/${method}${side === sides[0] ? '?node' : ''}`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body).replace(/<(\d+)>/g, (_, n: string) => side.ids[Number(n)]),
            });
            const text = await res.text();
            expect(text).not.toContain(SECRET);
            const made = (JSON.parse(text) as { environment?: { id: string } }).environment?.id;
            if (method === 'CreateSavedEnvironment' && made) {
                expect(made).toMatch(/^env_[0-9a-f]{12}$/);
                side.ids.push(made);
            }
            answers.push({ status: res.status, json: JSON.parse(plain(side, text)) as Body, files: files(side) });
        }
        const asked = `${method} ${JSON.stringify(body)}`;
        expect(answers[1], asked).toEqual(answers[0]);
        expect(answers[0].status, asked).toBe(status);
        log.push([asked.slice(0, 200), status, answers[1].json]);
        return answers[0].json;
    };

    beforeEach(() => { log = []; });
    afterEach(() => expectLogged([...log, files(sides[1])]));

    it('creates, lists, changes and deletes them', async () => {
        await same('ListSavedEnvironments', {});
        await same('CreateSavedEnvironment', {
            environment: {
                id: 'ignored', name: ' Wéb ', secretNames: ['IGNORED'], variables: { STAGE: 'dev "é"', TOKEN: 'plain', EMPTY: '' },
                repos: [
                    { repoUrl: 'https://github.com/O/App.git', command: ' npm ci ', copy: [' .env ', '', 'b'] }, { repoUrl: 'git@github.com:o/app', command: 'twice' },
                    { repoUrl: ' not a url ', copy: ['x'] }, { repoUrl: 'github.com/o/empty' },
                ],
            },
            secrets: { TOKEN: SECRET, _b: '' },
        });
        for (const name of ['b', 'A', 'á', 'Z', '10', '9']) {await same('CreateSavedEnvironment', { environment: { name } });}
        await same('ListSavedEnvironments', {});
        const change = (environment: Body, updateMask: string, more: Body = {}) => same('UpdateSavedEnvironment', { environment: { id: '<0>', ...environment }, updateMask, ...more });
        await change({ name: 'Not in the mask' }, '');
        await change({ name: ' Renamed ' }, 'name');
        await change({ variables: { STAGE: 'ci', NEW: '1' } }, 'variables');
        await change({ repos: [{ repoUrl: 'https://github.com/o/app', command: 'make' }, { repoUrl: 'https://github.com/o/two', copy: ['c'] }] }, 'repos');
        await change({}, '', { setSecrets: { KEY: SECRET, A1: SECRET }, removeSecrets: ['TOKEN', 'none', 'KEY'] });
        await change({}, 'repos,variables', { removeSecrets: ['KEY', 'A1', '_b'] });
        await same('DeleteSavedEnvironment', { id: '<1>' });
        await same('DeleteSavedEnvironment', { id: '<1>' }, 404);
        await same('ListSavedEnvironments', {});
    });

    it('refuses what does not fit', async () => {
        await same('CreateSavedEnvironment', { environment: { name: 'Limits' } });
        const id = `<${sides[0].ids.length - 1}>`;
        const names = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`V${n}`, SECRET]));
        for (const body of [
            {}, { environment: {} }, { environment: { name: '😀'.repeat(41) } }, { environment: { name: 'x', variables: { '1A': '' } } }, { environment: { name: 'x', variables: { ['a'.repeat(129)]: '' } } },
            { environment: { name: 'x', variables: { A: 'é'.repeat(8193) } } }, { environment: { name: 'x', repos: [{ repoUrl: 'r', command: 'x'.repeat(2001) }] } },
            { environment: { name: 'x' }, secrets: { 'a b': SECRET } }, { environment: { name: 'x' }, secrets: { A: SECRET.repeat(600) } },
            { environment: { name: 'x', variables: { A: '' } }, secrets: names(100) },
        ]) {await same('CreateSavedEnvironment', body, 400);}
        await same('CreateSavedEnvironment', { environment: { name: '😀'.repeat(40), variables: { A: '' } }, secrets: names(99) });
        await same('UpdateSavedEnvironment', {}, 400);
        await same('UpdateSavedEnvironment', { environment: { name: 'x' }, updateMask: 'name' }, 400);
        await same('UpdateSavedEnvironment', { environment: { id: 'env_000000000000' }, updateMask: 'name' }, 404);
        await same('UpdateSavedEnvironment', { environment: { id: 'env_000000000000' }, updateMask: 'secretNames,name,id' }, 400);
        await same('UpdateSavedEnvironment', { environment: { id }, updateMask: 'name' }, 400);
        await same('UpdateSavedEnvironment', { environment: { id }, setSecrets: { '1': SECRET } }, 400);
    });

    it('detaches the projects of a deleted one, and open pages hear of them', async () => {
        await same('CreateSavedEnvironment', { environment: { name: 'Shared' } });
        const id = `<${sides[0].ids.length - 1}>`;
        for (const name of ['One', 'Two']) {
            await same('CreateProject', { name });
            await same('UpdateProject', { project: { id: `group-${name.toLowerCase()}`, savedEnvironmentId: id }, updateMask: 'savedEnvironmentId' });
        }
        await same('UpdateProject', { project: { id: 'group-one', savedEnvironmentId: 'env_000000000000' }, updateMask: 'savedEnvironmentId' }, 400);
        const listed = (await same('ListSavedEnvironments', {})).environments as Array<{ id: string; projectIds?: string[] }>;
        expect(listed.find(e => e.id === id)?.projectIds).toEqual(['group-one', 'group-two']);
        await same('UpdateSavedEnvironment', { environment: { id, name: 'Still shared' }, updateMask: 'name' });
        let deleted: Promise<unknown> | undefined;
        await waitForChange(sides[1].front.url, 'projects', () => (deleted = same('DeleteSavedEnvironment', { id })), () => true);
        await deleted;
        for (const project of ['group-one', 'group-two']) {
            expect((await same('GetProject', { id: project })).project).not.toHaveProperty('savedEnvironmentId');
        }
    });
});
