/**
 * N-API boundary tests for the process recovery and cleanup decisions.
 *
 * `rust/core/tests/processes.rs` pins the Rust core against the TypeScript
 * it replaced (coc's `server/processes/restart-intent`, `auto-compact`,
 * `stale-task-detector` and `output-pruner`). This replays the same golden
 * through the wrapper, so the crossing (JSON key order, `undefined` vs
 * absent, dates, the store loop around classification) is checked as
 * callers see it. The clock is frozen at the golden's `now`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    autoCompactCancelledMetadata,
    classifyRestartIntent,
    cleanupOrphanOutputs,
    cleanupStaleQueueEntries,
    clearRestartIntent,
    clearStaleRestartError,
    collectRestartIntentRuns,
    compactsNatively,
    contextUsageTokens,
    failedByShutdown,
    loadNativeProcesses,
    nativeCompactionOptions,
    parseAutoCompactSettings,
    planAutoCompactCheck,
    planAutoCompactResume,
    planAutoCompactSave,
    planAutoCompactSettle,
    planOrchestratorAutoCompact,
    readAutoCompactState,
    readRestartIntent,
    recordRestartIntent,
    recordStartupRecovery,
    settleAutoCompactState,
    staleTaskVerdicts,
    writeRestartIntent,
} from '../src/processes';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'processes', 'golden.json'), 'utf8'),
);
const NOW = Date.parse(golden.now);
const json = (value: unknown): string => JSON.stringify(value ?? null);
const undef = (value: unknown) => (value === '<undefined>' ? undefined : value);

function normalize(text: string): string {
    return text
        .replace(new RegExp(`"pid":${process.pid}(?=[,}])`, 'g'), '"pid":"<pid>"')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
}

function readTree(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string, rel: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path.join(d, e.name), r);
            else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8');
        }
    };
    walk(dir, '');
    return out;
}

function tempRoot(): string {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'processes-boundary-')));
}

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe('process recovery capability', () => {
    it('loads', () => {
        expect(typeof loadNativeProcesses().restartIntentRead).toBe('function');
    });
});

describe('restart intent', () => {
    it('clears only a restart error', () => {
        for (const row of golden.restart.clearStale) {
            expect(json(clearStaleRestartError(undef(row.error) as any))).toBe(json(row.result));
        }
    });

    it('collects runs', () => {
        for (const c of golden.restart.collect) {
            expect(json(collectRestartIntentRuns(c.running, c.history, c.now, c.live))).toBe(json(c.result));
        }
    });

    it('judges shutdown failures', () => {
        for (const c of golden.restart.failedByShutdown) {
            const end = undef(c.endTime);
            const endTime = end && typeof end === 'object' ? new Date((end as any).date ?? NaN) : end as string | undefined;
            expect(failedByShutdown({ endTime, error: undef(c.error) as any }, { interruptedAt: c.interruptedAt }, c.requestedAt), json(c)).toBe(c.result);
        }
    });

    it('classifies runs with the same store calls', async () => {
        for (const s of golden.restart.classify) {
            const calls: unknown[] = [];
            const procs: Record<string, any> = {};
            for (const [k, v] of Object.entries<any>(s.procs)) {
                procs[k] = { ...v };
                for (const key of ['startTime', 'endTime']) {
                    if (v[key] && typeof v[key] === 'object') procs[k][key] = new Date(v[key].date);
                }
            }
            const result = await classifyRestartIntent(s.intent, {
                store: {
                    async getProcess(id) { calls.push(['get', id]); if (s.throwing.includes(id)) throw new Error('boom'); return procs[id]; },
                    async updateProcess(id, updates) { calls.push(['update', id, updates]); if (s.failingUpdates.includes(id)) throw new Error('nope'); },
                },
                workspaceExists: (id) => { calls.push(['exists', id]); return !id.startsWith('sandbox-') || s.workspaces.includes(id); },
            });
            expect(json(calls)).toBe(json(s.calls));
            expect(json(result)).toBe(json(s.result));
        }
    });

    it('replays intent file scenarios', () => {
        for (const s of golden.restart.files) {
            const root = tempRoot();
            try {
                if (s.pre === 'file') fs.writeFileSync(path.join(root, 'file'), 'x');
                const dir = s.sub ? path.join(root, ...s.sub.split('/')) : root;
                for (const step of s.steps) {
                    const a = step.args;
                    let result: unknown;
                    switch (step.op) {
                        case 'read': result = readRestartIntent(dir); break;
                        case 'write': result = writeRestartIntent(dir, a.reason, a.runs, a.now); break;
                        case 'record': result = recordRestartIntent(dir, a.queue === null ? undefined : {
                            getRunning: () => { if (a.queue.runningThrows) throw new Error('x'); return a.queue.running; },
                            getHistory: () => { if (a.queue.historyThrows) throw new Error('x'); return a.queue.history; },
                        }, a.reason, a.now, a.live === undefined ? undefined : () => { if (a.live === 'throw') throw new Error('x'); return a.live; }); break;
                        case 'startup': result = recordStartupRecovery(dir, a.swept, a.now); break;
                        case 'clear': clearRestartIntent(dir, a.id); break;
                        case 'clearRead': { const i = readRestartIntent(dir); if (i) clearRestartIntent(dir, i.id); result = i; break; }
                        case 'put':
                            fs.mkdirSync(dir, { recursive: true });
                            fs.writeFileSync(path.join(dir, 'restart-intent.json'), a.text.split('<pid>').join(String(process.pid)));
                            break;
                    }
                    if (step.op !== 'put') expect(normalize(json(result)), `${s.name} ${step.op}`).toBe(json(step.result));
                    const tree = Object.fromEntries(Object.entries(readTree(root)).map(([k, v]) => [k, normalize(v)]));
                    expect(json(tree), `${s.name} ${step.op} tree`).toBe(json(step.tree));
                }
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });
});

describe('auto-compact', () => {
    it('validates and reads settings', () => {
        for (const row of golden.autoCompact.parse) {
            expect(json(parseAutoCompactSettings(undef(row.body)))).toBe(json(row.result));
        }
        for (const row of golden.autoCompact.read) {
            expect(json(readAutoCompactState(undef(row.metadata) as any))).toBe(json(row.result));
        }
    });

    it('maps thresholds to native options', () => {
        for (const row of golden.autoCompact.natively) {
            expect(compactsNatively(row.provider, row.codex === null ? {} : { codexBackgroundCompaction: row.codex })).toBe(row.result);
        }
        for (const row of golden.autoCompact.nativeOptions) {
            const settings = row.codex === null ? {} : { codexBackgroundCompaction: row.codex };
            expect(json(nativeCompactionOptions(row.provider, undef(row.proc) as any, settings)), json(row)).toBe(json(row.result));
        }
        for (const row of golden.autoCompact.usage) {
            const value = row.value === 'NaN' ? NaN : row.value === 'Infinity' ? Infinity : undef(row.value);
            expect(contextUsageTokens({ currentTokens: value }) ?? null).toBe(row.result);
        }
    });

    it('settles states and cancellations', () => {
        for (const row of golden.autoCompact.settle) {
            expect(json(settleAutoCompactState(row.state, row.outcome, undef(row.details) as any))).toBe(json(row.result));
        }
        for (const row of golden.autoCompact.cancelled) {
            const result = autoCompactCancelledMetadata(row.metadata, row.taskId);
            expect(result === row.metadata).toBe(row.same);
            expect(json(result)).toBe(json(row.result));
        }
    });

    it('plans the post-response check', () => {
        for (const row of golden.autoCompact.check) {
            if (!row.proc || row.bridge === null) continue;
            const proc = row.proc;
            const provider = proc.activeProviderSession?.provider ?? proc.metadata?.provider ?? 'copilot';
            const plan = planAutoCompactCheck({
                metadata: proc.metadata,
                provider,
                settings: row.settings,
                currentTokens: proc.currentTokens,
                turns: proc.conversationTurns,
                getTask: row.getTask ? (id) => (row.getTask[id] ? { status: row.getTask[id] } : undefined) : undefined,
                hasCompactionTask: () => !!row.find,
            });
            const writes = [plan.reconciled, 'write' in plan.outcome ? plan.outcome.write : undefined].filter(Boolean).map(metadata => ({ metadata }));
            expect(json(writes), row.name).toBe(json(row.writes));
            const ok = row.result.ok;
            if (plan.outcome.action === 'skip') expect(plan.outcome.reason, row.name).toBe(ok.reason);
            if (plan.outcome.action === 'failed') expect(plan.outcome.error, row.name).toBe(ok.error);
        }
    });

    it('plans settings writes', () => {
        for (const row of golden.autoCompact.settleCompaction) {
            const plan = row.proc && planAutoCompactSettle({
                metadata: row.proc.metadata, taskId: row.taskId ?? undefined, result: row.input,
                currentTokens: row.proc.currentTokens, tokenLimit: row.proc.tokenLimit,
            });
            expect(json(plan?.state), row.name).toBe(json(row.result.ok));
            expect(json(plan ? [{ metadata: plan.metadata }] : []), row.name).toBe(json(row.writes));
        }
        for (const row of golden.autoCompact.save) {
            const parsed = parseAutoCompactSettings(row.settings);
            if (typeof parsed === 'string') {
                expect(parsed).toBe(row.result.error.message);
                continue;
            }
            const plan = row.proc && planAutoCompactSave(row.proc.metadata, parsed);
            expect(json(plan?.state), row.name).toBe(json(row.result.ok));
            expect(json(plan ? [{ metadata: plan.metadata }] : []), row.name).toBe(json(row.writes));
        }
        for (const row of golden.autoCompact.resume) {
            const plan = planAutoCompactResume(row.proc?.metadata);
            if (plan && 'error' in plan) {
                expect(plan.error).toBe(row.result.error.message);
                continue;
            }
            const write = row.proc ? plan : undefined;
            expect(json(write?.state), row.name).toBe(json(row.result.ok));
            expect(json(write ? [{ metadata: write.metadata }] : []), row.name).toBe(json(row.writes));
        }
        for (const row of golden.autoCompact.orchestrator) {
            const metadata = row.proc && planOrchestratorAutoCompact(row.proc.metadata, row.threshold);
            expect(json(metadata ? [{ metadata }] : []), row.name).toBe(json(row.writes));
        }
    });
});

describe('stale tasks', () => {
    it('reproduces the detector passes', () => {
        const tasks = [
            { id: 'a' }, { id: 'b', startedAt: 0, processId: 'pb' },
            { id: 'c', startedAt: NOW - 1000, config: { timeoutMs: 0 }, processId: 'pc' },
            { id: 'd', startedAt: NOW - 1000, config: { timeoutMs: 1000 }, processId: 'pd' },
            { id: 'e', startedAt: NOW - 1001, config: { timeoutMs: 1000 }, processId: 'pe' },
            { id: 'f', startedAt: NOW - 301_000, config: { timeoutMs: 1000 }, processId: 'pf' },
            { id: 'g', startedAt: NOW - 301_001, config: { timeoutMs: 1000 }, processId: 'pg' },
            { id: 'h', startedAt: NOW - 10 * 3_600_000 - 61_000, processId: 'ph' },
            { id: 'i', startedAt: NOW - 3_600_000, config: {} },
            { id: 'j', startedAt: NOW - 3_700_000, config: { timeoutMs: null } },
            { id: 'k', startedAt: NOW - 59_999, config: { timeoutMs: 1 } },
            { id: 'l', startedAt: NOW + 5_000, config: { timeoutMs: 1 } },
            { id: 'm', startedAt: NOW - 400_000, config: { timeoutMs: 1 }, processId: '' },
            { id: 'n', startedAt: NOW - 3_599_999, config: { timeoutMs: 1 }, processId: 'pn' },
            { id: 'o', startedAt: NOW - 86_400_000 * 3, config: { timeoutMs: 1 }, processId: 'po' },
            { id: 'p', startedAt: NOW - 200, config: { timeoutMs: 100 }, processId: 'pp' },
        ];
        for (const run of golden.stale) {
            const verdicts = staleTaskVerdicts(tasks, {
                now: NOW,
                defaultTimeoutMs: run.options.defaultTimeoutMs ?? 8 * 3_600_000,
                gracePeriodMs: run.options.gracePeriodMs ?? 300_000,
            });
            expect(verdicts.filter(v => v.kind === 'past-timeout').length).toBe(run.marked);
            const failed = tasks.flatMap((t, i) => {
                const v = verdicts[i];
                return v.kind === 'stale' ? [{ id: t.id, error: v.error }] : [];
            });
            expect(failed).toEqual(run.failed);
        }
    });
});

describe('output pruner', () => {
    it('prunes outputs and queue entries', async () => {
        vi.useRealTimers();
        for (const s of golden.pruner) {
            const root = tempRoot();
            try {
                for (const [rel, content] of Object.entries<string>(s.files)) {
                    const full = path.join(root, ...rel.split('/').filter(Boolean));
                    if (rel.endsWith('/')) { fs.mkdirSync(full, { recursive: true }); continue; }
                    fs.mkdirSync(path.dirname(full), { recursive: true });
                    fs.writeFileSync(full, content);
                }
                expect({ ok: await cleanupOrphanOutputs(root, s.ids) }, s.name).toEqual(s.orphans);
                expect(readTree(root), s.name).toEqual(s.afterOrphans);
                const queue = await cleanupStaleQueueEntries(root, s.ids).then(
                    ok => ({ ok }), (error: Error) => ({ error: { message: error.message } }));
                expect(queue, s.name).toEqual(s.queue);
                expect(readTree(root), s.name).toEqual(s.afterQueue);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });
});
