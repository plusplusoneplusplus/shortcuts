import { describe, expect, it } from 'vitest';
import { createAutopilotProgress, createTurnTimers, isAgentConnectionDisposed, isAgentStreamDestroyed } from '../src';

describe('agent turn capability', () => {
    it('drives the turn timers with caller time', () => {
        const timers = createTurnTimers(1000, 100, 50);
        expect(timers.idleMs).toBe(100);
        timers.start(0);
        timers.turnEnd(10);
        expect(timers.graceArmed).toBe(true);
        expect(timers.nextDeadline()).toBe(60);
        expect(timers.takeDue(100)).toEqual(['grace', 'idle']);
        expect(timers.idleFired(100, true)).toBe(false);
        expect(timers.nextDeadline()).toBe(200);
        expect(timers.takeDue(1000)).toEqual(['idle', 'timeout']);
        expect(timers.idleFired(1000, false)).toBe(true);
        timers.dispose();
        timers.start(2000);
        expect(timers.nextDeadline()).toBeNull();
    });

    it('turns off timers with zero, negative or non-finite lengths', () => {
        const timers = createTurnTimers(Number.NaN, -1, Number.POSITIVE_INFINITY);
        timers.start(0);
        timers.turnEnd(0);
        expect(timers.idleMs).toBeNull();
        expect(timers.nextDeadline()).toBeNull();
    });

    it('decides when a nudged Autopilot turn made no progress', () => {
        const progress = createAutopilotProgress();
        expect(progress.observe('user.message', false, true, false)).toBeNull();
        expect(progress.observe('assistant.message', true, false, false)).toBeNull();
        expect(progress.observe('assistant.message', false, false, false)).toBe('text-only-continuation');
        expect(progress.observe('user.message', false, true, false)).toBeNull();
        expect(progress.continuations).toBe(2);
    });

    it('classifies broken agent stdio errors', () => {
        expect(isAgentStreamDestroyed('write EPIPE')).toBe(true);
        expect(isAgentStreamDestroyed('write eof')).toBe(true);
        expect(isAgentStreamDestroyed('request timed out')).toBe(false);
        expect(isAgentConnectionDisposed('Connection is disposed.')).toBe(true);
        expect(isAgentConnectionDisposed('Connection Closed')).toBe(false);
    });
});
