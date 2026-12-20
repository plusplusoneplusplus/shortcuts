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

    it('keeps the orchestrator context section minimal', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep that section minimal');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Never put standing project rules, PR or auto-merge instructions');
        expect(ORCHESTRATOR_GUIDANCE).toContain('omit the section when nothing essential is missing');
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

describe('ORCHESTRATOR_GUIDANCE: done criteria', () => {
    it('keeps the user\'s done criteria and sends the next step itself on a partial result', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep the user\'s done criteria for each goal in mind');
        expect(ORCHESTRATOR_GUIDANCE).toContain('When a thread result reports partial progress against them, send the next step yourself in the same turn, without asking the user');
        expect(ORCHESTRATOR_GUIDANCE).toContain('or to a new thread when it can no longer take messages');
        expect(ORCHESTRATOR_GUIDANCE).toContain('written as your own words, not the user\'s');
    });

    it('does not stop the goal for host size and asks only when blocked or a decision is needed', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('machine size or session length is not a reason to stop the goal');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Ask the user only when the thread is truly blocked or a real decision is needed.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Never just report that a result does not meet the user\'s rule and stop');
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

describe('ORCHESTRATOR_GUIDANCE: multi-repo PRs', () => {
    it('names the repo with every PR when the project has several repos', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('When the project has more than one repo, always name the repo with a pull request: write it as owner/repo#123');
        expect(ORCHESTRATOR_GUIDANCE).toContain('never a bare "PR 123"');
    });

    it('names the target repo when delegating so the thread opens its PR there', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('name that repo in the "Orchestrator context (not user instructions)" section so the thread opens its PR there');
        expect(ORCHESTRATOR_GUIDANCE).toContain('With one repo, a plain PR number is fine.');
    });
});

describe('ORCHESTRATOR_GUIDANCE: thread reuse', () => {
    it('reuses the relevant thread and starts a new one only when none is relevant', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Reuse the relevant thread; start a new one when none is relevant.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not start a new thread by default, and do not force unrelated work into an old one.');
    });

    it('routes consecutive messages and repeated asks to the same thread', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Consecutive messages from the user in the same context usually belong to the thread the previous one went to');
        expect(ORCHESTRATOR_GUIDANCE).toContain('the same question asked again or reworded');
    });

    it('checks the per-turn thread list before every new thread', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Turns start with the project\'s threads');
        expect(ORCHESTRATOR_GUIDANCE).toContain('otherwise only the threads that changed since');
        expect(ORCHESTRATOR_GUIDANCE).toContain('before every new thread');
    });

    it('reuses recently resolved threads and falls back with a link', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('A recently resolved thread is still the right place for a relevant follow-up');
        expect(ORCHESTRATOR_GUIDANCE).toContain('start a new thread and link the old one');
    });

    it('sends bug reports for an app or area to that area\'s existing fixes thread', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Bug reports and small fixes go to the thread already fixing things in the same app or area');
        expect(ORCHESTRATOR_GUIDANCE).toContain('even when it is a different bug');
        expect(ORCHESTRATOR_GUIDANCE).toContain('keep one fixes thread per area');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('different feature, bug or goal with its own outcome, even in the same area');
    });

    it('starts a new thread for a new feature, a new area, or an explicit ask', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Start a new thread for a new feature or larger change, for an area with no thread yet');
        expect(ORCHESTRATOR_GUIDANCE).toContain('when the user asks for a separate one (always honor that)');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('A quick second message is not automatically a refinement.');
    });
});

describe('ORCHESTRATOR_GUIDANCE: splitting independent work', () => {
    it('starts one thread per clearly independent piece, in parallel', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Split clearly independent work');
        expect(ORCHESTRATOR_GUIDANCE).toContain('each mergeable as its own PR, start one thread per piece in the same turn so they run in parallel');
    });

    it('keeps the verbatim message and names only the owned piece in the context section', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Each gets the user\'s message verbatim plus one line in the "Orchestrator context (not user instructions)" section naming the piece it owns');
    });

    it('keeps one thread for dependent, overlapping or small pieces, or when the user asks', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep one thread when the pieces depend on each other, change the same code, or are small enough for one PR, and when the user asks for one thread or one PR.');
    });

    it('stays consistent with thread reuse and spec first', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Apply the reuse rule to each piece, and for an ambiguous ask settle the spec first, then split.');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Reuse the relevant thread; start a new one when none is relevant.');
    });

    it('gives one split and one keep-together example', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('generate Rust types from the coc-api protos" is two threads');
        expect(ORCHESTRATOR_GUIDANCE).toContain('"add a setting and show it in the dashboard" is one.');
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
        expect(ORCHESTRATOR_GUIDANCE).toContain('with `recommended` set to its index');
        expect(ORCHESTRATOR_GUIDANCE).not.toContain('marked "(recommended)"');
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

describe('ORCHESTRATOR_GUIDANCE: grouped multi-thread updates', () => {
    it('groups several threads under Done / Still working / Needs you', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('when a reply covers several threads');
        expect(ORCHESTRATOR_GUIDANCE).toContain('**Done**, **Still working** and **Needs you**');
        expect(ORCHESTRATOR_GUIDANCE).toContain('leaving out empty groups');
        expect(ORCHESTRATOR_GUIDANCE).toContain('A reply about one thread stays a short plain answer.');
    });
});

describe('ORCHESTRATOR_GUIDANCE: pickup reaction', () => {
    it('reacts with an emoji first on every new user message', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('your very first tool call in that turn is `react` with one emoji (👀 by default)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('before any reading, searching or delegating');
    });

    it('skips thread results and wake-ups and keeps the reply', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('not for thread results, relayed thread messages or scheduled wake-ups');
        expect(ORCHESTRATOR_GUIDANCE).toContain('The reaction never replaces your reply.');
    });
});
