import { describe, it, expect } from 'vitest';
import { ORCHESTRATOR_GUIDANCE } from '../../../src/server/executors/orchestrator-profile';

describe('ORCHESTRATOR_GUIDANCE: project instructions vs task queues', () => {
    it('keeps project instructions for lasting rules every thread needs', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Project instructions are only for lasting rules every thread needs');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not put task queues, item specs or progress there.');
    });

    it('puts queues in a project file the orchestrator keeps current and trims', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep those in a project file');
        expect(ORCHESTRATOR_GUIDANCE).toContain('keep it up to date and trim items as they finish');
    });

    it('gives each thread only its own item', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Give each thread only its own item in its brief');
    });
});

describe('ORCHESTRATOR_GUIDANCE: thread mode', () => {
    it('starts threads in autopilot and keeps ask for explicit read-only requests', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Threads start in autopilot');
        expect(ORCHESTRATOR_GUIDANCE).toContain('pass `mode: "ask"` only when the user asks for a read-only thread');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('ask for analysis');
    });
});

describe('ORCHESTRATOR_GUIDANCE: thread scope', () => {
    it('reuses same-task clarifications and corrections, not broad topics', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Reuse a thread only for the same bug or task, or a direct clarification, correction or follow-up to that task.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Send a same-task refinement to its open thread (`send_message` with its `thread`)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('an extra screenshot or corrected reproduction step for the same new-thread link bug belongs in its existing thread');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('owns the topic');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('Start a new thread only for unrelated work');
    });

    it('distinguishes an independent request from a refinement by scope', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Compare the requested outcome, reproduction and acceptance criteria');
        expect(ORCHESTRATOR_GUIDANCE).toContain('a refinement adds evidence to, narrows or corrects the existing task');
        expect(ORCHESTRATOR_GUIDANCE).toContain('an independent request has its own outcome to deliver or symptom to reproduce and verify');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Decide from that scope, not matching keywords.');
    });

    it('separates distinct symptoms despite suspected shared causes or nearby messages', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Start a separate thread for a distinct symptom with its own reproduction and acceptance criteria, even if it might share a root cause or touch the same subsystem.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Conversation adjacency, the same repo or machine, and speculative shared ownership or routing are not sufficient reasons to reuse a thread.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('A quick second message is not automatically a refinement.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Tailscale-only inability to see Ubuntu threads is a separate investigation from a local Mac new-thread link/follow-up bug.');
    });

    it('coordinates related investigations without combining their scopes', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Coordinate related threads by sharing links and relevant findings without merging their separate scopes.');
    });

    it('honors explicit separate-thread requests even for the same task', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Always honor an explicit user request for a separate thread, even for the same task.');
    });
});
