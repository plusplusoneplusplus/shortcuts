/**
 * Schedules that coc-server starts and its AutomationService shows: a clock, a
 * run by hand, API fires that wait for the run before them, and a failure that
 * stops its schedule. The runs are scripts that write down that they ran.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const REPO = 'ws-schedule-runs';

describe.skipIf(why !== undefined)(`Rust front schedule runs${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let root: string;
    const repoSchedule = 'name: Repo failure\ntarget: exit 3\ntargetType: script\nonFailure: stop\n';

    async function call(method: string, request: object): Promise<any> {
        const service = ['CreateRepo', 'CreateProject'].includes(method) ? 'ProjectService'
            : ['CreateChat', 'GetChat', 'ListMessages', 'StopChat'].includes(method) ? 'ChatService' : 'AutomationService';
        const answer = await fetch(`${front.url}/rpc/coc.v1.${service}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        const text = await answer.text();
        if (!answer.ok) {throw new Error(`${method} ${answer.status}: ${text}`);}
        return JSON.parse(text);
    }

    beforeAll(async () => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-schedule-runs-')));
        fs.writeFileSync(path.join(root, 'task.js'), [
            'const [, , name, ms] = process.argv;',
            "setTimeout(() => { require('fs').appendFileSync('log.txt', `${name}\\n`); }, Number(ms));",
        ].join('\n'));
        const schedules = path.join(root, '.github', 'schedules');
        fs.mkdirSync(schedules, { recursive: true });
        fs.writeFileSync(path.join(schedules, 'repo-failure.yaml'), repoSchedule);
        front = await startRustFront(undefined, { COC_STORE_OWNER_QUEUE: 'server' });
        await call('CreateRepo', { id: REPO, rootPath: root, name: 'runs' });
    }, 180_000);
    afterAll(async () => {
        await front?.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    const until = (check: () => void | Promise<void>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });
    const said = () => fs.existsSync(path.join(root, 'log.txt')) ? fs.readFileSync(path.join(root, 'log.txt'), 'utf8').trim().split('\n') : [];

    async function create(name: string, ms: number, over: object = {}, params: object = {}, script?: string): Promise<{ id: string; apiToken?: string }> {
        const prompt = script ?? `"${process.execPath}" task.js ${name} ${ms}`;
        const { automation } = await call('CreateAutomation', { repoId: REPO, automation: { name, action: { kind: 'AUTOMATION_ACTION_KIND_SCRIPT', prompt, params }, state: 'AUTOMATION_STATE_ACTIVE', ...over } });
        return automation;
    }

    /** A schedule's stored runs, oldest first. */
    function rows(id: string) {
        const { scheduleId } = decodeAutomationId(id)!;
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            const all = db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at, rowid').all(scheduleId) as Record<string, string | null>[];
            return all.map(({ status, trigger, summary, error, task_id: taskId, process_id: processId, completed_at: completedAt, duration_ms: durationMs }) => ({
                status, trigger, summary, error, chat: processId === `queue_${taskId}`, ended: completedAt !== null && durationMs !== null,
            }));
        } finally {
            db.close();
        }
    }

    it('runs by hand and answers when it is over', async () => {
        const { id } = await create('hand', 50);
        const { run } = await call('RunAutomation', { id, text: 'first\nline' });
        const { runs } = await call('ListAutomationRuns', { id });
        expect(runs).toEqual([run]);
        const seen = { status: run.status, summary: run.summary, trigger: run.trigger, said: said(), rows: rows(id) };
        expect(seen).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_SUCCEEDED', trigger: 'manual', said: ['hand'], rows: [{ status: 'completed', chat: true, ended: true }] });
    }, 60_000);

    it('says what runs now and how the last run went, for a repo, its project and all repos', async () => {
        const { project } = await call('CreateProject', { name: 'Runs', repoIds: [REPO] });
        await create('never', 0);
        const { id } = await create('slow', 3000);
        const states = async () => {
            const lists = [{ repoId: REPO }, { projectId: project.id }, { projectId: project.id, projectOnly: true }, {}, { repoId: REPO, skipLastRun: true }].map(async scope => {
                const { automations = [] } = await call('ListAutomations', scope);
                return automations.filter(({ name }: { name: string }) => name === 'slow' || name === 'never')
                    .map(({ name, running, lastRun }: { name: string; running?: boolean; lastRun?: { status: string; trigger: string } }) => ({ name, running, status: lastRun?.status, trigger: lastRun?.trigger }));
            });
            return Promise.all(lists);
        };
        const run = call('RunAutomation', { id });
        await until(async () => expect((await states())[0]).toContainEqual(expect.objectContaining({ name: 'slow', running: true, status: 'AUTOMATION_RUN_STATUS_RUNNING' })));
        const during = await states();
        const { automation } = await run;
        const seen = { during, after: await states(), answered: [automation.running, automation.lastRun.status] };
        expect(seen.during.map(list => list.length)).toEqual([2, 2, 0, 2, 2]);
        expect(seen.after[0]).toContainEqual({ name: 'slow', running: undefined, status: 'AUTOMATION_RUN_STATUS_SUCCEEDED', trigger: 'manual' });
        expect(seen.answered).toEqual([undefined, 'AUTOMATION_RUN_STATUS_SUCCEEDED']);
    }, 60_000);

    it('stops a schedule that failed and asks for it', async () => {
        const cwd = path.join(root, 'nowhere');
        const expected = await new Promise<string>((resolve, reject) => {
            const child = spawn('echo', [], { shell: true, cwd });
            child.once('error', error => resolve(error.message));
            child.once('spawn', () => reject(new Error('The missing working directory unexpectedly exists')));
        });
        const { id } = await create('fails', 0, { onFailureStop: true }, { workingDirectory: cwd });
        const { run } = await call('RunAutomation', { id });
        expect(run.error).toBe(expected);
        let state = '';
        await until(async () => {
            const { automations } = await call('ListAutomations', { repoId: REPO });
            state = automations.find((automation: { id: string }) => automation.id === id).state;
            expect(state).toBe('AUTOMATION_STATE_STOPPED');
        });
        const seen = { error: run.error, state, rows: rows(id) };
        expect(seen.rows).toMatchObject([{ status: 'failed' }]);
        expect(seen.error).toBeTruthy();
    }, 60_000);

    it('stops a failing repo schedule through its local override without changing its file', async () => {
        const { automations } = await call('ListAutomations', { repoId: REPO });
        const repo = automations.find((a: { id: string }) => decodeAutomationId(a.id)?.scheduleId === 'repo:repo-failure');
        expect(repo).toBeDefined();
        await call('UpdateAutomation', { automation: { id: repo.id, state: 'AUTOMATION_STATE_ACTIVE' }, updateMask: 'state' });
        const override = () => JSON.parse(fs.readFileSync(path.join(front.dataDir, 'repos', REPO, 'repo-schedule-overrides.json'), 'utf8'))['repo:repo-failure']?.status;
        expect(override()).toBe('active');
        const { run } = await call('RunAutomation', { id: repo.id });
        expect(run).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_FAILED', error: 'Exit code 3' });
        await until(() => expect(override()).toBe('stopped'));
        const { automations: after } = await call('ListAutomations', { repoId: REPO });
        expect(after.find((a: { id: string }) => a.id === repo.id).state).toBe('AUTOMATION_STATE_STOPPED');
        expect(fs.readFileSync(path.join(root, '.github', 'schedules', 'repo-failure.yaml'), 'utf8')).toBe(repoSchedule);
    }, 60_000);

    it.each([false, true])('records exit 3 and stop on failure %s', async stop => {
        const script = `"${process.execPath}" -e "console.log('hello'); console.error('details'); process.exit(3)"`;
        const { id } = await create(`exit-${stop}`, 0, { onFailureStop: stop }, {}, script);
        const { run } = await call('RunAutomation', { id });
        const db = new NativeDatabase(path.join(front.dataDir, 'processes.db'));
        try {
            const task = db.prepare('SELECT result FROM queue_tasks WHERE id = ?').get(run.chatId.replace(/^queue_/, '')) as { result: string };
            expect(JSON.parse(task.result)).toMatchObject({
                success: false, result: { stdout: 'hello\n', stderr: 'details\n', exitCode: 3 },
            });
        } finally {
            db.close();
        }
        const { runs } = await call('ListAutomationRuns', { id });
        const { automations } = await call('ListAutomations', { repoId: REPO });
        const { chat } = await call('GetChat', { id: run.chatId, view: 'CHAT_VIEW_FULL' });
        const { messages } = await call('ListMessages', { chatId: run.chatId, view: 'MESSAGE_VIEW_FULL' });
        expect(JSON.stringify(messages)).toContain('hello');
        const seen = { status: run.status, error: run.error, history: runs[0]?.error, state: automations.find((a: { id: string }) => a.id === id).state, chatState: chat.state, chatError: chat.detail?.error, rows: rows(id) };
        expect(seen).toMatchObject({
            status: 'AUTOMATION_RUN_STATUS_FAILED', error: 'Exit code 3', history: 'Exit code 3',
            state: stop ? 'AUTOMATION_STATE_STOPPED' : 'AUTOMATION_STATE_ACTIVE',
            chatState: 'CHAT_STATE_FAILED', chatError: 'Exit code 3', rows: [{ status: 'failed', error: 'Exit code 3' }],
        });
    }, 60_000);

    it('records a stopped scheduled script as cancelled without stopping the schedule', async () => {
        const script = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
        const { id } = await create('stopped', 0, { onFailureStop: true }, {}, script);
        const running = call('RunAutomation', { id });
        let chatId = '';
        await until(async () => {
            const { runs } = await call('ListAutomationRuns', { id });
            chatId = runs[0]?.chatId;
            expect(chatId).toBeTruthy();
            const { chat } = await call('GetChat', { id: chatId });
            expect(chat.state).toBe('CHAT_STATE_WORKING');
        });
        await call('StopChat', { id: chatId });
        const { run } = await running;
        const { automations } = await call('ListAutomations', { repoId: REPO });
        const seen = { status: run.status, state: automations.find((a: { id: string }) => a.id === id).state, rows: rows(id) };
        expect(seen).toMatchObject({ status: 'AUTOMATION_RUN_STATUS_CANCELLED', state: 'AUTOMATION_STATE_ACTIVE', rows: [{ status: 'cancelled' }] });
    }, 60_000);

    it.each(['timeout', 'cancel'])('settles a %s script in the queue and chat', async mode => {
        const script = `"${process.execPath}" -e "console.log('hello'); setTimeout(() => {}, 30000)"`;
        const { chat: created } = await call('CreateChat', { task: {
            type: 'run-script', repoId: REPO, payload: { kind: 'run-script', script, workingDirectory: root },
            config: { timeoutMs: mode === 'timeout' ? 1000 : 30_000 },
        } });
        if (mode === 'cancel') {
            await until(async () => {
                const { chat } = await call('GetChat', { id: created.id, view: 'CHAT_VIEW_FULL' });
                expect(chat.state).toBe('CHAT_STATE_WORKING');
            });
            await call('StopChat', { id: created.id });
        }
        let chat: any;
        await until(async () => {
            ({ chat } = await call('GetChat', { id: created.id, view: 'CHAT_VIEW_FULL', includeQueueTask: true }));
            expect(chat.state).not.toBe('CHAT_STATE_WORKING');
            expect(chat.queue?.status).toBe(mode === 'timeout' ? 'failed' : 'cancelled');
        });
        const seen = { state: chat.state, status: chat.queue.status, error: chat.detail?.error };
        if (mode === 'timeout') expect(seen).toMatchObject({ state: 'CHAT_STATE_FAILED', status: 'failed', error: 'Timed out after 1 s' });
        else expect(seen.status).toBe('cancelled');
    }, 60_000);

    it('has API fires wait for the run before them', async () => {
        const { id } = await create('api', 1500);
        const { apiToken } = await call('UpdateAutomation', { automation: { id, triggers: [{ api: {} }] }, updateMask: 'apiToken' });
        const { scheduleId } = decodeAutomationId(id)!;
        const send = (body: string, token = apiToken, repo = REPO) => fetch(`${front.url}/api/workspaces/${repo}/schedules/${encodeURIComponent(scheduleId)}/fire`, {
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
        await until(() => expect(rows(id).filter(run => run.ended)).toHaveLength(4));
        const seen = { refused, answers, rows: rows(id) };
        expect(seen.refused.map(answer => answer.slice(0, 3))).toEqual(['401', '401', '401', '400', '400', '413']);
        expect([seen.refused, seen.answers]).toMatchSnapshot();
        expect(seen.answers.map(answer => answer.slice(0, 3))).toEqual([expect.stringMatching(/^20/), expect.stringMatching(/^20/), expect.stringMatching(/^20/), expect.stringMatching(/^20/), '429']);
        expect(seen.rows.map(run => run.summary)).toEqual(['one', 'two', 'three', 'four']);
    }, 90_000);

    it('starts a run when its time has come', async () => {
        const { id } = await create('clock', 0, { triggers: [{ cron: { expression: '* * * * *' } }] });
        const paused = await create('paused', 0, { triggers: [{ cron: { expression: '* * * * *' } }], state: 'AUTOMATION_STATE_PAUSED' });
        await until(() => expect(rows(id)[0]?.ended).toBe(true), 90_000);
        await call('DeleteAutomation', { id });
        const seen = { rows: rows(id), paused: rows(paused.id), said: said().filter(name => name === 'clock') };
        expect(seen).toMatchObject({ rows: [{ status: 'completed', trigger: 'cron' }], paused: [], said: ['clock'] });
    }, 120_000);
});
