/**
 * Projects and schedules on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): making and
 * deleting a project, the automations it lists, a repo's schedule files, and clocks that go on after a
 * restart. The runs are chats with the fake CLI of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationActionKind, AutomationRunStatus, AutomationService, AutomationState, ChatService, ChatState, ProjectService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-schedules';
const until = <T>(check: () => T | Promise<T>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

describe.skipIf(why !== undefined)(`Schedules without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    let project: string;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const start = async () => { front = await startWithoutNode(dir, REPO); };
    const list = async (scope: { projectId?: string; repoId?: string; projectOnly?: boolean }) => (await client(AutomationService).listAutomations(scope)).automations;
    const names = async (scope: Parameters<typeof list>[0]) => (await list(scope)).map(({ name }) => name).sort();
    const create = async (name: string, repoId: string, cron?: string) => (await client(AutomationService).createAutomation({
        repoId,
        automation: {
            name, state: AutomationState.ACTIVE, action: { kind: AutomationActionKind.PROMPT, prompt: `Look at ${name}`, provider: 'copilot' },
            triggers: cron ? [{ kind: { case: 'cron', value: { expression: cron } } }] : [],
        },
    })).automation!;
    const file = (name: string) => path.join(dir, 'repo/.github/schedules', name);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-schedules-')));
        await start();
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'Schedules' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a new project takes its chats, and gives them back when it is deleted', async () => {
        const projects = client(ProjectService);
        const chat = (await client(ChatService).createChat({ repoId: REPO, text: 'hello', model: { provider: 'copilot' } })).chat!.id;
        const owner = async () => {
            const { projectId, repoId } = (await client(ChatService).getChat({ id: chat })).chat!;
            return projectId || repoId;
        };
        // A chat that works stays where it is until it is done.
        await until(async () => expect((await client(ChatService).getChat({ id: chat })).chat?.state).not.toBe(ChatState.WORKING));
        const gone = (await projects.createProject({ name: 'Gone', repoIds: [REPO] })).project!.id;
        await until(async () => expect(await owner()).toBe(gone));
        await projects.deleteProject({ id: gone });
        await until(async () => expect(await owner()).toBe(REPO));
        project = (await projects.createProject({ name: 'Kept', repoIds: [REPO] })).project!.id;
        expect((await projects.getProject({ id: project })).project?.name).toBe('Kept');
    }, 120_000);

    it('lists the automations of a project and its repos, with the last run', async () => {
        const { id } = await create('by hand', REPO);
        fs.mkdirSync(path.dirname(file('x')), { recursive: true });
        fs.writeFileSync(file('nightly.yml'), 'name: Nightly\non:\n  schedule: "0 3 1 1 *"\ntarget: Check the night build\n');
        expect(await names({ projectId: project })).toEqual(['Nightly', 'by hand']);
        expect(await names({ projectId: project, projectOnly: true })).toEqual([]);
        expect(await names({})).toEqual(['Nightly', 'by hand']);

        const { run } = await client(AutomationService).runAutomation({ id });
        expect(run?.status).toBe(AutomationRunStatus.SUCCEEDED);
        const [listed] = (await list({ repoId: REPO })).filter(automation => automation.id === id);
        expect(listed).toMatchObject({ running: false, lastRun: { id: run!.id } });
        expect((await client(ChatService).getChat({ id: run!.chatId })).chat?.state).toBe(ChatState.IDLE);
    }, 60_000);

    it('fires at its time: a new schedule, one from before a restart, and an edited file', async () => {
        const old = await create('old', REPO, '* * * * *');
        const write = (cron: string) => fs.writeFileSync(file('edited.yml'), `name: Edited\non:\n  schedule: "${cron}"\ntarget: Look at edited\nprovider: copilot\n`);
        write('0 3 1 1 *');
        await front.kill();
        await start();
        const fresh = await create('fresh', REPO, '* * * * *');
        // A repo's own schedules start paused.
        const edited = (await list({ repoId: REPO })).find(({ name }) => name === 'Edited')!;
        await client(AutomationService).updateAutomation({ automation: { id: edited.id, state: AutomationState.ACTIVE }, updateMask: { paths: ['state'] } });
        // As Git or an editor changes it.
        write('* * * * *');
        for (const { id } of [old, fresh, edited]) {
            await until(async () => {
                const { runs } = await client(AutomationService).listAutomationRuns({ id });
                expect(runs[0]).toMatchObject({ trigger: 'cron', status: AutomationRunStatus.SUCCEEDED });
            }, 100_000);
        }
        for (const { id } of [old, fresh]) {await client(AutomationService).deleteAutomation({ id });}
        fs.rmSync(file('edited.yml'));
        expect(await names({ repoId: REPO })).toEqual(['Nightly', 'by hand']);
    }, 180_000);

    it('lists them while nothing starts them', async () => {
        await front.kill();
        front = await startWithoutNode(dir, REPO, {}, '', { COC_STORE_OWNER_SCHEDULE_RUNS: 'node' });
        const listed = await list({ projectId: project });
        expect(listed.map(({ name, running, lastRun }) => [name, running, lastRun?.status]).sort()).toEqual([
            ['Nightly', false, undefined], ['by hand', false, AutomationRunStatus.SUCCEEDED],
        ]);
    }, 60_000);
});
