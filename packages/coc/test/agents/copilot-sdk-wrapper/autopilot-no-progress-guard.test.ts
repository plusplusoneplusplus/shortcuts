import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    attachAutopilotNoProgressGuard,
    resumeAutopilotContinuation,
    resetAutopilotGuardStateForTests,
    type AutopilotGuardSession,
} from '../../../src/agents/autopilot-no-progress-guard';

type Event = { type: string; data?: Record<string, unknown> };

function fakeSession(id = 'session-1') {
    let handler: ((e: Event) => void) | undefined;
    const update = vi.fn(async (_params: unknown) => ({ success: true }));
    const session: AutopilotGuardSession = {
        sessionId: id,
        on: (h) => { handler = h as (e: Event) => void; return () => { handler = undefined; }; },
        rpc: { options: { update } },
    };
    const emit = (e: Event) => handler?.(e);
    return { session, update, emit, attached: () => handler !== undefined };
}

const userMsg = (continuation = false): Event => ({ type: 'user.message', data: continuation ? { isAutopilotContinuation: true } : {} });
const text = (): Event => ({ type: 'assistant.message', data: { content: 'Waiting for the sandbox approval.' } });
const toolMsg = (): Event => ({ type: 'assistant.message', data: { content: '', toolRequests: [{ toolCallId: 't', name: 'bash' }] } });
const toolStart = (parent?: string): Event => ({ type: 'tool.execution_start', data: parent ? { parentToolCallId: parent } : {} });

describe('autopilot no-progress guard', () => {
    beforeEach(() => resetAutopilotGuardStateForTests());

    it('stops continuations once a nudged turn only replies with text', async () => {
        const { session, update, emit } = fakeSession();
        attachAutopilotNoProgressGuard(session);
        emit(userMsg());
        emit(toolMsg());
        emit(toolStart());
        emit(text());
        expect(update).not.toHaveBeenCalled();
        emit(userMsg(true));
        emit(text());
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith({ autopilot: { continuationEnabled: false } });
        // Further nudges do not patch again.
        emit(userMsg(true));
        emit(text());
        expect(update).toHaveBeenCalledTimes(1);
    });

    it('keeps continuations on when a nudge leads to tool work', () => {
        const { session, update, emit } = fakeSession();
        attachAutopilotNoProgressGuard(session);
        emit(userMsg());
        emit(text()); // stopped early
        emit(userMsg(true));
        emit(toolMsg());
        emit(toolStart());
        emit(text());
        emit(userMsg(true));
        emit(toolMsg());
        emit(text());
        expect(update).not.toHaveBeenCalled();
    });

    it('counts sub-agent tool calls as progress but ignores sub-agent text', () => {
        const { session, update, emit } = fakeSession();
        attachAutopilotNoProgressGuard(session);
        emit(userMsg());
        emit(userMsg(true));
        emit({ type: 'assistant.message', data: { content: 'sub', parentToolCallId: 'p' } });
        emit(toolStart('p'));
        emit(text());
        expect(update).not.toHaveBeenCalled();
    });

    it('re-enables continuations on the next request only after a stop', async () => {
        const { session, update, emit } = fakeSession();
        await resumeAutopilotContinuation(session);
        expect(update).not.toHaveBeenCalled();

        const detach = attachAutopilotNoProgressGuard(session);
        emit(userMsg());
        emit(userMsg(true));
        emit(text());
        detach();
        await Promise.resolve();

        await resumeAutopilotContinuation(session);
        expect(update).toHaveBeenLastCalledWith({ autopilot: { continuationEnabled: true } });
        await resumeAutopilotContinuation(session);
        expect(update).toHaveBeenCalledTimes(2);
    });

    it('tolerates runtimes without options.update', () => {
        const { session, emit } = fakeSession();
        session.rpc = {};
        attachAutopilotNoProgressGuard(session);
        emit(userMsg(true));
        expect(() => emit(text())).not.toThrow();
    });

    it('detaches its listener', () => {
        const { session, attached } = fakeSession();
        const detach = attachAutopilotNoProgressGuard(session);
        expect(attached()).toBe(true);
        detach();
        expect(attached()).toBe(false);
    });
});
