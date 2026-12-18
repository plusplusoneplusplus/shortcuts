import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { RalphStartSchema, RunAutomationRequestSchema } from '@plusplusoneplusplus/coc-api';
import { createRalphAutomations as createRalphRpc, ralphAutomationId, ralphKeyOf } from '../../src/server/rpc/ralph-automations';
import { RalphOpError } from '../../src/server/ralph/ralph-op-error';
import { RalphSessionStore } from '../../src/server/ralph/ralph-session-store';
import type { RalphSessionOps } from '../../src/server/ralph/ralph-session-ops';

function fakeOps(overrides: Partial<RalphSessionOps> = {}): RalphSessionOps {
    const reject = () => Promise.reject(new Error('not faked'));
    return {
        continueSession: vi.fn(reject), startNewLoop: vi.fn(reject), resumeSession: vi.fn(reject),
        submitInput: vi.fn(reject), stopSession: vi.fn(reject), submitPr: vi.fn(reject),
        setMaxIterations: vi.fn(reject), countAwaitingInput: vi.fn(reject), getSession: vi.fn(reject),
        capabilities: vi.fn(() => ({ grilling: true, version: 1, approvedStart: true })),
        launch: vi.fn(reject), startFromInterview: vi.fn(reject), approveStart: vi.fn(reject), promote: vi.fn(reject),
        ...overrides,
    } as unknown as RalphSessionOps;
}

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
    try { await p; return undefined; } catch (e) { return e instanceof ConnectError ? e.code : undefined; }
}

describe('Ralph sessions as automations', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-rpc-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('lists sessions from the store, optionally only those awaiting input', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 'a', { originalGoal: 'goal a', maxIterations: 3 });
        await store.initSession('ws1', 'b', { originalGoal: 'goal b', maxIterations: 5, phase: 'awaiting-input' });
        const rpc = createRalphRpc({ ops: fakeOps(), dataDir });

        const all = await rpc.list('ws1', false);
        expect(all.map(a => a.ralph?.id).sort()).toEqual(['a', 'b']);
        expect(all.map(a => ralphKeyOf(a.id))).toContainEqual({ repoId: 'ws1', sessionId: 'a' });
        const waiting = await rpc.list('ws1', true);
        expect(waiting.map(a => [a.ralph?.id, a.ralph?.originalGoal, a.ralph?.maxIterations, a.name, a.repoId])).toEqual([['b', 'goal b', 5, 'goal b', 'ws1']]);
    });

    it('lists the waiting sessions of many repos in one call, each tagged with its repo', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 'a', { originalGoal: 'a', maxIterations: 3, phase: 'awaiting-input' });
        await store.initSession('ws2', 'b', { originalGoal: 'b', maxIterations: 3 });
        await store.initSession('ws3', 'c', { originalGoal: 'c', maxIterations: 3, phase: 'awaiting-input' });
        await store.initSession('ws3', 'd', { originalGoal: 'd', maxIterations: 3, phase: 'awaiting-input' });
        const rpc = createRalphRpc({ ops: fakeOps(), dataDir });
        const waiting = await rpc.list('', true, ['ws1', 'ws2', 'ws3', 'none', 'ws3']);
        expect(waiting.map(a => [a.repoId, a.ralph?.id]).sort()).toEqual([['ws1', 'a'], ['ws3', 'c'], ['ws3', 'd']]);
        expect(await codeOf(rpc.list('', true, ['ws1', '']))).toBe(Code.InvalidArgument);
    });

    it('requires repo_id and session_id', async () => {
        const rpc = createRalphRpc({ ops: fakeOps(), dataDir });
        expect(await codeOf(rpc.list('', false))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.get('ws1', ''))).toBe(Code.InvalidArgument);
    });

    it('maps op errors to Connect codes', async () => {
        const getSession = vi.fn(async () => { throw new RalphOpError(404, 'Ralph session not found'); });
        const stopSession = vi.fn(async () => { throw new RalphOpError(409, 'already stopped'); });
        const rpc = createRalphRpc({ ops: fakeOps({ getSession, stopSession } as Partial<RalphSessionOps>), dataDir });
        expect(await codeOf(rpc.get('ws1', 'x'))).toBe(Code.NotFound);
        const stop = create(RunAutomationRequestSchema, { id: ralphAutomationId('ws1', 'x'), ralphAction: { case: 'ralphStop', value: {} } }).ralphAction;
        expect(await codeOf(rpc.run('ws1', 'x', stop))).toBe(Code.FailedPrecondition);
        expect(await codeOf(createRalphRpc({ dataDir }).run('ws1', 'x', stop))).toBe(Code.Unimplemented);
    });

    it('turns actions into the op bodies and returns the session summary', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 's1', { originalGoal: 'ship it', maxIterations: 4 });
        const continueSession = vi.fn(async () => ({ taskId: 't1', nextIteration: 2, maxIterations: 6 }));
        const submitInput = vi.fn(async () => ({ taskId: 't2' }));
        const rpc = createRalphRpc({ ops: fakeOps({ continueSession, submitInput } as Partial<RalphSessionOps>), dataDir });

        const { ralph: res, automation } = await rpc.run('ws1', 's1', create(RunAutomationRequestSchema, {
            ralphAction: { case: 'ralphContinue', value: { additionalIterations: 2, ai: { provider: 'claude', model: 'm', autoProviderRouting: true } } },
        }).ralphAction);
        expect(automation?.id).toBe(ralphAutomationId('ws1', 's1'));
        expect(continueSession).toHaveBeenCalledWith('ws1', 's1', { additionalIterations: 2, provider: 'claude', config: { model: 'm' }, autoProviderRouting: true });
        expect(res).toMatchObject({ taskId: 't1', nextIteration: 2, maxIterations: 6 });
        expect(res.session).toMatchObject({ id: 's1', originalGoal: 'ship it', maxIterations: 4 });

        await rpc.run('ws1', 's1', create(RunAutomationRequestSchema, {
            ralphAction: { case: 'ralphInput', value: { answers: [{ values: ['yes'] }, { values: ['a', 'b'], multi: true }], note: 'n' } },
        }).ralphAction);
        expect(submitInput).toHaveBeenCalledWith('ws1', 's1', { answers: ['yes', ['a', 'b']], note: 'n' });
    });

    describe('start (CreateAutomation ralph)', () => {
        it('answers capabilities', async () => {
            const rpc = createRalphRpc({ ops: fakeOps(), dataDir });
            const res = await rpc.start(create(RalphStartSchema, { kind: { case: 'capabilities', value: {} } }));
            expect(res.capabilities).toMatchObject({ grilling: true, version: 1, approvedStart: true });
        });

        it('launches with the old REST body and maps the result', async () => {
            const launch = vi.fn(async () => ({ processId: 'queue_a', sessionId: 'ralph-1', phase: 'grilling', workspaceId: 'ws1', worktree: { path: '/wt', baseSha: 'abc' } }));
            const rpc = createRalphRpc({ ops: fakeOps({ launch } as Partial<RalphSessionOps>), dataDir });
            const res = await rpc.start(create(RalphStartSchema, { kind: { case: 'launch', value: {
                goalSpec: '## Goal\nShip', entryPoint: 'grill', repoId: 'ws1', title: 'T', spawnedFromChatId: 'p1', requestId: 'r1',
                ai: { provider: 'codex', effortTier: 'medium' }, worktree: { enabled: true },
            } } }));
            expect(launch).toHaveBeenCalledWith({
                goalSpec: '## Goal\nShip', entryPoint: 'grill', requestId: 'r1', spawnedFromProcessId: 'p1', workspaceId: 'ws1',
                worktree: { enabled: true }, title: 'T', provider: 'codex', config: { effortTier: 'medium' },
            });
            expect(res).toMatchObject({ chatId: 'queue_a', sessionId: 'ralph-1', phase: 'grilling', repoId: 'ws1', worktree: { path: '/wt', baseSha: 'abc' } });
        });

        it('turns an approval receipt into the admitted body and maps the reservation', async () => {
            const approveStart = vi.fn(async (_id: string, body: any) => (body.action === 'admitted' ? { admitted: true } : { requestId: 'req-1' }));
            const rpc = createRalphRpc({ ops: fakeOps({ approveStart } as Partial<RalphSessionOps>), dataDir });
            const reserved = await rpc.start(create(RalphStartSchema, { kind: { case: 'approval', value: {
                chatId: 'queue_g', targetKey: 'srv:ws2', goalSpec: '## Goal\nX', goalRevision: 'rev1',
            } } }));
            expect(approveStart).toHaveBeenLastCalledWith('queue_g', { targetKey: 'srv:ws2', goalSpec: '## Goal\nX', goalRevision: 'rev1' });
            expect(reserved.requestId).toBe('req-1');
            const admitted = await rpc.start(create(RalphStartSchema, { kind: { case: 'approval', value: {
                chatId: 'queue_g', requestId: 'req-1', execution: { repoId: 'ws2', sessionId: 's2', chatId: 'queue_e', remote: true },
            } } }));
            expect(approveStart).toHaveBeenLastCalledWith('queue_g', { action: 'admitted', requestId: 'req-1',
                execution: { workspaceId: 'ws2', sessionId: 's2', processId: 'queue_e', remote: true } });
            expect(admitted.admitted).toBe(true);
        });

        it('starts from an interview and promotes, mapping op errors', async () => {
            const startFromInterview = vi.fn(async () => { throw new RalphOpError(409, 'stale goal'); });
            const promote = vi.fn(async () => ({ promoted: true, processId: 'queue_p', sessionId: 'ralph-p', synthesisTaskId: 'queue_s' }));
            const rpc = createRalphRpc({ ops: fakeOps({ startFromInterview, promote } as Partial<RalphSessionOps>), dataDir });
            expect(await codeOf(rpc.start(create(RalphStartSchema, { kind: { case: 'interview', value: { chatId: 'queue_g', goalSpec: 'x' } } }))))
                .toBe(Code.FailedPrecondition);
            expect(await codeOf(rpc.start(create(RalphStartSchema, { kind: { case: 'interview', value: { goalSpec: 'x' } } }))))
                .toBe(Code.InvalidArgument);
            const res = await rpc.start(create(RalphStartSchema, { kind: { case: 'promote', value: { chatId: 'queue_p', repoId: 'ws1', extraGuidance: 'focus' } } }));
            expect(promote).toHaveBeenCalledWith('queue_p', { workspaceId: 'ws1', extraGuidance: 'focus' });
            expect(res).toMatchObject({ chatId: 'queue_p', sessionId: 'ralph-p', synthesisChatId: 'queue_s' });
            expect(await codeOf(rpc.start(create(RalphStartSchema, {})))).toBe(Code.InvalidArgument);
        });
    });
});
