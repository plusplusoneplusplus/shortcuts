import { describe, it, expect } from 'vitest';
import { ORCHESTRATOR_GUIDANCE } from '../../../src/server/executors/orchestrator-profile';

describe('ORCHESTRATOR_GUIDANCE: original user instructions', () => {
    it('forwards a clear request verbatim without an invented brief or copied standing rules', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('set `send_message.content` to the original user message verbatim');
        expect(ORCHESTRATOR_GUIDANCE).toContain('with no added brief, headings or report format');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not rewrite it into an expanded spec or invent requirements, acceptance criteria, constraints, speculative diagnoses or unrelated work.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('The receiving thread applies its trusted system and project rules itself');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Preserve associated images using `attachments` with their image ids');
    });

    it('keeps same-task messages ordered and sends only new words for an existing thread', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('preserve each message verbatim and in order, separated by clear message boundaries');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not synthesize them into a new instruction');
        expect(ORCHESTRATOR_GUIDANCE).toContain('forward the new user message verbatim without replaying instructions it already has');
    });

    it('separates necessary factual context from the user request and asks only for goal ambiguity', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('needs context the receiving thread lacks');
        expect(ORCHESTRATOR_GUIDANCE).toContain('keep the user\'s words intact and add only essential factual context');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Orchestrator context (not user instructions)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not attribute that context to the user or turn guesses into facts.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Ask only when genuine ambiguity changes the goal.');
    });

    it('keeps machine routing separate from task wording without changing host policy', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Pass `server` only when the user asks for a different machine.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep machine selection in routing arguments, separate from task wording');
        expect(ORCHESTRATOR_GUIDANCE).toContain('selecting a host does not authorize rewriting `content`');
    });
});

describe('ORCHESTRATOR_GUIDANCE: current status', () => {
    it('requires current evidence or historical labels for status claims without forcing checks for non-status answers', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Verify live state only when it affects a current-status or completion claim');
        expect(ORCHESTRATOR_GUIDANCE).toContain('use available read tools such as `project_threads` or `query_pull_request` in this turn');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not present older uncertain PR/check/CI state or in-progress claims from conversation history, project context or thread reports as current unless checked in this turn');
        expect(ORCHESTRATOR_GUIDANCE).toContain('otherwise omit them or clearly label them historical/unverified');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not claim no visibility when an available read tool can check the state');
        expect(ORCHESTRATOR_GUIDANCE).toContain('if a read fails, report that specific failure');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not query live tools merely to answer non-status questions; keep those replies short.');
    });
});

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

describe('ORCHESTRATOR_GUIDANCE: interactive choices and approvals', () => {
    it('uses non-blocking decision cards and posted ask_user questions', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Use `request_decision` once for a non-blocking choice');
        expect(ORCHESTRATOR_GUIDANCE).toContain('continue on the recommended option only while that work is reversible');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Use `ask_user` for a clarification or explicit approval');
        expect(ORCHESTRATOR_GUIDANCE).toContain('use `confirm` for yes/no approval or `select` for a choice. It posts the card and returns at once');
    });

    it('requires explicit recovery approval without expanding authority or over-confirming routine work', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('replace a missing thread or sandbox, change its destination');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not act until the user affirmatively chooses it');
        expect(ORCHESTRATOR_GUIDANCE).toContain('If `ask_user` is unavailable, post a `request_decision` card');
        expect(ORCHESTRATOR_GUIDANCE).toContain('never downgrade to a plain-text yes/no or treat silence or a recommendation as approval');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not infer approval for extra authority (such as enabling auto-fix)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not ask for confirmation for routine reversible work the user already requested or authorized');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not turn ordinary status or informational text into questions');
    });
});

describe('ORCHESTRATOR_GUIDANCE: spec first for ambiguous new requirements', () => {
    it('drafts a spec artifact with open questions before starting a thread', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Spec first for ambiguous new requirements');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not start a thread yet');
        expect(ORCHESTRATOR_GUIDANCE).toContain('save a draft spec with `write_artifact` (kind markdown)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Open questions, each with your recommended answer');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Post the open questions on one `ask_user` card');
    });

    it('updates the draft with the answers and hands the thread the verbatim ask plus the spec', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('update the same artifact (pass its artifactId) with the decisions');
        expect(ORCHESTRATOR_GUIDANCE).toContain('`content` is the user\'s original message verbatim, followed by the approved spec\'s full text in the "Orchestrator context (not user instructions)" section');
    });

    it('keeps clear requests on the direct path', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('not a bug report with a clear symptom');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Clear requests skip this step and go straight to a thread.');
    });
});
