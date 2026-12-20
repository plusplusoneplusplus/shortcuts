import { targetToken } from '@plusplusoneplusplus/coc-shared/coc';
/**
 * CLITaskExecutor.steerProcess() unit tests
 *
 * Verifies the steerProcess method on the queue executor bridge:
 * - Returns true when the SDK session is steered successfully
 * - Returns false when no process exists
 * - Returns false when process has no sdkSessionId
 * - Returns false when steerSession fails
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockProcessStore, createProcessFixture, createCompletedProcessWithSession } from './helpers/mock-process-store';
import { createMockSDKService } from '../helpers/mock-sdk-service';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
    };
});

const sdkMocks = createMockSDKService();
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('child_process', () => ({
    spawn: vi.fn(() => {
        const cp = new (require('events').EventEmitter)();
        (cp as any).stdout = new (require('events').EventEmitter)();
        (cp as any).stderr = new (require('events').EventEmitter)();
        (cp as any).pid = 12345;
        setTimeout(() => cp.emit('close', 0), 10);
        return cp;
    }),
}));

// Import after mocks
const { CLITaskExecutor } = await import('../../src/server/queue/queue-executor-bridge');

describe('CLITaskExecutor.steerProcess()', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let executor: InstanceType<typeof CLITaskExecutor>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        executor = new CLITaskExecutor(store, { aiService: sdkMocks.service as any });
    });

    it('steers a legacy Sentinel chat with the plain message', async () => {
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        proc.metadata = { ...proc.metadata, mode: 'sentinel' };
        store.processes.set('proc-1', proc);
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        const content = targetToken({ kind: 'server', serverIdentity: 'durable-target' }, '#ubuntu-arm');
        await executor.steerProcess('proc-1', content);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-1', content);
    });

    it('returns true when steerSession succeeds', async () => {
        store.processes.set('proc-1', createCompletedProcessWithSession('proc-1', 'sess-1'));
        sdkMocks.mockSteerSession.mockResolvedValue(true);

        const result = await executor.steerProcess!('proc-1', 'steer me');

        expect(result).toBe(true);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-1', 'steer me');
    });

    it('forwards attachments (images sent mid-turn) to the SDK steer', async () => {
        store.processes.set('proc-1', createCompletedProcessWithSession('proc-1', 'sess-1'));
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        const attachments = [{ type: 'file' as const, path: '/tmp/coc-attach-x/shot.png' }];

        const result = await executor.steerProcess!('proc-1', 'see image', undefined, attachments);

        expect(result).toBe(true);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-1', 'see image', attachments);
    });

    it('refuses to steer attachments into a WSL workspace turn so they queue instead', async () => {
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        proc.workingDirectory = '\\\\wsl.localhost\\Ubuntu\\home\\me\\repo';
        store.processes.set('proc-1', proc);
        sdkMocks.mockSteerSession.mockResolvedValue(true);

        const result = await executor.steerProcess!('proc-1', 'see image', undefined, [{ type: 'file', path: '/tmp/a.png' }]);

        expect(result).toBe(false);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
    });

    it('returns false when process does not exist', async () => {
        const result = await executor.steerProcess!('nonexistent', 'msg');
        expect(result).toBe(false);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
    });

    it('returns false when process has no sdkSessionId', async () => {
        store.processes.set('proc-no-sess', createProcessFixture({
            id: 'proc-no-sess',
            status: 'running',
        }));

        const result = await executor.steerProcess!('proc-no-sess', 'msg');
        expect(result).toBe(false);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
    });

    it('returns false when steerSession returns false', async () => {
        store.processes.set('proc-2', createCompletedProcessWithSession('proc-2', 'sess-2'));
        sdkMocks.mockSteerSession.mockResolvedValue(false);

        const result = await executor.steerProcess!('proc-2', 'msg');

        expect(result).toBe(false);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-2', 'msg');
    });

    it('steers the live turn session before its id is persisted', async () => {
        store.processes.set('proc-early', createProcessFixture({ id: 'proc-early', status: 'running' }));
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        (executor as any).inFlightTurns.set('proc-early', {
            provider: 'copilot', controller: new AbortController(), sessionId: 'live-sess',
        });

        expect(await executor.steerProcess!('proc-early', 'early steer')).toBe(true);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('live-sess', 'early steer');
    });

    it('prefers the live turn session over the persisted binding', async () => {
        store.processes.set('proc-4', createCompletedProcessWithSession('proc-4', 'old-sess'));
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        (executor as any).inFlightTurns.set('proc-4', {
            provider: 'copilot', controller: new AbortController(), sessionId: 'new-sess',
        });

        await executor.steerProcess!('proc-4', 'msg');
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('new-sess', 'msg');
    });

    it('does not steer while compaction is running, even with a live turn', async () => {
        const proc = createCompletedProcessWithSession('proc-5', 'sess-5');
        proc.metadata = { ...proc.metadata, compaction: { state: 'running' } as any };
        store.processes.set('proc-5', proc);
        (executor as any).inFlightTurns.set('proc-5', {
            provider: 'copilot', controller: new AbortController(), sessionId: 'sess-5',
        });

        expect(await executor.steerProcess!('proc-5', 'msg')).toBe(false);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
    });

    describe('open posted ask_user questions', () => {
        const posted = {
            batchId: 'b1', questionId: 'q-os', question: 'Which OS?', type: 'select' as const,
            turnIndex: 1, index: 0, batchSize: 1, detached: true,
        };
        const handles = (offersAskUser: boolean) => ({
            answerQuestion: () => false, skipQuestion: () => false, answerQuestions: () => false,
            cancelAll: () => {}, hasPending: () => false, offersAskUser,
        });

        function setUp(pendingAskUser: unknown[], offersAskUser: boolean) {
            const proc = createCompletedProcessWithSession('proc-q', 'sess-q');
            (proc as any).pendingAskUser = pendingAskUser;
            store.processes.set('proc-q', proc);
            sdkMocks.mockSteerSession.mockResolvedValue(true);
            vi.spyOn((executor as any).executors, 'getAskUserHandles').mockReturnValue(handles(offersAskUser));
        }

        it('lists them on a steered message so the model can close one the user answered', async () => {
            setUp([posted], true);
            await executor.steerProcess!('proc-q', 'ubuntu please');
            const sent = sdkMocks.mockSteerSession.mock.calls[0][1] as string;
            expect(sent.startsWith('<coc-open-questions>')).toBe(true);
            expect(sent).toContain('- q-os: "Which OS?"');
            expect(sent.endsWith('\n\nubuntu please')).toBe(true);
        });

        it('sends the plain message when the running turn does not offer ask_user', async () => {
            setUp([posted], false);
            await executor.steerProcess!('proc-q', 'ubuntu please');
            expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-q', 'ubuntu please');
        });

        it('sends the plain message when only a waiting (not posted) question is open', async () => {
            setUp([{ ...posted, detached: false }], true);
            await executor.steerProcess!('proc-q', 'ubuntu please');
            expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('sess-q', 'ubuntu please');
        });
    });

    it('returns false when steerSession throws', async () => {
        store.processes.set('proc-3', createCompletedProcessWithSession('proc-3', 'sess-3'));
        sdkMocks.mockSteerSession.mockRejectedValue(new Error('boom'));

        const result = await executor.steerProcess!('proc-3', 'msg');

        expect(result).toBe(false);
    });

    it('does not accept correlated steering without the actual running executor', async () => {
        store.processes.set('settled', createCompletedProcessWithSession('settled', 'session'));
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        expect(await executor.steerProcess('settled', 'too late', 'steer-id')).toBe(false);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
    });
});
