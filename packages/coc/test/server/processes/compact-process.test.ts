/**
 * compactProcess — the compaction service shared by the compact route and the
 * Teams/WhatsApp `compact` command.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { CompactUnsupportedError } from '../../../src/agents';
import { APIError } from '../../../src/server/errors';
import { serverTurns } from '../../../src/server/executors/server-turns';
import { compactGuardError, compactProcess } from '../../../src/server/processes/compact-process';

const compactSession = vi.fn();
const requestedProviders: string[] = [];

vi.mock('../../../src/agents', async () => {
    const actual = await vi.importActual('../../../src/agents');
    return {
        ...actual as object,
        sdkServiceRegistry: { getOrThrow: (provider: string) => {
            requestedProviders.push(provider);
            return { compactSession };
        } },
    };
});

function makeProcess(patch: Partial<AIProcess> = {}): AIProcess {
    return {
        id: 'proc-1', type: 'chat', status: 'completed', promptPreview: 'hi', fullPrompt: 'hi',
        startTime: new Date(), sdkSessionId: 'sess-1', currentTokens: 82_000,
        metadata: { type: 'chat', workspaceId: 'ws-1' }, ...patch,
    } as AIProcess;
}

function makeStore() {
    return {
        updateProcess: vi.fn().mockResolvedValue(undefined),
        emitProcessEvent: vi.fn(),
        appendConversationTurn: vi.fn().mockResolvedValue(undefined),
    };
}

async function expectAPIError(promise: Promise<unknown>, statusCode: number, code: string) {
    const error = await promise.then(() => undefined, (err: unknown) => err);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toMatchObject({ statusCode, code });
}

describe('compactProcess', () => {
    let store: ReturnType<typeof makeStore>;

    beforeEach(() => {
        compactSession.mockReset();
        requestedProviders.length = 0;
        store = makeStore();
    });

    it('rejects a process without an SDK session with 400 and touches nothing', async () => {
        await expectAPIError(compactProcess(store, makeProcess({ sdkSessionId: undefined })), 400, 'BAD_REQUEST');
        expect(store.updateProcess).not.toHaveBeenCalled();
        expect(compactSession).not.toHaveBeenCalled();
    });

    it.each([
        ['running', {}],
        ['queued', {}],
        ['completed', { pendingMessages: [{ id: 'm1' }] }],
    ])('rejects a non-idle (%s) conversation with 409 CONVERSATION_NOT_IDLE', async (status, patch) => {
        const proc = makeProcess({ status: status as AIProcess['status'], ...patch } as Partial<AIProcess>);
        expect(compactGuardError(proc)?.code).toBe('CONVERSATION_NOT_IDLE');
        await expectAPIError(compactProcess(store, proc), 409, 'CONVERSATION_NOT_IDLE');
        expect(compactSession).not.toHaveBeenCalled();
    });

    it('maps an unsupported provider to 422 and restores the prior status', async () => {
        compactSession.mockRejectedValue(new CompactUnsupportedError('codex'));
        await expectAPIError(compactProcess(store, makeProcess()), 422, 'COMPACT_UNSUPPORTED');
        expect(store.updateProcess).toHaveBeenLastCalledWith('proc-1', expect.objectContaining({
            status: 'completed',
            metadata: expect.objectContaining({ compaction: expect.objectContaining({ state: 'failed' }) }),
        }), expect.anything());
    });

    it('runs the compaction in the chat\'s working directory', async () => {
        compactSession.mockResolvedValue({ success: true, messagesRemoved: 1, tokensRemoved: 10 });
        await compactProcess(store, makeProcess({ workingDirectory: '/repo/chat' }));
        expect(compactSession).toHaveBeenCalledWith('sess-1', undefined, { workingDirectory: '/repo/chat' });
    });

    it('maps other provider failures to 500', async () => {
        compactSession.mockRejectedValue(new Error('boom'));
        await expectAPIError(compactProcess(store, makeProcess()), 500, 'INTERNAL_ERROR');
    });

    it('waits for coc-server to release an idle Codex chat before compacting', async () => {
        let release!: () => void;
        const closeWarm = vi.spyOn(serverTurns(), 'closeWarm').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        compactSession.mockResolvedValue({ success: true });
        try {
            const pending = compactProcess(store, makeProcess({ metadata: { type: 'chat', provider: 'codex' } }));
            await vi.waitFor(() => expect(closeWarm).toHaveBeenCalledWith(['proc-1']));
            expect(compactSession).not.toHaveBeenCalled();
            release();
            await pending;
            expect(requestedProviders).toEqual(['codex']);
            expect(compactSession).toHaveBeenCalledOnce();
        } finally {
            closeWarm.mockRestore();
        }
    });

    it('reports a release failure without compacting and restores the chat', async () => {
        const closeWarm = vi.spyOn(serverTurns(), 'closeWarm').mockRejectedValueOnce(new Error('server unavailable'));
        try {
            await expect(compactProcess(store, makeProcess({ metadata: { type: 'chat', provider: 'codex' } })))
                .rejects.toThrow('Failed to compact SDK session: Could not release the warm chat process in coc-server: server unavailable');
            expect(compactSession).not.toHaveBeenCalled();
            expect(store.updateProcess).toHaveBeenLastCalledWith('proc-1', expect.objectContaining({
                status: 'completed', metadata: expect.objectContaining({ compaction: expect.objectContaining({ state: 'failed' }) }),
            }), expect.anything());
        } finally {
            closeWarm.mockRestore();
        }
    });

    it('compacts, persists usage and a display-only turn, and reports tokens before → after', async () => {
        const result = { success: true, messagesRemoved: 4, tokensRemoved: 68_000 };
        compactSession.mockResolvedValue(result);
        const outcome = await compactProcess(store, makeProcess(), '  focus on relay  ');
        expect(compactSession).toHaveBeenCalledWith('sess-1', '  focus on relay  ');
        expect(outcome).toEqual({ result, tokensBefore: 82_000, tokensAfter: 14_000 });
        expect(store.updateProcess).toHaveBeenNthCalledWith(1, 'proc-1', expect.objectContaining({ status: 'running' }), expect.anything());
        expect(store.updateProcess).toHaveBeenLastCalledWith('proc-1', expect.objectContaining({
            status: 'completed', currentTokens: 14_000,
            metadata: expect.objectContaining({ workspaceId: 'ws-1', compaction: expect.objectContaining({ state: 'completed' }) }),
        }), expect.anything());
        const build = store.appendConversationTurn.mock.calls[0][1];
        expect(build(3)).toMatchObject({ role: 'assistant', displayOnly: true, turnIndex: 3 });
    });

    it('treats blank instructions as none and omits tokens when usage is unknown', async () => {
        compactSession.mockResolvedValue({ success: true });
        const outcome = await compactProcess(store, makeProcess({ currentTokens: undefined }), '   ');
        expect(compactSession).toHaveBeenCalledWith('sess-1', undefined);
        expect(outcome.tokensBefore).toBeUndefined();
        expect(outcome.tokensAfter).toBeUndefined();
    });

    it.each([undefined, 'ask', 'autopilot', 'ralph', 'unknown'])('does not infer Sentinel from autoCompact.enabled (mode=%s)', async mode => {
        compactSession.mockResolvedValue({ success: true });
        await compactProcess(store, makeProcess({
            metadata: { type: 'chat', mode, autoCompact: { enabled: true, thresholdTokens: 800 } },
        }));
        expect(compactSession).toHaveBeenCalledWith('sess-1', undefined);
    });

    it('keeps explicit manual Sentinel instructions as the verbatim override', async () => {
        compactSession.mockResolvedValue({ success: true });
        const customInstructions = '  Keep only this focus.  ';
        await compactProcess(store, makeProcess({
            metadata: { type: 'chat', workspaceId: 'ws-1', mode: 'sentinel',
                autoCompact: { enabled: false, thresholdTokens: 800 } },
        }), customInstructions);
        expect(compactSession).toHaveBeenCalledWith('sess-1', customInstructions);
        expect(store.updateProcess).toHaveBeenLastCalledWith('proc-1', expect.objectContaining({
            metadata: expect.objectContaining({
                autoCompact: { enabled: false, thresholdTokens: 800 },
                compaction: expect.objectContaining({ customInstructions }),
            }),
        }), expect.anything());
    });

    describe('of a chat that coc-server runs', () => {
        const compact = vi.spyOn(serverTurns(), 'compact');
        const compacts = vi.spyOn(serverTurns(), 'compacts');
        beforeEach(() => { compacts.mockReturnValue(true); });
        afterEach(() => { compacts.mockReset(); compact.mockReset(); });

        it.each(['copilot', 'claude'])('has coc-server compact %s without releasing it', async provider => {
            const closeWarm = vi.spyOn(serverTurns(), 'closeWarm');
            const result = { success: true, messagesRemoved: 4, tokensRemoved: 68_000 };
            compact.mockResolvedValue({ result, usage: { currentTokens: 14_000 } });
            const outcome = await compactProcess(store, makeProcess({ status: 'failed', workingDirectory: '/repo', metadata: { type: 'chat', provider } }), 'focus on relay');
            expect(outcome).toEqual({ result, tokensBefore: 82_000, tokensAfter: 14_000 });
            expect(compacts).toHaveBeenCalledWith(provider);
            expect(compact).toHaveBeenCalledWith('proc-1', 'failed', 'focus on relay');
            expect(closeWarm).not.toHaveBeenCalled();
            closeWarm.mockRestore();
            expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-1', { type: 'token-usage', sessionCurrentTokens: 14_000 });
            expect(store.updateProcess).not.toHaveBeenCalled();
            expect(store.appendConversationTurn).not.toHaveBeenCalled();
            expect(compactSession).not.toHaveBeenCalled();
        });

        it('still refuses one that is busy', async () => {
            await expectAPIError(compactProcess(store, makeProcess({ status: 'running' })), 409, 'CONVERSATION_NOT_IDLE');
            expect(compact).not.toHaveBeenCalled();
        });

        it('never does it here when coc-server could not', async () => {
            compact.mockResolvedValueOnce({ error: 'no such command', unsupported: true });
            await expectAPIError(compactProcess(store, makeProcess()), 422, 'COMPACT_UNSUPPORTED');
            compact.mockResolvedValueOnce({ error: 'boom', unsupported: false });
            await expect(compactProcess(store, makeProcess())).rejects.toThrow('Failed to compact SDK session: boom');
            compact.mockRejectedValueOnce(new Error('coc-server is gone'));
            await expect(compactProcess(store, makeProcess())).rejects.toThrow('Failed to compact SDK session: coc-server is gone');
            expect(compactSession).not.toHaveBeenCalled();
        });
    });
});
