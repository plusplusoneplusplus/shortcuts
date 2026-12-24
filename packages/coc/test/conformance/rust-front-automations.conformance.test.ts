/**
 * Schedules (`AutomationService`) must be the same whoever serves them. Three
 * fronts get the same requests: Node owns the files and the service (today's
 * default), coc-server owns the files and Node calls it, and coc-server owns
 * both. A read answered by coc-server must match Node's answer to the same
 * request byte for byte; the answers to changes, whose ids and times differ,
 * and the files they leave must match once those are named. Node runs the
 * schedules, so a change made in coc-server must reach its timers.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { fromBinary, fromJsonString, toBinary, toJsonString, type DescMessage } from '@bufbuild/protobuf';
import { AutomationRunStatus, AutomationService, AutomationState, encodeAutomationId, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Method = keyof typeof AutomationService.method;
interface Answer { status: number; type?: string; body: Buffer }

/** One raw request; `?node` makes coc-server leave it to Node. */
function post(baseUrl: string, method: Method, request: object, { proto = false, node = false } = {}): Promise<Answer> {
    const { name, input } = AutomationService.method[method] as { name: string; input: DescMessage };
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/coc.v1.AutomationService/${name}${node ? '?node' : ''}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method: 'POST', headers: { 'content-type': `application/${proto ? 'proto' : 'json'}`, 'content-length': body.length },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

const REPO = 'ws-automations';
/** Once a year, so no answer changes while the test runs. */
const CRON = { cron: { expression: '30 9 1 1 *' } };
const EVENT = { repoEvent: { event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'one_of', values: ['main', 'dev'] }, { field: 'draft', op: 'equals', values: ['false'] }] } };
const id = (scheduleId: string, workspaceId = REPO) => encodeAutomationId(workspaceId, scheduleId);

describe.skipIf(why !== undefined)(`Rust front automations${why ? ` [skipped: ${why}]` : ''}`, () => {
    let fronts: RustFront[] = [];
    const roots = new Map<RustFront, string>();
    let project = '';

    beforeAll(async () => {
        fronts = await Promise.all([
            { COC_STORE_OWNER_SCHEDULES: 'node', COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'node' },
            { COC_STORE_OWNER_SCHEDULES: 'server', COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'node' },
            // With the chat database too, coc-server also answers the runs.
            { COC_STORE_OWNER_SCHEDULES: 'server', COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'server', COC_STORE_OWNER_SQLITE: 'server' },
        ].map(env => startRustFront('127.0.0.1', env)));
        for (const front of fronts) {
            const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-automations-')));
            roots.set(front, root);
            const dir = path.join(root, '.github', 'schedules');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'nightly.yml'), 'name: Nightly\non:\n  schedule:\n    - cron: "0 3 1 1 *"\ntarget: Check the night build\nmode: plan\n');
            fs.writeFileSync(path.join(dir, 'broken.yaml'), 'name: [\n');
            fs.writeFileSync(path.join(dir, 'old.yaml'), 'name: Old\ncron: "0 3 * * *"\n');
            const projects = createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
            await projects.createRepo({ id: REPO, rootPath: root, name: 'automations' });
            const made = await projects.createProject({ name: 'Automations', repoIds: [REPO] });
            project = made.project!.id;
        }
    }, 180_000);
    afterAll(async () => {
        await Promise.all(fronts.map(front => front.close()));
        for (const root of roots.values()) {fs.rmSync(root, { recursive: true, force: true });}
    });

    const input = (over: object = {}) => ({
        name: ' Weekly report ', triggers: [CRON, EVENT], state: 'AUTOMATION_STATE_ACTIVE',
        action: { kind: 'AUTOMATION_ACTION_KIND_PROMPT', prompt: 'Write é 😀 "it"\nplease: yes', provider: 'claude', model: ' m ', mode: 'ask', params: { a: '1' } },
        ...over,
    });

    /** `text` with ids and times named in order of appearance. */
    function named(front: RustFront, text: string): string {
        const seen = new Map<string, string>();
        const name = (value: string) => seen.get(value) ?? (seen.set(value, `#${seen.size}`), seen.get(value)!);
        return text
            .replace(/WyJ[A-Za-z0-9_-]+/g, value => Buffer.from(value, 'base64url').toString())
            .replace(/sch_[0-9a-f]{12}/g, name)
            // A map crosses protobuf in any order.
            .replace(/"params":\s*\{[^}]*\}/g, params => [...params].sort().join(''))
            .replace(/coc_at_[A-Za-z0-9_-]{43}/g, 'TOKEN')
            .replace(/[0-9a-f]{64}/g, 'HASH')
            .replaceAll(roots.get(front)!, 'ROOT')
            .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, value => new Date(value).getTime() > Date.now() ? value : 'TIME');
    }

    /** Every schedule file the front has. */
    function files(front: RustFront): string {
        const user = path.join(front.dataDir, 'repos', REPO);
        const shown = [path.join(user, 'schedules'), path.join(user, 'repo-schedule-overrides.json'), path.join(roots.get(front)!, '.github', 'schedules')]
            .flatMap(at => !fs.existsSync(at) ? [] : fs.statSync(at).isFile() ? [at] : fs.readdirSync(at).map(name => path.join(at, name)));
        // User schedules have random names.
        return shown.map(file => `${path.basename(file)}\n${fs.readFileSync(file, 'utf8')}`).sort((a, b) => a.replace(/sch_\w+/g, '').localeCompare(b.replace(/sch_\w+/g, ''))).join('\n');
    }

    it('writes the same schedules', async () => {
        const run = async (front: RustFront, proto: boolean): Promise<string[]> => {
            const log: string[] = [];
            const call = async (method: Method, request: object): Promise<any> => { // eslint-disable-line @typescript-eslint/no-explicit-any
                const answer = await post(front.url, method, request, { proto });
                const output = AutomationService.method[method].output as DescMessage;
                const text = proto && answer.status === 200 ? toJsonString(output, fromBinary(output, answer.body)) : answer.body.toString();
                log.push(named(front, `${method} ${answer.status} ${answer.type}\n${text}\n${files(front)}`));
                return JSON.parse(text);
            };
            const update = (automation: object, updateMask?: string) => call('updateAutomation', { automation, updateMask });
            const first = (await call('createAutomation', { repoId: REPO, automation: input() })).automation;
            const second = (await call('createAutomation', { repoId: REPO, automation: { name: 'By hand', action: { kind: 'AUTOMATION_ACTION_KIND_SCRIPT', prompt: 'x.sh' }, onFailureStop: true } })).automation;
            await call('createAutomation', { projectId: project, automation: input() }).then(made => call('deleteAutomation', { id: made.automation.id }));
            await call('createAutomation', { repoId: REPO, automation: input({ action: { prompt: 'p', params: { a: '2', b: '1' } } }) }).then(made => call('deleteAutomation', { id: made.automation.id }));
            for (const bad of [
                {}, { repoId: REPO }, { repoId: REPO, projectId: project, automation: input() }, { repoId: REPO, automation: {} },
                { repoId: REPO, automation: input({ triggers: [{ cron: { expression: 'every day' } }] }) },
                { repoId: REPO, automation: input({ triggers: [{ repoEvent: { event: 'nope' } }] }) },
                { repoId: REPO, automation: input({ action: { prompt: 'p', mode: 'ralph' } }) },
                { repoId: REPO, automation: input({ action: { prompt: 'p', provider: 'nope' } }) },
                { repoId: REPO, automation: input(), runOnce: true }, { repoId: REPO, automation: input(), refinePrompt: true },
            ]) {await call('createAutomation', bad);}
            await call('createAutomation', { repoId: REPO, automation: input(), validateOnly: true });

            await update({ id: first.id, name: 'Renamed', state: 'AUTOMATION_STATE_PAUSED' }, 'name,state');
            await update({ id: first.id, triggers: [] }, 'triggers');
            await update({ id: first.id, action: { prompt: 'again', kind: 'AUTOMATION_ACTION_KIND_PROMPT', chatPolicy: 'AUTOMATION_CHAT_POLICY_ONE_PER_ITEM' } }, 'action');
            await update({ id: first.id, triggers: [CRON, { api: {} }] }, 'triggers,apiToken');
            await update({ id: first.id, triggers: [{ cron: { expression: '1 2 3' } }] }, 'triggers');
            await update({ id: first.id, name: 'x' }, 'name,createdAt,running');
            await update({ id: first.id, name: 'x' });
            await update({ name: 'x' }, 'name');
            await update({ id: id('sch_none'), name: 'x' }, 'name');
            await update({ id: 'nope', name: 'x' }, 'name');
            await update({ id: first.id }, 'source');

            const moved = (await update({ id: first.id, source: 'AUTOMATION_SOURCE_REPO' }, 'source')).automation;
            await update({ id: moved.id, source: 'AUTOMATION_SOURCE_REPO' }, 'source');
            await update({ id: moved.id, state: 'AUTOMATION_STATE_ACTIVE', name: 'In the repo', triggers: [EVENT] }, 'state,name,triggers');
            await update({ id: moved.id, triggers: [] }, 'apiToken');
            const back = (await update({ id: moved.id, source: 'AUTOMATION_SOURCE_USER' }, 'source')).automation;
            const nightly = { id: id('repo:nightly') };
            await update({ ...nightly, state: 'AUTOMATION_STATE_ACTIVE' }, 'state');
            await update({ ...nightly, name: 'Nightly 2', onFailureStop: true }, 'name,onFailureStop');
            await update({ ...nightly, state: 'AUTOMATION_STATE_PAUSED', name: 'Nightly' }, 'state,name');

            await call('getAutomation', { id: back.id });
            await call('getAutomation', { id: id('repo:old') });
            await call('listAutomations', { repoId: REPO });
            for (const gone of [back.id, back.id, second.id, id('repo:gone'), id('../x'), 'nope', '']) {await call('deleteAutomation', { id: gone });}
            await call('listAutomations', { projectId: project });
            return log;
        };
        for (const proto of [false, true]) {
            const [expected, ...others] = await Promise.all(fronts.map(front => run(front, proto)));
            expect(expected[0]).toMatch(/^createAutomation 200/);
            for (const other of others) {expect(other).toEqual(expected);}
        }
    }, 180_000);

    it('reads the same bytes', async () => {
        const front = fronts[2];
        const made: string[] = [];
        for (const request of [
            { repoId: REPO, automation: input() },
            { projectId: project, automation: input({ name: 'Of the project', triggers: [], state: undefined }) },
            { repoId: REPO, automation: input({ name: 'Third', triggers: [EVENT], action: { prompt: 'p' } }) },
        ]) {
            made.push(JSON.parse((await post(front.url, 'createAutomation', request)).body.toString()).automation.id);
        }
        await post(front.url, 'updateAutomation', { automation: { id: made[0], triggers: [{ api: {} }] }, updateMask: 'apiToken' });
        // A finished run, which only Node knows.
        await post(front.url, 'runAutomation', { id: made[2] });
        await expect.poll(async () => JSON.parse((await post(front.url, 'getAutomation', { id: made[2] })).body.toString()).automation.running ?? false, { timeout: 30_000 }).toBe(false);

        const reads: Array<[Method, object, number]> = [
            ['getAutomation', { id: made[0] }, 200], ['getAutomation', { id: made[1] }, 200], ['getAutomation', { id: made[2] }, 200],
            ['getAutomation', { id: made[0], includeEvents: true }, 200],
            ['getAutomation', { id: id('sch_none') }, 404], ['getAutomation', { id: id('repo:broken') }, 404], ['getAutomation', { id: id('chat-cron:x') }, 404],
            ['getAutomation', { id: id('x', 'ws-none') }, 404], ['getAutomation', { id: '%' }, 404], ['getAutomation', {}, 404],
            ['listAutomationRuns', { id: made[2] }, 200], ['listAutomationRuns', { id: made[0] }, 200], ['listAutomationRuns', { id: id('chat-cron:x') }, 200],
            ['listAutomationRuns', { id: id('sch_none') }, 404], ['listAutomationRuns', { id: '%' }, 404], ['listAutomationRuns', {}, 404],
            ['listAutomations', { projectId: project, projectOnly: true }, 200],
            ['listAutomations', { repoId: 'ws-none' }, 200],
            // The form's check; a next run on the hour, so both ask the same minute.
            ...['0 9 * * 1-5', '0 25 * * *', '0 9 31 2 *', '0/15 * * * *', ' ', 'é'].map((expression): [Method, object, number] => ['checkCronExpression', { expression }, 200]),
        ];
        expect(JSON.parse((await post(front.url, 'listAutomationRuns', { id: made[2] })).body.toString()).runs).toHaveLength(1);
        const compare = async (method: Method, request: object, proto: boolean): Promise<Answer[]> =>
            [await post(front.url, method, request, { proto }), await post(front.url, method, request, { proto, node: true })];
        for (const proto of [false, true]) {
            for (const [method, request, status] of reads) {
                const [here, node] = await compare(method, request, proto);
                expect(here.status, `${method} ${JSON.stringify(request)}`).toBe(status);
                expect(here, `${method} ${JSON.stringify(request)}`).toEqual(node);
            }
            // A repo schedule counts as created when it was read.
            for (const request of [{}, { repoId: REPO }, { projectId: project }, { projectId: project, skipLastRun: true }, { repoId: REPO, includeChats: true }]) {
                const output = AutomationService.method.listAutomations.output;
                const texts = (await compare('listAutomations', request, proto))
                    .map(answer => named(front, proto ? toJsonString(output, fromBinary(output, answer.body)) : answer.body.toString()));
                expect(texts[0], JSON.stringify(request)).toContain('Weekly report');
                expect(texts[0], JSON.stringify(request)).toEqual(texts[1]);
            }
        }
        for (const automation of made) {await post(front.url, 'deleteAutomation', { id: automation });}
    }, 120_000);

    it('keeps every one of many changes at once', async () => {
        for (const front of fronts) {
            const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => post(front.url, 'createAutomation', { repoId: REPO, automation: input({ name: `n${i}` }) })));
            const ids = answers.map(answer => JSON.parse(answer.body.toString()).automation.id as string);
            // One schedule changed through both servers: no field is lost.
            await Promise.all([['name', { name: 'both' }], ['state', { state: 'AUTOMATION_STATE_PAUSED' }], ['onFailureStop', { onFailureStop: true }], ['triggers', { triggers: [] }]]
                .map(([updateMask, fields], i) => post(front.url, 'updateAutomation', { automation: { id: ids[0], ...fields as object }, updateMask }, { node: i % 2 === 0 })));
            for (const node of [false, true]) {
                const got = JSON.parse((await post(front.url, 'getAutomation', { id: ids[0] }, { node })).body.toString()).automation;
                expect(got).toMatchObject({ name: 'both', state: 'AUTOMATION_STATE_PAUSED', onFailureStop: true });
                expect(got.triggers).toBeUndefined();
            }
            await Promise.all(ids.map((automation, i) => post(front.url, 'deleteAutomation', { id: automation }, { node: i % 2 === 0 })));
            expect(fs.existsSync(path.join(front.dataDir, 'repos', REPO, 'schedules'))).toBe(false);
        }
    }, 60_000);

    it('runs a schedule changed in coc-server from Node, at its new time', async () => {
        const front = fronts[2];
        const client = createClient(AutomationService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        const make = async (name: string) => (await client.createAutomation({
            repoId: REPO, automation: { name, state: AutomationState.ACTIVE, triggers: [{ kind: { case: 'cron', value: { expression: '30 9 1 1 *' } } }], action: { prompt: 'p' } },
        })).automation!;
        const everyMinute = [{ kind: { case: 'cron' as const, value: { expression: '* * * * *' } } }];
        const [soon, paused, deleted] = [await make('soon'), await make('paused'), await make('deleted')];
        for (const { id: automation } of [soon, paused, deleted]) {
            await client.updateAutomation({ automation: { id: automation, triggers: everyMinute }, updateMask: { paths: ['triggers'] } });
        }
        await client.updateAutomation({ automation: { id: paused.id, state: AutomationState.PAUSED }, updateMask: { paths: ['state'] } });
        await client.deleteAutomation({ id: deleted.id });
        await expect.poll(async () => (await client.listAutomationRuns({ id: soon.id })).runs.map(run => run.trigger), { timeout: 75_000, interval: 1_000 }).toContain('cron');
        expect((await client.listAutomationRuns({ id: soon.id })).runs[0].status).not.toBe(AutomationRunStatus.MISSED);
        expect((await client.listAutomationRuns({ id: paused.id })).runs).toEqual([]);
        await client.deleteAutomation({ id: soon.id });
        await client.deleteAutomation({ id: paused.id });
    }, 120_000);
});
