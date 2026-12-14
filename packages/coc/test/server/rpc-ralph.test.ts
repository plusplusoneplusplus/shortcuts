import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { RunRalphActionRequestSchema } from '@plusplusoneplusplus/coc-api';
import { createRalphRpc } from '../../src/server/rpc/ralph-rpc';
import { RalphOpError } from '../../src/server/ralph/ralph-op-error';
import { RalphSessionStore } from '../../src/server/ralph/ralph-session-store';
import type { RalphSessionOps } from '../../src/server/ralph/ralph-session-ops';

function fakeOps(overrides: Partial<RalphSessionOps> = {}): RalphSessionOps {
    const reject = () => Promise.reject(new Error('not faked'));
    return {
        continueSession: vi.fn(reject), startNewLoop: vi.fn(reject), resumeSession: vi.fn(reject),
        submitInput: vi.fn(reject), stopSession: vi.fn(reject), submitPr: vi.fn(reject),
        setMaxIterations: vi.fn(reject), countAwaitingInput: vi.fn(reject), getSession: vi.fn(reject),
        ...overrides,
    } as unknown as RalphSessionOps;
}

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
    try { await p; return undefined; } catch (e) { return e instanceof ConnectError ? e.code : undefined; }
}

describe('ChatService Ralph RPCs', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-rpc-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('lists sessions from the store, optionally only those awaiting input', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 'a', { originalGoal: 'goal a', maxIterations: 3 });
        await store.initSession('ws1', 'b', { originalGoal: 'goal b', maxIterations: 5, phase: 'awaiting-input' });
        const rpc = createRalphRpc({ ops: fakeOps(), dataDir });

        const all = await rpc.listRalphSessions({ $typeName: 'coc.v1.ListRalphSessionsRequest', repoId: 'ws1', awaitingInputOnly: false });
        expect(all.sessions.map(s => s.id).sort()).toEqual(['a', 'b']);
        const waiting = await rpc.listRalphSessions({ $typeName: 'coc.v1.ListRalphSessionsRequest', repoId: 'ws1', awaitingInputOnly: true });
        expect(waiting.sessions.map(s => [s.id, s.originalGoal, s.maxIterations])).toEqual([['b', 'goal b', 5]]);
    });

    it('requires repo_id and session_id', async () => {
        const rpc = createRalphRpc({ ops: fakeOps(), dataDir });
        expect(await codeOf(rpc.listRalphSessions({ $typeName: 'coc.v1.ListRalphSessionsRequest', repoId: '', awaitingInputOnly: false }))).toBe(Code.InvalidArgument);
        expect(await codeOf(rpc.getRalphSession({ $typeName: 'coc.v1.GetRalphSessionRequest', repoId: 'ws1', sessionId: '' }))).toBe(Code.InvalidArgument);
    });

    it('maps op errors to Connect codes', async () => {
        const getSession = vi.fn(async () => { throw new RalphOpError(404, 'Ralph session not found'); });
        const stopSession = vi.fn(async () => { throw new RalphOpError(409, 'already stopped'); });
        const rpc = createRalphRpc({ ops: fakeOps({ getSession, stopSession } as Partial<RalphSessionOps>), dataDir });
        expect(await codeOf(rpc.getRalphSession({ $typeName: 'coc.v1.GetRalphSessionRequest', repoId: 'ws1', sessionId: 'x' }))).toBe(Code.NotFound);
        const stop = create(RunRalphActionRequestSchema, { repoId: 'ws1', sessionId: 'x', action: { case: 'stop', value: {} } });
        expect(await codeOf(rpc.runRalphAction(stop))).toBe(Code.FailedPrecondition);
        expect(await codeOf(createRalphRpc({ dataDir }).runRalphAction(stop))).toBe(Code.Unimplemented);
    });

    it('turns actions into the op bodies and returns the session summary', async () => {
        const store = new RalphSessionStore({ dataDir });
        await store.initSession('ws1', 's1', { originalGoal: 'ship it', maxIterations: 4 });
        const continueSession = vi.fn(async () => ({ taskId: 't1', nextIteration: 2, maxIterations: 6 }));
        const submitInput = vi.fn(async () => ({ taskId: 't2' }));
        const rpc = createRalphRpc({ ops: fakeOps({ continueSession, submitInput } as Partial<RalphSessionOps>), dataDir });

        const res = await rpc.runRalphAction(create(RunRalphActionRequestSchema, {
            repoId: 'ws1', sessionId: 's1',
            action: { case: 'continue', value: { additionalIterations: 2, ai: { provider: 'claude', model: 'm', autoProviderRouting: true } } },
        }));
        expect(continueSession).toHaveBeenCalledWith('ws1', 's1', { additionalIterations: 2, provider: 'claude', config: { model: 'm' }, autoProviderRouting: true });
        expect(res).toMatchObject({ taskId: 't1', nextIteration: 2, maxIterations: 6 });
        expect(res.session).toMatchObject({ id: 's1', originalGoal: 'ship it', maxIterations: 4 });

        await rpc.runRalphAction(create(RunRalphActionRequestSchema, {
            repoId: 'ws1', sessionId: 's1',
            action: { case: 'input', value: { answers: [{ values: ['yes'] }, { values: ['a', 'b'], multi: true }], note: 'n' } },
        }));
        expect(submitInput).toHaveBeenCalledWith('ws1', 's1', { answers: ['yes', ['a', 'b']], note: 'n' });
    });
});
