/**
 * A plan whose repo waits for its pull request, on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`): its commits go to a second chat that submits them, and a plan without
 * commits lets the repo go on. The chats are ones with the fake CLI of other tests, which submits nothing.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-plan-gate';
const until = <T>(check: () => T | Promise<T>, timeout = 60_000) => vi.waitFor(check, { timeout, interval: 100 });

describe.skipIf(why !== undefined)(`Plans that wait for a pull request, without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    async function call(method: string, request: object): Promise<any> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        const text = await answer.text();
        if (!answer.ok) {throw new Error(`${method} ${answer.status}: ${text}`);}
        return JSON.parse(text);
    }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: path.join(dir, 'repo'), encoding: 'utf8' }).trim();
    const commit = () => {
        git('commit', '-q', '--allow-empty', '-m', 'step');
        return git('rev-parse', 'HEAD');
    };
    const start = async (prompt: string, config: object = {}): Promise<string> => (await call('ChatService/CreateChat', { task: {
        type: 'chat', repoId: REPO, payload: { kind: 'chat', mode: 'autopilot', provider: 'copilot', prompt, workspaceId: REPO }, config,
    } })).chat.id;
    const queue = async () => (await call('ChatService/GetQueue', { repoId: REPO })).queue;
    const status = async (id: string) => (await call('ChatService/GetChat', { id, view: 'CHAT_VIEW_RECORD' })).chat.detail.status;
    const asked = () => {
        const log = path.join(dir, 'cli.log');
        return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    };

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-plan-gate-')));
        front = await startWithoutNode(dir, REPO);
        git('init', '-q');
        commit();
        await call('ProjectService/CreateRepo', { id: REPO, rootPath: path.join(dir, 'repo'), name: 'Plans' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a plan without commits lets the chats behind it start', async () => {
        const plan = await start('Nothing to do', { prGate: { autoMerge: true } });
        const next = await start('Hello');
        await until(async () => expect(await Promise.all([plan, next].map(status))).toEqual(['completed', 'completed']));
        expect((await queue()).stats.repoGate).toBeUndefined();
    }, 90_000);

    it('the commits of a plan are submitted by a second chat, whose failure holds the repo', async () => {
        const base = git('rev-parse', 'HEAD');
        // It takes some seconds.
        const plan = await start('use the context', { prGate: { autoMerge: true } });
        await until(() => expect(asked()).toContain('use the context'));
        const made = [commit(), commit()];
        const next = await start('Hello again');
        const gate = await until(async () => {
            const { stats } = await queue();
            expect(stats.repoGate?.submissionStatus).toBe('failed');
            return stats.repoGate;
        });
        expect(gate).toMatchObject({ implementTaskId: plan.replace(/^queue_/, ''), reason: 'Response does not contain PR_SUBMIT_RESULT marker' });
        expect(await status(plan)).toBe('completed');
        const log = asked();
        expect(log).toContain(`The closed implementation range is ${base}..${made[1]}.`);
        expect(log).toContain(`- ${made[0]}\\n- ${made[1]}\\n`);
        // The repo waits until the user lets it go on.
        expect(await status(next)).toBe('queued');
        await call('ChatService/UpdateQueue', { repoId: REPO, releaseRepoGate: true });
        await call('ChatService/UpdateQueue', { repoId: REPO, controls: { paused: false }, updateMask: 'paused' });
        await until(async () => expect(await status(next)).toBe('completed'));
    }, 120_000);
});
