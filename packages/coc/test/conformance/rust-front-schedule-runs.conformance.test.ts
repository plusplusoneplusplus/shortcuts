/**
 * Schedules started by coc-server (`COC_STORE_OWNER_SCHEDULE_RUNS=server`),
 * and asked by its AutomationService, and the same by Node: a clock, a run by hand, API fires that wait for the
 * run before them, and a failure that stops its schedule must leave the same
 * runs. The runs are scripts that write down that they ran.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase, NativeRepoScheduleOverrideStore, NativeScheduleRunStore } from '@plusplusoneplusplus/coc-native';
import type { ScheduleRunRecord } from '../../src/server/schedule/schedule-manager-types';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-schedule-runs';

interface Side { owner: string; front: RustFront; root: string }

describe.skipIf(why !== undefined)(`Rust front schedule runs${why ? ` [skipped: ${why}]` : ''}`, () => {
    let sides: Side[] = [];
    const repoSchedule = 'name: Repo failure\ntarget: exit 3\ntargetType: script\nonFailure: stop\n';

    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    async function call({ front }: Side, method: string, request: object): Promise<any> {
        const service = ['CreateRepo', 'CreateProject'].includes(method) ? 'ProjectService'
            : ['CreateChat', 'GetChat', 'ListMessages', 'StopChat'].includes(method) ? 'ChatService' : 'AutomationService';
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        const text = await answer.text();
        if (!answer.ok) {throw new Error(`${method} ${answer.status}: ${text}`);}
        return JSON.parse(text);
    }

    beforeAll(async () => {
        sides = await Promise.all(['node', 'server'].map(async owner => {
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-schedule-runs-')));
            fs.writeFileSync(path.join(root, 'task.js'), [
                'const [, , name, ms] = process.argv;',
                "setTimeout(() => { require('fs').appendFileSync('log.txt', `${name}\\n`); }, Number(ms));",
            ].join('\n'));
            const schedules = path.join(root, '.github', 'schedules');
            fs.mkdirSync(schedules, { recursive: true });
            fs.writeFileSync(path.join(schedules, 'repo-failure.yaml'), repoSchedule);
            const front = await startRustFront('127.0.0.1', {
                COC_STORE_OWNER_SQLITE: 'server', COC_STORE_OWNER_SCHEDULES: 'server', COC_STORE_OWNER_QUEUE: owner, COC_STORE_OWNER_SCHEDULE_RUNS: owner, COC_SERVICE_OWNER_AUTOMATION_SERVICE: owner,
            });
            return { owner, front, root };
        }));
        await Promise.all(sides.map(side => call(side, 'CreateRepo', { id: REPO, rootPath: side.root, name: 'runs' })));
    }, 180_000);
    afterAll(async () => {
        await Promise.all(sides.map(({ front }) => front.close()));
        for (const { root } of sides) {fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });}
    });

    const until = (check: () => void | Promise<void>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });
    const said = ({ root }: Side) => fs.existsSync(path.join(root, 'log.txt')) ? fs.readFileSync(path.join(root, 'log.txt'), 'utf8').trim().split('\n') : [];

    async function create(side: Side, name: string, ms: number, over: object = {}, params: object = {}, script?: string): Promise<{ id: string; apiToken?: string }> {
        const prompt = script ?? `"${process.execPath}" task.js ${name} ${ms}`;
        const { automation } = await call(side, 'CreateAutomation', { repoId: REPO, automation: { name, action: { kind: 'AUTOMATION_ACTION_KIND_SCRIPT', prompt, params }, state: 'AUTOMATION_STATE_ACTIVE', ...over } });
        return automation;
    }

    /** A schedule's stored runs, oldest first, without what differs between two servers. */
    function rows({ front }: Side, id: string) {
        const { scheduleId } = decodeAutomationId(id)!;
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            const all = new NativeScheduleRunStore<ScheduleRunRecord>(db).loadAll().find(entry => entry.scheduleId === scheduleId)?.runs ?? [];
            return all.reverse().map(({ status, trigger, summary, error, taskId, processId, completedAt, durationMs }) => ({
                status, trigger, summary, error, chat: processId === `queue_${taskId}`, ended: completedAt !== undefined && durationMs !== undefined,
            }));
        } finally {
            db.close();
        }
    }

    /** Do the same on both servers at once and compare what it answers. */
    async function onBoth<T>(work: (side: Side) => Promise<T>): Promise<T> {
        const [node, server] = await Promise.all(sides.map(work));
        expect(server).toEqual(node);
        return node;
    }

    it('runs by hand and answers when it is over', async () => {
        const seen = await onBoth(async side => {
            const { id } = await create(side, 'hand', 50);
            const { run } = await call(side, 'RunAutomation', { id, text: 'first\nline' });
            const { runs } = await call(side, 'ListAutomationRuns', { id });
            expect(runs).toEqual([run]);
            return { status: run.status, summary: run.summary, trigger: run.trigger, said: said(side), rows: rows(side, id) };
        });
        expect(seen).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_SUCCEEDED', trigger: 'manual', said: ['hand'], rows: [{ status: 'completed', chat: true, ended: true }] });
    }, 60_000);

    it('says what runs now and how the last run went, for a repo, its project and all repos', async () => {
        const seen = await onBoth(async side => {
            const { project } = await call(side, 'CreateProject', { name: 'Runs', repoIds: [REPO] });
            await create(side, 'never', 0);
            const { id } = await create(side, 'slow', 3000);
            const states = async () => {
                const lists = [{ repoId: REPO }, { projectId: project.id }, { projectId: project.id, projectOnly: true }, {}, { repoId: REPO, skipLastRun: true }].map(async scope => {
                    const { automations = [] } = await call(side, 'ListAutomations', scope);
                    return automations.filter(({ name }: { name: string }) => name === 'slow' || name === 'never')
                        .map(({ name, running, lastRun }: { name: string; running?: boolean; lastRun?: { status: string; trigger: string } }) => ({ name, running, status: lastRun?.status, trigger: lastRun?.trigger }));
                });
                return Promise.all(lists);
            };
            const run = call(side, 'RunAutomation', { id });
            await until(async () => expect((await states())[0]).toContainEqual(expect.objectContaining({ name: 'slow', running: true, status: 'AUTOMATION_RUN_STATUS_RUNNING' })));
            const during = await states();
            const { automation } = await run;
            return { during, after: await states(), answered: [automation.running, automation.lastRun.status] };
        });
        expect(seen.during.map(list => list.length)).toEqual([2, 2, 0, 2, 2]);
        expect(seen.after[0]).toContainEqual({ name: 'slow', running: undefined, status: 'AUTOMATION_RUN_STATUS_SUCCEEDED', trigger: 'manual' });
        expect(seen.answered).toEqual([undefined, 'AUTOMATION_RUN_STATUS_SUCCEEDED']);
    }, 60_000);

    it('stops a schedule that failed and asks for it', async () => {
        const seen = await onBoth(async side => {
            const cwd = path.join(side.root, 'nowhere');
            const expected = await new Promise<string>((resolve, reject) => {
                const child = spawn('echo', [], { shell: true, cwd });
                child.once('error', error => resolve(error.message));
                child.once('spawn', () => reject(new Error('The missing working directory unexpectedly exists')));
            });
            const { id } = await create(side, 'fails', 0, { onFailureStop: true }, { workingDirectory: cwd });
            const { run } = await call(side, 'RunAutomation', { id });
            expect(run.error).toBe(expected);
            let state = '';
            await until(async () => {
                const { automations } = await call(side, 'ListAutomations', { repoId: REPO });
                state = automations.find((automation: { id: string }) => automation.id === id).state;
                expect(state).toBe('AUTOMATION_STATE_STOPPED');
            });
            return { error: run.error, state, rows: rows(side, id) };
        });
        expect(seen.rows).toMatchObject([{ status: 'failed' }]);
        expect(seen.error).toBeTruthy();
    }, 60_000);

    it.each(['node', 'server'])('stops a failing repo schedule through its local override without changing its file (%s)', async owner => {
        const side = sides.find(side => side.owner === owner)!;
        const { automations } = await call(side, 'ListAutomations', { repoId: REPO });
        const repo = automations.find((a: { id: string }) => decodeAutomationId(a.id)?.scheduleId === 'repo:repo-failure');
        expect(repo).toBeDefined();
        await call(side, 'UpdateAutomation', { automation: { id: repo.id, state: 'AUTOMATION_STATE_ACTIVE' }, updateMask: 'state' });
        const overrides = new NativeRepoScheduleOverrideStore(side.front.dataDir);
        expect(overrides.load(REPO)['repo:repo-failure']?.status).toBe('active');
        const { run } = await call(side, 'RunAutomation', { id: repo.id });
        expect(run).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_FAILED', error: 'Exit code 3' });
        await until(() => expect(overrides.load(REPO)['repo:repo-failure']?.status).toBe('stopped'));
        const { automations: after } = await call(side, 'ListAutomations', { repoId: REPO });
        expect(after.find((a: { id: string }) => a.id === repo.id).state).toBe('AUTOMATION_STATE_STOPPED');
        expect(fs.readFileSync(path.join(side.root, '.github', 'schedules', 'repo-failure.yaml'), 'utf8')).toBe(repoSchedule);
    }, 60_000);

    it.each([false, true])('records exit 3 and stop on failure %s', async stop => {
        const seen = await onBoth(async side => {
            const script = `"${process.execPath}" -e "console.log('hello'); console.error('details'); process.exit(3)"`;
            const { id } = await create(side, `exit-${stop}`, 0, { onFailureStop: stop }, {}, script);
            const { run } = await call(side, 'RunAutomation', { id });
            const db = new NativeDatabase(path.join(side.front.dataDir, 'processes.db'));
            try {
                const task = db.prepare('SELECT result FROM queue_tasks WHERE id = ?').get(run.chatId.replace(/^queue_/, '')) as { result: string };
                expect(JSON.parse(task.result)).toMatchObject({
                    success: false, result: { stdout: 'hello\n', stderr: 'details\n', exitCode: 3 },
                });
            } finally {
                db.close();
            }
            const { runs } = await call(side, 'ListAutomationRuns', { id });
            const { automations } = await call(side, 'ListAutomations', { repoId: REPO });
            const { chat } = await call(side, 'GetChat', { id: run.chatId, view: 'CHAT_VIEW_FULL' });
            const { messages } = await call(side, 'ListMessages', { chatId: run.chatId, view: 'MESSAGE_VIEW_FULL' });
            expect(JSON.stringify(messages)).toContain('hello');
            return { status: run.status, error: run.error, history: runs[0]?.error, state: automations.find((a: { id: string }) => a.id === id).state, chatState: chat.state, chatError: chat.detail?.error, rows: rows(side, id) };
        });
        expect(seen).toMatchObject({
            status: 'AUTOMATION_RUN_STATUS_FAILED', error: 'Exit code 3', history: 'Exit code 3',
            state: stop ? 'AUTOMATION_STATE_STOPPED' : 'AUTOMATION_STATE_ACTIVE',
            chatState: 'CHAT_STATE_FAILED', chatError: 'Exit code 3', rows: [{ status: 'failed', error: 'Exit code 3' }],
        });
    }, 60_000);

    it('records a stopped scheduled script as cancelled without stopping the schedule', async () => {
        const seen = await onBoth(async side => {
            const script = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
            const { id } = await create(side, 'stopped', 0, { onFailureStop: true }, {}, script);
            const running = call(side, 'RunAutomation', { id });
            let chatId = '';
            await until(async () => {
                const { runs } = await call(side, 'ListAutomationRuns', { id });
                chatId = runs[0]?.chatId;
                expect(chatId).toBeTruthy();
                const { chat } = await call(side, 'GetChat', { id: chatId });
                expect(chat.state).toBe('CHAT_STATE_WORKING');
            });
            await call(side, 'StopChat', { id: chatId });
            const { run } = await running;
            const { automations } = await call(side, 'ListAutomations', { repoId: REPO });
            return { status: run.status, state: automations.find((a: { id: string }) => a.id === id).state, rows: rows(side, id) };
        });
        expect(seen).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_CANCELLED', state: 'AUTOMATION_STATE_ACTIVE', rows: [{ status: 'cancelled' }] });
    }, 60_000);

    it.each(['timeout', 'cancel'])('settles a %s script in the queue and chat', async mode => {
        const seen = await onBoth(async side => {
            const script = `"${process.execPath}" -e "console.log('hello'); setTimeout(() => {}, 30000)"`;
            const { chat: created } = await call(side, 'CreateChat', { task: {
                type: 'run-script', repoId: REPO, payload: { kind: 'run-script', script, workingDirectory: side.root },
                config: { timeoutMs: mode === 'timeout' ? 1000 : 30_000 },
            } });
            if (mode === 'cancel') {
                await until(async () => {
                    const { chat } = await call(side, 'GetChat', { id: created.id, view: 'CHAT_VIEW_FULL' });
                    expect(chat.state).toBe('CHAT_STATE_WORKING');
                });
                await call(side, 'StopChat', { id: created.id });
            }
            let chat: any;
            await until(async () => {
                ({ chat } = await call(side, 'GetChat', { id: created.id, view: 'CHAT_VIEW_FULL', includeQueueTask: true }));
                expect(chat.state).not.toBe('CHAT_STATE_WORKING');
                expect(chat.queue?.status).toBe(mode === 'timeout' ? 'failed' : 'cancelled');
            });
            return { state: chat.state, status: chat.queue.status, error: chat.detail?.error };
        });
        if (mode === 'timeout') expect(seen).toMatchObject({ state: 'CHAT_STATE_FAILED', status: 'failed', error: 'Timed out after 1 s' });
        else expect(seen.status).toBe('cancelled');
    }, 60_000);

    it('has API fires wait for the run before them', async () => {
        const seen = await onBoth(async side => {
            const { id } = await create(side, 'api', 1500);
            const { apiToken } = await call(side, 'UpdateAutomation', { automation: { id, triggers: [{ api: {} }] }, updateMask: 'apiToken' });
            const { scheduleId } = decodeAutomationId(id)!;
            const send = (body: string, token = apiToken, repo = REPO) => fetch(`${side.front.url}/api/workspaces/${repo}/schedules/${encodeURIComponent(scheduleId)}/fire`, {
                method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body,
            });
            const refused = [];
            for (const answer of [send('{}', ''), send('{', 'wrong'), send('{}', apiToken, 'no-such-repo'), send('{'), send('{"text":1}'), send(JSON.stringify({ text: 'x'.repeat(70_000) }))]) {
                refused.push(`${(await answer).status} ${await (await answer).text()}`);
            }
            const fire = async (text: string) => {
                const answer = await send(JSON.stringify({ text }));
                const body = await answer.text();
                return `${answer.status} ${body.replace(/run_\w+|queue_[\w-]+|"\d+-\w+"|20\d\d-[\dT:.-]+Z/g, 'X').replaceAll(scheduleId, 'ID')}`;
            };
            const answers = [];
            for (const text of ['one', 'two', 'three', 'four', 'five']) {answers.push(await fire(text));}
            await until(() => expect(rows(side, id).filter(run => run.ended)).toHaveLength(4));
            return { refused, answers, rows: rows(side, id) };
        });
        expect(seen.refused.map(answer => answer.slice(0, 3))).toEqual(['401', '401', '401', '400', '400', '413']);
        expect(seen.answers.map(answer => answer.slice(0, 3))).toEqual([expect.stringMatching(/^20/), expect.stringMatching(/^20/), expect.stringMatching(/^20/), expect.stringMatching(/^20/), '429']);
        expect(seen.rows.map(run => run.summary)).toEqual(['one', 'two', 'three', 'four']);
    }, 90_000);

    it('starts a run when its time has come', async () => {
        const seen = await onBoth(async side => {
            const { id } = await create(side, 'clock', 0, { triggers: [{ cron: { expression: '* * * * *' } }] });
            const paused = await create(side, 'paused', 0, { triggers: [{ cron: { expression: '* * * * *' } }], state: 'AUTOMATION_STATE_PAUSED' });
            await until(() => expect(rows(side, id)[0]?.ended).toBe(true), 90_000);
            await call(side, 'DeleteAutomation', { id });
            return { rows: rows(side, id), paused: rows(side, paused.id), said: said(side).filter(name => name === 'clock') };
        });
        expect(seen).toMatchObject({ rows: [{ status: 'completed', trigger: 'cron' }], paused: [], said: ['clock'] });
    }, 120_000);
});
