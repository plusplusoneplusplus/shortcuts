/**
 * N-API boundary tests for the Ralph session store.
 *
 * `rust/core/tests/ralph_session_store.rs` pins the Rust core against the
 * TypeScript store it replaced. This replays the same golden through the
 * `RalphSessionStore` wrapper, so the crossing (keys set to `undefined`,
 * error classes with `statusCode` / `code`, the session-change listener,
 * the default clock, the JavaScript `updateSessionRecord` mutator) is
 * checked as callers see it, files on disk included.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    RalphSessionStore,
    registerRalphSessionChangeListener,
    unregisterRalphSessionChangeListener,
} from '../src/ralph-session-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Scenario {
    name: string;
    files: any[];
    ops: string[];
    results: Array<{ result?: string | null; error?: any; notified: string[]; files: Record<string, unknown>; removed: string[] }>;
}
const golden: { fixedNow: string; heads: Record<string, string>; scenarios: Scenario[]; concurrent: any } = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'ralph_session_store', 'golden.json'), 'utf8'),
);

const WS = 'ws-7f3a';
const SID = 'ralph-1700000000000-abc';
const UNDEF = { $undefined: true };
const render = (value: unknown) => JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));

function restoreUndefined(value: any): any {
    if (Array.isArray(value)) return value.map(restoreUndefined);
    if (value && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 1 && value.$undefined === true) return undefined;
        const out: any = {};
        for (const key of keys) out[key] = restoreUndefined(value[key]);
        return out;
    }
    return value;
}

function seed(dataDir: string, files: any[]): void {
    for (const file of files) {
        const p = path.join(dataDir, ...file.path);
        if (file.dir) {
            fs.mkdirSync(p, { recursive: true });
            continue;
        }
        fs.mkdirSync(path.dirname(p), { recursive: true });
        if (file.text !== undefined) fs.writeFileSync(p, file.text, 'utf-8');
        else if (file.bytesHex !== undefined) fs.writeFileSync(p, Buffer.from(file.bytesHex, 'hex'));
        else if (file.generate) {
            const unit = Buffer.from(file.generate.line, 'utf-8');
            const count = Math.ceil(file.generate.minBytes / unit.length);
            fs.writeFileSync(p, Buffer.concat(Array.from({ length: count }, () => unit)));
        }
    }
}

const BIG = 64 * 1024;
function snapshot(dataDir: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const walk = (dir: string, rel: string[]) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const segs = [...rel, entry.name];
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                out[segs.join('/') + '/'] = null;
                walk(p, segs);
            } else if (entry.name !== 'ralph-sessions.lock') { // Newer than the recording.
                const bytes = fs.readFileSync(p);
                const text = bytes.toString('utf-8');
                out[segs.join('/')] = bytes.length > BIG
                    ? { bytes: bytes.length, head: bytes.subarray(0, 400).toString('hex'), tail: bytes.subarray(bytes.length - 400).toString('hex') }
                    : Buffer.from(text, 'utf-8').equals(bytes) ? text : { hex: bytes.toString('hex') };
            }
        }
    };
    walk(dataDir, []);
    return out;
}

function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
    const files: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(after)) {
        if (!(key in before) || JSON.stringify(before[key]) !== JSON.stringify(value)) files[key] = value;
    }
    return { files, removed: Object.keys(before).filter(key => !(key in after)) };
}

const relSegments = (dataDir: string, p: string) => path.relative(dataDir, p).split(path.sep);

/** What `recordRalphIteration` (coc) does around `recordIterationOutcome`. */
async function recordIteration(store: RalphSessionStore, ws: string, sid: string, input: any) {
    if (!ws || !sid) return { skipped: true };
    const now = input.nowIso ?? new Date().toISOString();
    let aiWroteSection = false;
    if (typeof input.iterationStartMs === 'number') {
        aiWroteSection = await store.progressMtimeAfter(ws, sid, input.iterationStartMs);
    }
    if (!aiWroteSection) {
        await store.appendProgressSection(ws, sid, {
            iteration: input.iteration, signal: input.signal, timestamp: now,
            body: input.progressBody || '(no RALPH_PROGRESS body provided)',
        });
    }
    let cwd: string | undefined;
    try {
        cwd = (await store.readSessionRecord(ws, sid))?.worktree?.path;
    } catch {
        cwd = undefined;
    }
    const headSha = cwd ? golden.heads[cwd] : undefined;
    const record = await store.recordIterationOutcome(ws, sid, {
        iteration: input.iteration, maxIterations: input.maxIterations, signal: input.signal,
        taskId: input.taskId, processId: input.processId, shouldContinue: input.shouldContinue,
        terminalReason: input.terminalReason, originalGoal: input.originalGoal, nowIso: now,
        ...(headSha ? { headSha } : {}),
    });
    return { skipped: false, aiWroteSection, record };
}

async function runOp(store: RalphSessionStore, dataDir: string, op: any): Promise<unknown> {
    const ws = op.ws ?? WS;
    const sid = op.sid ?? SID;
    switch (op.op) {
        case 'paths':
            return {
                sessionDir: relSegments(dataDir, store.getSessionDir(ws, sid)),
                progressPath: relSegments(dataDir, store.getProgressPath(ws, sid)),
                contextPath: relSegments(dataDir, store.getContextPath(ws, sid)),
                recordPath: relSegments(dataDir, store.getSessionRecordPath(ws, sid)),
            };
        case 'initSession': return store.initSession(ws, sid, op.init);
        case 'appendProgressSection': return store.appendProgressSection(ws, sid, op.section);
        case 'readProgress': return store.readProgress(ws, sid);
        case 'readContext': return store.readContext(ws, sid);
        case 'readSessionFiles': return store.readSessionFiles(ws, sid);
        case 'listSessionIds': return store.listSessionIds(ws);
        case 'readSessionRecord': return store.readSessionRecord(ws, sid);
        case 'updateSessionRecord':
            return store.updateSessionRecord(ws, sid, (rec) => {
                if (op.mutator === 'replace') return op.value;
                return { ...(rec ?? {}), ...op.patch };
            });
        case 'recordCompletion': return store.recordCompletion(ws, sid, op.completion);
        case 'progressMtimeAfter': return store.progressMtimeAfter(ws, sid, op.thresholdMs);
        case 'setPendingInput': return store.setPendingInput(ws, sid, op.pending);
        case 'resolvePendingInput': return store.resolvePendingInput(ws, sid, op.input);
        case 'stopAwaitingSession': return store.stopAwaitingSession(ws, sid, op.nowIso);
        case 'appendHumanInputSection': return store.appendHumanInputSection(ws, sid, op.input, op.request);
        case 'setMaxIterations': return store.setMaxIterations(ws, sid, op.value, op.nowIso);
        case 'appendMaxIterationsMarker': return store.appendMaxIterationsMarker(ws, sid, op.previousMax, op.newMax, op.nowIso);
        case 'extendSession': return store.extendSession(ws, sid, op.addBy, op.nowIso);
        case 'startNewLoop': return store.startNewLoop(ws, sid, op.goal, op.additionalIterations, op.nowIso);
        case 'appendContinuationMarker': return store.appendContinuationMarker(ws, sid, op.newMax, op.nowIso);
        case 'appendResumeMarker': return store.appendResumeMarker(ws, sid, op.lastIteration, op.nowIso);
        case 'appendFinalCheckSection': return store.appendFinalCheckSection(ws, sid, op.content);
        case 'upsertFinalCheckRecord': return store.upsertFinalCheckRecord(ws, sid, op.checkIndex, op.partial);
        case 'upsertSubmitRecord': return store.upsertSubmitRecord(ws, sid, op.submitIndex, op.partial);
        case 'recordIteration': return recordIteration(store, ws, sid, op.input);
        default: throw new Error(`unknown op ${op.op}`);
    }
}

let root: string;

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-store-boundary-')));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(golden.fixedNow) });
});

afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('Ralph session store capability', () => {
    it('replays the pre-port store through the wrapper, files on disk included', async () => {
        let checked = 0;
        for (const [index, scenario] of golden.scenarios.entries()) {
            const dataDir = path.join(root, `s${index}`);
            fs.mkdirSync(dataDir);
            seed(dataDir, scenario.files);
            const notified: string[] = [];
            registerRalphSessionChangeListener(dataDir, rec => notified.push(render(rec)));
            const store = new RalphSessionStore({ dataDir });
            let previous = snapshot(dataDir);
            try {
                for (const [i, opText] of scenario.ops.entries()) {
                    const op = restoreUndefined(JSON.parse(opText));
                    const expected = scenario.results[i];
                    const label = `${scenario.name} / ${opText.slice(0, 200)}`;
                    notified.length = 0;
                    try {
                        const value = await runOp(store, dataDir, op);
                        expect(expected.error, label).toBeUndefined();
                        expect(value === undefined ? null : render(value), label).toEqual(expected.result);
                    } catch (err: any) {
                        expect(expected.error, `${label}: ${err?.stack}`).toBeDefined();
                        expect(err.name, label).toBe(expected.error.name);
                        expect(err.statusCode, label).toBe(expected.error.statusCode);
                        expect(err.code, label).toBe(expected.error.code);
                        if (!expected.error.code) {
                            expect(String(err.message).split(dataDir).join('<DATA>').split(path.sep).join('/'), label)
                                .toBe(expected.error.message);
                        }
                    }
                    expect(notified, label).toEqual(expected.notified);
                    const current = snapshot(dataDir);
                    expect(diff(previous, current), `${label}: files`).toEqual({ files: expected.files, removed: expected.removed });
                    previous = current;
                    checked++;
                }
            } finally {
                unregisterRalphSessionChangeListener(dataDir);
            }
        }
        expect(checked).toBeGreaterThan(150);
    }, 60_000);

    it('serialises concurrent updates: no change is lost and no temp file is left', async () => {
        const store = new RalphSessionStore({ dataDir: root });
        await store.initSession(WS, SID, { originalGoal: 'g', maxIterations: 3, startedAt: 's' });
        const count = golden.concurrent.count as number;
        await Promise.all(Array.from({ length: count }, (_, i) => Promise.all([
            store.upsertSubmitRecord(WS, SID, i + 1, { status: 'queued' }),
            store.appendProgressSection(WS, SID, { iteration: i + 1, signal: 'RALPH_NEXT', timestamp: 't', body: `body ${i + 1}` }),
        ])));
        const dir = store.getSessionDir(WS, SID);
        expect(fs.readdirSync(dir).sort()).toEqual(golden.concurrent.files);
        const record = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf-8'));
        // A JS-side read-modify-write could interleave; the native operations cannot.
        expect(record.submits.length).toBeGreaterThanOrEqual(golden.concurrent.submitsSurvived);
        expect(record.submits.length).toBe(count);
        const progress = fs.readFileSync(path.join(dir, 'progress.md'), 'utf-8');
        expect((progress.match(/^## Iteration /gm) || []).length).toBe(golden.concurrent.progressSections);
    });

    it('builds session paths with this platform\'s path.join', () => {
        const store = new RalphSessionStore({ dataDir: root });
        expect(store.getSessionDir(WS, SID)).toBe(path.join(root, 'repos', WS, 'ralph-sessions', SID));
        expect(store.getProgressPath(WS, SID)).toBe(path.join(root, 'repos', WS, 'ralph-sessions', SID, 'progress.md'));
        expect(store.getContextPath(WS, SID)).toBe(path.join(root, 'repos', WS, 'ralph-sessions', SID, 'context.md'));
        expect(store.getSessionRecordPath(WS, SID)).toBe(path.join(root, 'repos', WS, 'ralph-sessions', SID, 'session.json'));
        expect(store.getSessionDir(WS, path.join('..', 'x'))).toBe(path.join(root, 'repos', WS, 'ralph-sessions', '..', 'x'));
    });

    it('defaults the clock to now and keeps the listener out of failures', async () => {
        vi.setSystemTime(new Date('2027-05-06T07:08:09.010Z'));
        const store = new RalphSessionStore({ dataDir: root });
        registerRalphSessionChangeListener(root, () => { throw new Error('listener boom'); });
        try {
            await store.initSession(WS, SID, { originalGoal: 'g', maxIterations: 1 });
            const rec = await store.upsertSubmitRecord(WS, SID, 1, { status: 'queued' });
            expect(rec.startedAt).toBe('2027-05-06T07:08:09.010Z');
            expect(rec.submits?.[0].startedAt).toBe('2027-05-06T07:08:09.010Z');
        } finally {
            unregisterRalphSessionChangeListener(root);
        }
    });
});
