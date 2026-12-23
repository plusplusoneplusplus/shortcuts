/**
 * With `COC_STORE_OWNER_SANDBOXES=server` the sandboxes are made, parked,
 * restored and deleted in coc-server. The same steps on a server where Node
 * does it must give the same answers and the same folders. Everything is on
 * temporary folders; `https://github.com/o/app` is a local repo. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toJson } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, SandboxCloseCheckSchema, SandboxSchema, SandboxService, SandboxState } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const URL_APP = 'https://github.com/o/app';
const SETUP = 'node -e "require(\'fs\').writeFileSync(\'setup.txt\', \'done\')"';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** What each step answered, with what differs between two servers replaced. */
type Transcript = Record<string, unknown>;

describe.skipIf(why !== undefined)(`Rust front owning the sandboxes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let tmp: string;
    let env: Record<string, string>;
    const fronts: RustFront[] = [];

    beforeAll(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-owner-')));
        const remote = path.join(tmp, 'app.git');
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
        const work = path.join(tmp, 'work');
        execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
        git(work, 'checkout', '-q', '-b', 'main');
        fs.writeFileSync(path.join(work, 'README.md'), 'hello\n');
        fs.writeFileSync(path.join(work, '.gitignore'), '.env\nsetup.txt\n');
        git(work, 'add', '-A');
        git(work, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
        git(work, 'push', '-q', 'origin', 'main');
        const config = path.join(tmp, 'gitconfig');
        fs.writeFileSync(config, '');
        execFileSync('git', ['config', '--file', config, `url.${remote.replace(/\\/g, '/')}.insteadOf`, URL_APP]);
        env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
    });

    afterAll(async () => {
        await Promise.all(fronts.map(front => front.close()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    async function start(switches: Record<string, string>): Promise<{ front: RustFront; client: Client<typeof SandboxService> }> {
        const front = await startRustFront('127.0.0.1', { ...env, ...switches }, false, undefined, ['sandboxes:', '  hostEnabled: true', '  prewarm: false', '  minFreeGb: 0', '  diskWarningMinFreeGb: 1']);
        fronts.push(front);
        return { front, client: createCocClient(SandboxService, createCocTransport({ baseUrl: front.url })) };
    }

    async function transcript(switches: Record<string, string>): Promise<Transcript> {
        const { front, client } = await start(switches);
        const root = path.join(fs.realpathSync(front.dataDir), 'sandboxes');
        const seen: Transcript = {};
        const told = new Map<string, string>();
        const plain = (value: unknown): unknown => {
            let text = JSON.stringify(value);
            for (const dir of [front.dataDir, fs.realpathSync(front.dataDir)]) {text = text.replaceAll(JSON.stringify(dir).slice(1, -1), 'DATA');}
            for (const [from, to] of told) {text = text.replaceAll(from, to);}
            return JSON.parse(text
                .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"TIME"')
                .replace(/"nanos":\d+/g, '"nanos":0')
                .replace(/(coc\/[a-z]+)-[0-9a-f]{8}/g, '$1-HASH'),
            // A zero time is left out of the answer.
            (key, item: unknown) => key === 'durationMs' || key === 'totalMs' ? undefined : item);
        };
        const get = async (id: string) => (await client.getSandbox({ id })).sandbox!;
        const show = (sandbox: Awaited<ReturnType<typeof get>>) => plain(toJson(SandboxSchema, sandbox));
        const settled = async (id: string) => {
            for (let tries = 0; tries < 300; tries++) {
                const sandbox = await get(id);
                if (sandbox.state !== SandboxState.PREPARING) {return sandbox;}
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error('the sandbox is still being prepared');
        };
        const files = (id: string) => ['app/README.md', 'app/.env', 'app/setup.txt', 'app/new.txt'].filter(file => fs.existsSync(path.join(root, id, file)));
        const refusal = (call: Promise<unknown>) => call.then(() => 'no error', (error: { code?: number; rawMessage?: string }) => plain([error.code, error.rawMessage]));
        const setState = (id: string, state: SandboxState, extra: object = {}) =>
            client.updateSandbox({ sandbox: { id, state }, updateMask: { paths: ['state'] }, ...extra });

        const made = (await client.createSandbox({ title: 'First', requestId: 'req-1', repos: [{ url: URL_APP, setupCommand: SETUP }], origin: { server: 'srv', project: 'p' } })).sandbox!;
        told.set(made.id, 'ID');
        seen.preparing = made.state;
        const ready = await settled(made.id);
        seen.ready = show(ready);
        seen.readyFiles = files(made.id);
        const repo = path.join(root, made.id, 'app');
        seen.head = git(repo, 'log', '--format=%s').trim();
        // The same request again answers the same sandbox.
        seen.again = (await client.createSandbox({ title: 'First', requestId: 'req-1', repos: [{ url: URL_APP }], origin: { server: 'srv', project: 'p' } })).sandbox!.id === made.id;

        fs.writeFileSync(path.join(repo, '.env'), 'mine');
        fs.writeFileSync(path.join(repo, 'new.txt'), 'work');
        const closing = async () => plain(toJson(SandboxCloseCheckSchema, (await client.getSandbox({ id: made.id, closeCheck: true })).closeCheck!));
        seen.closeCheck = await closing();
        seen.busyClose = await refusal(client.deleteSandbox({ id: made.id }));
        seen.parked = plain(toJson(SandboxSchema, (await setState(made.id, SandboxState.PARKED)).sandbox!));
        seen.parkedRead = show(await get(made.id));
        seen.parkedCheck = await closing();
        seen.parkedFiles = files(made.id);
        seen.restored = plain(toJson(SandboxSchema, (await setState(made.id, SandboxState.READY)).sandbox!));
        seen.restoredFiles = files(made.id);
        seen.env = fs.readFileSync(path.join(repo, '.env'), 'utf8');

        const failed = (await client.createSandbox({ title: 'Wrong', repos: [{ url: URL_APP, baseRef: 'nowhere' }], origin: { server: 'srv', project: 'p' } })).sandbox!;
        told.set(failed.id, 'FAILED');
        seen.failed = show(await settled(failed.id));
        seen.noUrl = await refusal(client.createSandbox({ title: 'Bad', repos: [{ url: '/etc' }], origin: { server: 'srv', project: 'p' } }));
        seen.missingCheck = await refusal(client.getSandbox({ id: 'sbnone', closeCheck: true }));
        seen.missing = await refusal(client.deleteSandbox({ id: 'sbnone' }));
        const { cacheBytes: _cache, largestSandboxes: _scan, freeBytes: _free, hostLoad: _load, ...capacity } = await client.getSandboxCapacity({});
        seen.capacity = plain(JSON.parse(JSON.stringify(capacity, (_key, value) => typeof value === 'bigint' ? 0 : value)));

        for (const id of [made.id, failed.id]) {await client.deleteSandbox({ id, force: true });}
        seen.deleted = files(made.id);
        seen.left = (await client.listSandboxes({ origin: 'srv' })).sandboxes.length;
        seen.gone = await refusal(client.getSandbox({ id: made.id }));
        return seen;
    }

    it('makes, parks, restores and deletes a sandbox as Node does', async () => {
        const owner = { COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_SANDBOXES: 'server' };
        const [node, rust, answered] = await Promise.all([
            transcript({}), transcript(owner), transcript({ ...owner, COC_SERVICE_OWNER_SANDBOX_SERVICE: 'server' }),
        ]);
        expect(node.readyFiles).toEqual(['app/README.md', 'app/setup.txt']);
        expect(node.parkedFiles).toEqual([]);
        expect(node.restoredFiles).toContain('app/new.txt');
        expect(node.env).toBe('mine');
        expect(node.deleted).toEqual([]);
        expect(node.closeCheck).toMatchObject({ repos: [{ name: 'app', uncommitted: true }] });
        expect(node.parkedCheck).toMatchObject({ repos: [{ name: 'app', unpushedCommits: 1 }] });
        expect(rust).toEqual(node);
        // The same with coc-server answering the calls it can.
        expect(answered).toEqual(node);
    }, 120_000);
});
