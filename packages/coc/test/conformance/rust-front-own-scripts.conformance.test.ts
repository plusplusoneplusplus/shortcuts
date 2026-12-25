/**
 * Tasks that run a shell script (`run-script`), such as scheduled ones: a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`) leaves the same chat and task as Node does, stops a script with its chat, and
 * does not run one again that a kill cut off. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NativeDatabase, NativeProcessStore } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-scripts';
const until = <T>(check: () => T | Promise<T>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

interface Side { front: RustFront; root: string }

describe.skipIf(why !== undefined)(`Scripts without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    const dirs: string[] = [];
    let node: Side;
    let own: Side;

    const folder = () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-scripts-')));
        dirs.push(dir);
        fs.mkdirSync(path.join(dir, 'repo'));
        fs.writeFileSync(path.join(dir, 'repo/task.js'), [
            'const [, , out, err, code, ms] = process.argv;',
            "require('fs').appendFileSync('runs.txt', 'x');",
            'if (out) console.log(out);',
            'if (err) console.error(err);',
            'setTimeout(() => process.exit(Number(code)), Number(ms));',
        ].join('\n'));
        return dir;
    };

    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    async function call({ front }: Side, method: string, request: object): Promise<any> {
        const service = method === 'CreateRepo' ? 'ProjectService' : method.includes('Automation') ? 'AutomationService' : 'ChatService';
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        const text = await answer.text();
        if (!answer.ok) {throw new Error(`${method} ${answer.status}: ${text}`);}
        return JSON.parse(text);
    }

    beforeAll(async () => {
        const [a, b] = [folder(), folder()];
        const [first, second] = await Promise.all([startRustFront('127.0.0.1'), startWithoutNode(b, REPO)]);
        node = { front: first, root: path.join(a, 'repo') };
        own = { front: second, root: path.join(b, 'repo') };
        await Promise.all([node, own].map(side => call(side, 'CreateRepo', { id: REPO, rootPath: side.root, name: 'scripts' })));
    }, 180_000);

    afterAll(async () => {
        await Promise.all([node, own].map(side => side?.front.close()));
        for (const dir of dirs) {fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });}
    });

    const script = (out: string, err: string, code: number, ms = 0) => `"${process.execPath}" task.js "${out}" "${err}" ${code} ${ms}`;
    const start = async (side: Side, run: string, config: object = {}, payload: object = {}, more: object = {}): Promise<string> => (await call(side, 'CreateChat', { task: {
        type: 'run-script', repoId: REPO, payload: { kind: 'run-script', script: run, workingDirectory: side.root, ...payload }, config, ...more,
    } })).chat.id;

    /** The chat and its task as stored, without what differs between two servers and two runs. */
    async function ended(side: Side, id: string) {
        const db = new NativeDatabase(path.join(side.front.dataDir, 'processes.db'));
        try {
            return await until(async () => {
                const task = db.prepare('SELECT * FROM queue_tasks WHERE id = ?').get(id.replace(/^queue_/, '')) as Record<string, unknown>;
                expect(['completed', 'failed', 'cancelled']).toContain(task.status);
                const chat = JSON.parse(JSON.stringify(await new NativeProcessStore(db).getDomainProcess(id)));
                expect(['completed', 'failed', 'cancelled']).toContain(chat.status);
                expect(chat.title || chat.error).toBeTruthy();
                const output = chat.rawStdoutFilePath && path.relative(side.front.dataDir, chat.rawStdoutFilePath).split(path.sep).join('/');
                const kept = chat.rawStdoutFilePath && fs.readFileSync(chat.rawStdoutFilePath, 'utf8');
                const { status, error, result } = task;
                const whole = { chat: { ...chat, rawStdoutFilePath: output }, kept, task: { status, error, result: result && JSON.parse(result as string) } };
                return JSON.parse(JSON.stringify(whole)
                    .replaceAll(JSON.stringify(side.root).slice(1, -1), 'ROOT').replaceAll(JSON.stringify(JSON.stringify(side.root).slice(1, -1)).slice(1, -1), 'ROOT')
                    .replaceAll(id, 'CHAT').replaceAll(id.replace(/^queue_/, ''), 'TASK')
                    .replace(/\d+ms/g, 'Nms').replace(/(durationMs\\?":)\d+/g, '$10').replace(/20\d\d-[\dT:.-]+Z/g, 'WHEN').replace(/(Run Script @ )[\d:]+/g, '$1WHEN'));
            });
        } finally {
            db.close();
        }
    }

    const onBoth = async (run: (side: Side) => Promise<unknown>) => {
        const [first, second] = await Promise.all([run(node), run(own)]);
        expect(second).toEqual(first);
        return second;
    };

    it.each([
        ['that works', script('hello', '', 0), {}, {}, 'completed'],
        ['with a name', script('', '', 0), {}, { displayName: 'Night check' }, 'completed'],
        ['that fails', script('hello', 'details', 3), {}, {}, 'failed'],
        ['that takes too long', script('hello', '', 0, 30_000), { timeoutMs: 1500 }, {}, 'failed'],
    ])('leaves what Node leaves of a script %s', async (_name, run, config, more, status) => {
        const seen = await onBoth(async side => ended(side, await start(side, run, config, {}, more)));
        expect(seen).toMatchObject({ chat: { status }, task: { status } });
    }, 60_000);

    it('says why a script did not start', async () => {
        const seen = await onBoth(async side => ended(side, await start(side, 'exit 0', {}, { workingDirectory: path.join(side.root, 'gone') })));
        expect(seen).toMatchObject({ chat: { status: 'failed' }, task: { status: 'failed' } });
    }, 60_000);

    it('ends a script with its chat', async () => {
        const seen = await onBoth(async side => {
            const beat = path.join(side.root, 'beat.txt');
            const id = await start(side, `"${process.execPath}" -e "setInterval(() => require('fs').appendFileSync('beat.txt', '.'), 100)"`);
            await until(() => expect(fs.existsSync(beat)).toBe(true));
            await call(side, 'StopChat', { id });
            const left = await ended(side, id);
            const size = fs.statSync(beat).size;
            await new Promise(resolve => setTimeout(resolve, 500));
            expect(fs.statSync(beat).size).toBe(size);
            return left;
        });
        expect(seen).toMatchObject({ chat: { status: 'cancelled' }, task: { status: 'cancelled' } });
    }, 60_000);

    it('runs the script of a schedule', async () => {
        const seen = await onBoth(async side => {
            const { automation } = await call(side, 'CreateAutomation', { repoId: REPO, automation: {
                name: 'nightly', state: 'AUTOMATION_STATE_ACTIVE', onFailureStop: true,
                action: { kind: 'AUTOMATION_ACTION_KIND_SCRIPT', prompt: script('built', 'one test failed', 4) },
            } });
            const { run } = await call(side, 'RunAutomation', { id: automation.id });
            const { automations } = await call(side, 'ListAutomations', { repoId: REPO });
            const { state } = automations.find(({ id }: { id: string }) => id === automation.id);
            const { kept } = await ended(side, run.chatId);
            return { status: run.status, error: run.error, state, kept };
        });
        expect(seen).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_FAILED', error: 'Exit code 4', state: 'AUTOMATION_STATE_STOPPED', kept: expect.stringContaining('one test failed') });
    }, 60_000);

    it('does not run a script again that a kill cut off, and runs the next one', async () => {
        const again: Record<string, () => Promise<RustFront>> = {
            node: () => startRustFront('127.0.0.1', {}, false, node.front.dataDir),
            own: () => startWithoutNode(path.dirname(own.root), REPO),
        };
        const seen = await onBoth(async side => {
            const runs = path.join(side.root, 'runs.txt');
            fs.rmSync(runs, { force: true });
            const id = await start(side, script('whole', '', 0, 2000));
            await until(() => expect(fs.existsSync(runs)).toBe(true));
            await side.front.kill();
            side.front = await again[side === own ? 'own' : 'node']();
            const next = await ended(side, await start(side, script('next', '', 0)));
            const { chat } = await call(side, 'GetChat', { id, view: 'CHAT_VIEW_FULL' });
            // Node adds how it lost coc-server.
            return { state: chat.state, error: chat.detail?.error?.replace(/ \(.*\)$/, ''), next, runs: fs.readFileSync(runs, 'utf8') };
        });
        expect(seen).toMatchObject({ next: { chat: { status: 'completed' } }, runs: 'xx' });
        expect((seen as { state: string }).state).not.toBe('CHAT_STATE_WORKING');
    }, 120_000);
});
