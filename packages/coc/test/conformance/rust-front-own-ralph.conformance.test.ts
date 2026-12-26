/**
 * Ralph sessions on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`), from the start to the
 * final check: one that is launched, one that asks the user, and the runs of a schedule. The iterations are
 * chats with the fake CLI of other tests, whose script the goal picks. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AutomationRunStatus, AutomationService, ChatService, encodeAutomationId, EventService, ProjectService, WatchRequestSchema } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-ralph';
const until = <T>(check: () => T | Promise<T>, timeout = 60_000) => vi.waitFor(check, { timeout, interval: 100 });

describe.skipIf(why !== undefined)(`Ralph without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    const watching = new AbortController();
    /** The sessions the pages were told of. */
    const told = new Set<string>();

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const session = async (id: string) => (await client(AutomationService).getAutomation({ id: encodeAutomationId(REPO, `ralph:${id}`) })).automation!.ralph!;
    const launch = async (goalSpec: string) => (await client(AutomationService).createAutomation({ ralph: { kind: { case: 'launch', value: { goalSpec, repoId: REPO, ai: { provider: 'copilot' } } } } })).ralph!;
    const complete = (id: string) => until(async () => {
        const { phase, terminalReason, hasInFlightTask } = await session(id);
        expect({ phase, terminalReason, hasInFlightTask }).toEqual({ phase: 'complete', terminalReason: 'RALPH_COMPLETE', hasInFlightTask: false });
    });

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-ralph-')));
        front = await startWithoutNode(dir, REPO, { maxRalphIterations: 7 }, 'ralph:\n  enabled: true\n');
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'Ralph' });
        const changes = client(EventService).watch(create(WatchRequestSchema, { subscriptions: [{ id: 'r', target: { case: 'changes', value: { topics: ['ralph'] } } }] }), { signal: watching.signal });
        await new Promise<void>((resolve, reject) => {
            void (async () => {
                for await (const { event } of changes) {
                    if (event.case === 'synced') {resolve();}
                    if (event.case === 'changed') {event.value.ids.forEach(id => told.add(id));}
                }
            })().catch(error => watching.signal.aborted || reject(error as Error));
        });
    }, 120_000);

    afterAll(async () => {
        watching.abort();
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('a launched session goes on to its final check, and through a loop for the gap that finds', async () => {
        const capabilities = (await client(AutomationService).createAutomation({ ralph: { kind: { case: 'capabilities', value: {} } } })).ralph!.capabilities;
        expect(capabilities).toMatchObject({ grilling: true, approvedStart: true, version: 1 });
        const { sessionId, chatId } = await launch('Leave a gap');
        await complete(sessionId);
        const { record, maxIterations } = await session(sessionId);
        // The repo's number, for each of the two loops.
        expect(maxIterations).toBe(14);
        expect(record).toMatchObject({ loops: [{ loopIndex: 1 }, { loopIndex: 2 }], finalChecks: [{ hasGaps: true }, { hasGaps: false }] });
        await until(() => expect(told).toContain(sessionId));
        expect((await client(ChatService).getChat({ id: chatId })).chat?.repoId).toBe(REPO);
    }, 120_000);

    it('a session waits for the answers it asks the user for, then goes on', async () => {
        const { sessionId } = await launch('Something unclear');
        // The questions are stored right after the phase.
        await until(async () => expect((await session(sessionId)).record).toMatchObject({ phase: 'awaiting-input', pendingInput: {} }));
        await client(AutomationService).runAutomation({ id: encodeAutomationId(REPO, `ralph:${sessionId}`), ralphAction: { case: 'ralphInput', value: { answers: [{ values: ['Red, please'] }] } } });
        await complete(sessionId);
    }, 120_000);

    it('the run of a schedule lasts as long as the session it starts, and fails with it', async () => {
        const files = path.join(dir, 'repo/.github/schedules');
        fs.mkdirSync(files, { recursive: true });
        const run = async (name: string, goal: string) => {
            fs.writeFileSync(path.join(files, `${name}.yml`), `name: ${name}\non:\n  schedule: "0 3 1 1 *"\ntarget: ${goal}\nprovider: copilot\nmode: ralph\n`);
            const automation = (await client(AutomationService).listAutomations({ repoId: REPO })).automations.find(listed => listed.name === name);
            await client(AutomationService).runAutomation({ id: automation!.id });
            return until(async () => {
                const { runs } = await client(AutomationService).listAutomationRuns({ id: automation!.id });
                expect(runs[0].status).not.toBe(AutomationRunStatus.RUNNING);
                return runs[0];
            });
        };
        const sessions = async () => (await client(AutomationService).listAutomations({ repoId: REPO, ralph: true })).automations.map(({ ralph }) => ralph!);
        expect(await run('halves', 'Do both halves')).toMatchObject({ status: AutomationRunStatus.SUCCEEDED });
        const [done] = (await sessions()).filter(({ originalGoal }) => originalGoal.includes('Do both halves'));
        expect(done).toMatchObject({ phase: 'complete', terminalReason: 'RALPH_COMPLETE', maxIterations: 7 });
        await until(() => expect(told).toContain(done.id));
        expect((await run('broken', 'Something broken')).status).toBe(AutomationRunStatus.FAILED);
    }, 180_000);
});
