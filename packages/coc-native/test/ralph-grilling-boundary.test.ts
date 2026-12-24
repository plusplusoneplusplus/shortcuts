/**
 * N-API boundary tests for the Ralph grilling state.
 *
 * `rust/core/tests/ralph_grilling.rs` pins the Rust core against the
 * TypeScript `grilling-state.ts` it replaced. This replays the same golden
 * through the `ralph-grilling` wrapper, so the crossing (error classes:
 * `SyntaxError` from `JSON.parse`, `ZodError`, fs `code`; keys set to
 * `undefined`; the process view) is checked as callers see it, files on
 * disk included.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    admitRalphGrilling,
    extractGoalSpecFromGrillingResponse,
    goalRevision,
    isValidRalphGoal,
    projectRalphGrillingState,
    RalphGrillingStore,
    reconcileRalphGrillingGoal,
    resolveRalphExecutionOwner,
} from '../src/ralph-grilling';
import { RalphSessionStore } from '../src/ralph-session-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'ralph_grilling', 'golden.json'), 'utf8'),
);

const GOAL = '<root>/repos/ws-1/notes/Plans/ralph-abc.goal.md';
const UNDEF = { $undefined: true };
const render = (value: unknown) => JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));
const esc = (v: string) => JSON.stringify(v).slice(1, -1);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

let roots: string[] = [];
afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots = [];
});

function tempRoot(): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'grill-boundary-')));
    roots.push(root);
    return root;
}

const goalFile = (root: string) => path.join(root, 'repos', 'ws-1', 'notes', 'Plans', 'ralph-abc.goal.md');

function subst(text: string, root: string, json: boolean): string {
    const e = (v: string) => (json ? esc(v) : v);
    return text.split(GOAL).join(e(goalFile(root))).split('<root>').join(e(root));
}

/** Windows spells `<root>/...` paths with (possibly JSON-escaped) backslashes; only those runs are normalised. */
const slashRootPaths = (text: string) =>
    text.replace(/<root>[^"\s',)}\]]*/g, (p) => p.replace(/\\\\/g, '/').replace(/\\/g, '/'));

function scrub(text: string, root: string): string {
    const goal = goalFile(root);
    let out = text.split(esc(goal)).join(GOAL).split(goal).join(GOAL)
        .split(esc(root)).join('<root>').split(root).join('<root>');
    if (process.platform === 'win32') {
        // The golden was recorded on POSIX: Windows spells the same paths with
        // backslashes, and prompts spell the root with forward slashes.
        const slashed = root.replace(/\\/g, '/');
        out = slashRootPaths(out.split(slashed).join('<root>'));
    }
    return out.replace(UUID, '<uuid>');
}

function seed(root: string, files: any[]): void {
    for (const file of files) {
        const p = path.join(root, ...file.path);
        if (file.dir) { fs.mkdirSync(p, { recursive: true }); continue; }
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, subst(file.text, root, p.endsWith('.json')));
    }
}

function snapshot(root: string, masked: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const walk = (dir: string, segs: string[]) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const p = path.join(dir, name);
            const rel = [...segs, name].join('/');
            if (fs.statSync(p).isDirectory()) { out[rel + '/'] = null; walk(p, [...segs, name]); }
            else if (name === 'ralph-sessions.lock') continue; // Newer than the recording.
            else if (masked && (rel.endsWith('session.json') || rel.endsWith('progress.md'))) out[rel] = '<written>';
            else out[rel] = scrub(fs.readFileSync(p, 'utf8'), root);
        }
    };
    walk(root, []);
    return out;
}

const expectedAfter = (c: any) => Object.fromEntries(Object.entries(c.after).map(([k, v]) => [k, typeof v === 'string' ? v.replace(UUID, '<uuid>') : v]));
const fill = (value: unknown, root: string) => JSON.parse(subst(JSON.stringify(value), root, true));

async function outcome(root: string, run: () => Promise<unknown>): Promise<{ result?: unknown; error?: any }> {
    try {
        return { result: await run() };
    } catch (e: any) {
        const error: any = { name: e.name, message: scrub(e.message, root) };
        if (e.code) error.code = e.code;
        return { error };
    }
}

function expectError(actual: any, expected: any, name: string): void {
    if (process.platform === 'win32' && expected.code === 'EISDIR' && actual?.code === 'EPERM') {
        // Windows reports renaming onto a directory as EPERM (so did Node's fs).
        expect(actual.name, name).toBe(expected.name);
        return;
    }
    expect(actual, name).toEqual({ ...expected, message: expected.message.replace(UUID, '<uuid>') });
}

describe('Ralph grilling boundary', () => {
    it('replays the text rules', () => {
        for (const c of golden.pure.valid) expect(isValidRalphGoal(c.text), JSON.stringify(c.text)).toBe(c.result);
        for (const c of golden.pure.revision) expect(goalRevision(c.text), JSON.stringify(c.text)).toBe(c.result);
        for (const c of golden.pure.extract) {
            expect(extractGoalSpecFromGrillingResponse(c.text ?? undefined) ?? null, JSON.stringify(c.text)).toBe(c.result);
        }
    });

    it('replays goal paths', () => {
        const root = tempRoot();
        const store = new RalphGrillingStore(root);
        for (const c of golden.goalPath) {
            if (c.error) {
                expect(() => store.goalPath(c.ws, c.sid)).toThrow(c.error.message);
            } else {
                expect(store.goalPath(c.ws, c.sid), `${c.ws} ${c.sid}`).toBe(path.join(root, ...c.result));
            }
        }
    });

    it('replays store operations', async () => {
        for (const c of golden.store) {
            const root = tempRoot();
            seed(root, c.files);
            const op = fill(c.op, root);
            const store = new RalphGrillingStore(root);
            const got = await outcome(root, async () => {
                if (op.op === 'read') return store.read(op.ws, op.sid);
                if (op.op === 'write') return store.write(op.state);
                return store.validatedGoal(op.state);
            });
            if (c.error) expectError(got.error, c.error, c.name);
            else {
                expect(got.error, c.name).toBeUndefined();
                expect(got.result === undefined ? null : scrub(render(got.result), root), c.name).toBe(c.result);
            }
            expect(snapshot(root, false), c.name).toEqual(expectedAfter(c));
        }
    });

    it('replays reconcile', async () => {
        for (const c of golden.reconcile) {
            const root = tempRoot();
            seed(root, c.files);
            const process = fill(c.process, root);
            const got = await outcome(root, () => reconcileRalphGrillingGoal(root, { workspaceId: 'ws-1', sessionId: 'ralph-abc', process }));
            if (c.error) expectError(got.error, c.error, c.name);
            else {
                const { state, patch } = got.result as any;
                expect(state === undefined ? null : scrub(render(state), root), c.name).toBe(c.result);
                expect(patch === null ? null : scrub(render(patch), root), c.name).toBe(c.patch);
            }
            expect(snapshot(root, false), c.name).toEqual(expectedAfter(c));
        }
    });

    it('replays the projection', async () => {
        for (const c of golden.project) {
            const root = tempRoot();
            seed(root, c.files);
            const process = fill(c.process, root);
            const got = await outcome(root, () => projectRalphGrillingState(root, { workspaceId: 'ws-1', sessionId: 'ralph-abc', process }));
            if (c.error) expectError(got.error, c.error, c.name);
            else expect(got.result === undefined ? null : scrub(render(got.result), root), c.name).toBe(c.patch);
            expect(snapshot(root, false), c.name).toEqual(expectedAfter(c));
        }
    });

    it('replays admission', async () => {
        for (const c of golden.admit) {
            const root = tempRoot();
            seed(root, c.files);
            const processId = `queue_${c.taskId}`;
            const got = await outcome(root, async () => {
                const { fresh, directive } = await admitRalphGrilling(root, { workspaceId: 'ws-1', sessionId: c.sid, processId });
                if (fresh) {
                    await new RalphSessionStore({ dataDir: root }).initSession('ws-1', c.sid, { originalGoal: '', phase: 'grilling', maxIterations: 10 });
                    await new RalphGrillingStore(root).write({ workspaceId: 'ws-1', sessionId: c.sid, processId });
                }
                return `Build\n\n${directive}`;
            });
            if (c.error) expectError(got.error, c.error, c.name);
            else expect(scrub(got.result as string, root), c.name).toBe(c.prompt);
            expect(snapshot(root, true), c.name).toEqual(expectedAfter(c));
        }
    });

    it('replays execution owners', async () => {
        for (const c of golden.owner) {
            const root = tempRoot();
            seed(root, c.files);
            const got = await outcome(root, () => resolveRalphExecutionOwner(c.withDataDir ? root : undefined, c.child));
            if (c.error) expectError(got.error, c.error, c.name);
            else expect(got.result === undefined ? null : render(got.result), c.name).toBe(c.result);
        }
    });

    it('rethrows zod failures with their issues', async () => {
        const root = tempRoot();
        await expect(new RalphGrillingStore(root).write({ workspaceId: 'ws-1', sessionId: 'ralph-abc' } as any))
            .rejects.toMatchObject({ name: 'ZodError', issues: [{ code: 'invalid_type', path: ['processId'] }] });
    });
});
