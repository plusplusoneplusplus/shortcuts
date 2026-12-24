/**
 * N-API boundary tests for what follows a finished Ralph task.
 *
 * `rust/core/tests/ralph_run.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through `src/ralph-run.ts`, so the
 * crossing (step order, host answers and refusals, keys set to `undefined`,
 * session-change listeners, rethrown errors) is checked as callers see it.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    buildRalphIterationTask,
    buildRalphSubmitTask,
    planRalphSubmit,
    runRalphFinalCheck,
    runRalphIteration,
    runRalphSubmit,
    type RalphRunHost,
} from '../src/ralph-run';
import { registerRalphSessionChangeListener, unregisterRalphSessionChangeListener } from '../src/ralph-session-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden = restoreUndefined(JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'ralph_run', 'golden.json'), 'utf8'),
));
const RUNS = { iteration: runRalphIteration, finalCheck: runRalphFinalCheck, submit: runRalphSubmit } as Record<string, any>;
/** Store failures cannot be injected here; the Rust replay covers them. */
const scenarios: any[] = golden.runs.filter((run: any) => !run.fail);

function restoreUndefined(value: any): any {
    if (Array.isArray(value)) return value.map(restoreUndefined);
    if (!value || typeof value !== 'object') return value;
    if (value.$undefined === true) return undefined;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreUndefined(item)]));
}

/** The data dir as `<root>`, and paths under it as POSIX spells them. */
function scrub(value: any, root: string): any {
    if (typeof value === 'string') {
        return value.replaceAll(root, '<root>').replace(/<root>[^\s`'),]*/g, run => run.replaceAll('\\', '/'));
    }
    if (Array.isArray(value)) return value.map(item => scrub(item, root));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item, root)]));
}

let root: string;
let calls: any[];

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-run-'));
    calls = [];
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(golden.now) });
    registerRalphSessionChangeListener(root, record => {
        calls.push(['changed', record.phase, record.completion?.reason ?? null]);
    });
});

afterEach(() => {
    vi.useRealTimers();
    unregisterRalphSessionChangeListener(root);
    fs.rmSync(root, { recursive: true, force: true });
});

function refuse(message: string | undefined): void {
    if (message) throw new Error(message);
}

function hostOf(scenario: any): RalphRunHost {
    const call = (...entry: any[]) => { calls.push(scrub(entry, root)); };
    const { repair } = scenario;
    return {
        log: (level, message) => call('log', level, message),
        enqueueTask: task => { call('enqueue', task); refuse(scenario.enqueue?.error); return scenario.enqueue?.id; },
        broadcastSessionComplete: event => { call('complete', event); refuse(scenario.publishError); },
        broadcastAwaitingInput: event => { call('awaiting', event); refuse(scenario.awaitingError); },
        markAwaitingInput: async id => { call('markAwaiting', id); refuse(scenario.phaseError); },
        requestRepairTurn: repair === undefined ? undefined
            : prompt => { call('repair', prompt); refuse(repair.error); return repair; },
        headSha: async cwd => { call('headSha', cwd); return scenario.headSha; },
    };
}

describe('Ralph runs', () => {
    it.each(scenarios.map(scenario => [`${scenario.kind}: ${scenario.name}`, scenario]))('%s', async (_name, scenario) => {
        const dir = path.join(root, 'repos', 'ws-1', 'ralph-sessions', 's');
        fs.mkdirSync(dir, { recursive: true });
        if (scenario.session) fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(scenario.session, null, 2));
        if (scenario.progress !== undefined) fs.writeFileSync(path.join(dir, 'progress.md'), scenario.progress);

        const { noDataDir, ...input } = scenario.input;
        const job = { ...input, dataDir: noDataDir ? undefined : root, additionalIterations: scenario.maxRalphIterations ?? 20 };
        let error: string | undefined;
        for (let i = 0; i < (scenario.repeat ?? 1); i++) {
            await RUNS[scenario.kind](job, hostOf(scenario)).catch((err: Error) => { error = err.message; });
        }

        expect(calls).toStrictEqual(scenario.calls);
        expect(error).toBe(scenario.error);
        const files = Object.fromEntries(['progress.md', 'session.json']
            .filter(name => fs.existsSync(path.join(dir, name)))
            .map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
        expect(files).toStrictEqual(scenario.files);
    });

    it('rethrows the error object publishing threw', async () => {
        const thrown = new TypeError('no listeners');
        const run = runRalphIteration({
            responseText: 'nothing', completedTaskId: 't', processId: 'p', workspaceId: 'ws-1', sessionId: 's',
            originalGoal: 'g', currentIteration: 1, maxIterations: 2,
        }, {
            log: () => {},
            enqueueTask: () => 'unused',
            broadcastSessionComplete: () => { throw thrown; },
        });
        await expect(run).rejects.toBe(thrown);
    });
});

describe('Ralph tasks', () => {
    it('builds the iteration and submit tasks the TypeScript built', () => {
        for (const { input, task } of golden.tasks) {
            expect(scrub(buildRalphIterationTask(input), '<root>')).toStrictEqual(task);
        }
        for (const { input, task } of golden.submitTasks) expect(buildRalphSubmitTask(input)).toStrictEqual(task);
    });

    it('plans the next submit as the TypeScript did', () => {
        for (const { record, plan } of golden.submitPlans) expect(planRalphSubmit(record)).toStrictEqual(plan);
    });
});
