/**
 * N-API boundary tests for crons, wakeups and repo schedules.
 *
 * `rust/core/tests/schedules.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing (null versus absent fields, numbers, JSON key order, thrown
 * SQLite errors, override files on disk) is checked as callers see it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import {
    cancelCron,
    completeCronTick,
    cronTickAction,
    NativeCronStore,
    NativeRepoScheduleOverrideStore,
    NativeScheduleRunStore,
    NativeWakeupStore,
    parseRepoScheduleOnBlock,
    pauseCron,
    repoScheduleFromFile,
    repoScheduleOnBlockError,
    resumeCron,
    toRepoScheduleOnBlock,
    wakeupDelayMs,
    wakeupTimes,
    type NativeCronRecord,
} from '../src/schedules';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'schedules', 'golden.json'), 'utf8'),
);

const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

function attempt(fn: () => unknown): unknown {
    try {
        return { ok: json(fn()) };
    } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

describe('schedule stores', () => {
    for (const scenario of golden.stores) {
        it(`replays ${scenario.name}`, () => {
            const db = new NativeDatabase(':memory:');
            let cron: any, wakeup: any, runs: any;
            const store = (kind: string): any => {
                if (kind === 'cron') return (cron ??= new NativeCronStore(db));
                if (kind === 'wakeup') return (wakeup ??= new NativeWakeupStore(db));
                return (runs ??= new NativeScheduleRunStore(db, scenario.maxRuns));
            };
            scenario.steps.forEach(([kind, method, ...args]: any[], index: number) => {
                const result = kind === 'exec'
                    ? attempt(() => { db.exec(method); })
                    : attempt(() => store(kind)[method](...args));
                expect(result, `${scenario.name} step ${index}: ${kind}.${method}`).toEqual(scenario.results[index]);
            });
            db.close();
        });
    }
});

describe('repo schedule overrides', () => {
    for (const scenario of golden.overrides) {
        it(`replays ${scenario.name}`, () => {
            const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'coc-overrides-')));
            try {
                const store = new NativeRepoScheduleOverrideStore(dataDir);
                const file = join(dataDir, 'repos', 'repo1', 'repo-schedule-overrides.json');
                if (scenario.raw !== undefined) {
                    mkdirSync(dirname(file), { recursive: true });
                    writeFileSync(file, scenario.raw);
                }
                scenario.steps.forEach(([method, ...args]: any[], index: number) => {
                    const callArgs = args.map((arg: unknown) => (arg === null ? undefined : arg));
                    const result: any = attempt(() => (store as any)[method]('repo1', ...callArgs));
                    const expected = scenario.results[index];
                    expect(result).toEqual({ ok: expected.ok });
                    if (method === 'load') expect(JSON.stringify(result.ok)).toBe(JSON.stringify(expected.ok));
                    expect(existsSync(file) ? readFileSync(file, 'utf-8') : null).toBe(expected.file);
                });
            } finally {
                rmSync(dataDir, { recursive: true, force: true });
            }
        });
    }
});

describe('repo schedule on: blocks', () => {
    it('parses on: blocks as the TypeScript did', () => {
        for (const { raw, result } of golden.onBlocks) {
            expect(json(parseRepoScheduleOnBlock(raw)), JSON.stringify(raw)).toEqual(result);
        }
    });

    it('writes on: blocks as the TypeScript did', () => {
        for (const { entry, block, error } of golden.toOnBlocks) {
            const actual = toRepoScheduleOnBlock(entry);
            expect(JSON.stringify(actual ?? null)).toBe(JSON.stringify(block));
            expect(repoScheduleOnBlockError(entry.events)).toBe(error);
        }
    });
});

describe('repo schedule files', () => {
    it('reads schedule files as the TypeScript loader did', () => {
        const now = Date.UTC(2026, 0, 1);
        for (const item of golden.repoFiles) {
            const loaded = repoScheduleFromFile(item.file, item.parsed, item.overrideStatus, now);
            if (item.entry === null) {
                expect(loaded.kind, item.file).not.toBe('entry');
                continue;
            }
            expect(loaded.kind, item.file).toBe('entry');
            const entry = (loaded as any).entry;
            expect(entry.createdAt).toBe('2026-01-01T00:00:00.000Z');
            const { api: _api, ...expected } = item.entry;
            expect({ ...entry, createdAt: '<now>' }, item.file).toEqual(expected);
        }
    });

    it('names why a file is skipped', () => {
        expect(repoScheduleFromFile('a.yaml', { name: 'x', cron: '* * * * *' }, undefined)).toEqual({ kind: 'top-level-triggers' });
        expect(repoScheduleFromFile('a.yaml', { name: 'x', on: { push: {} } }, undefined)).toEqual({
            kind: 'invalid-on',
            error: 'on.push is not supported; use schedule, pull_request, issues, release, workflow_run',
        });
        expect(repoScheduleFromFile('a.yaml', 'text', undefined)).toEqual({ kind: 'ignored' });
    });
});

describe('cron rules', () => {
    const cron = (extra: Partial<NativeCronRecord> = {}): NativeCronRecord => ({
        id: 'c', processId: 'p', description: '', intervalMs: 60_000, status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
        lastTickAt: null, nextTickAt: '2026-01-01T00:01:00.000Z', tickCount: 0, consecutiveFailures: 0,
        expiresAt: '2026-01-04T00:00:00.000Z', pausedReason: null, prompt: 'go', model: null, ...extra,
    });
    const now = Date.UTC(2026, 0, 2);

    it('decides ticks', () => {
        const state = { wakeupCount: 0, inflight: false };
        expect(cronTickAction(cron(), state, now)).toEqual({ action: 'enqueue' });
        expect(cronTickAction(cron({ expiresAt: 'not a date' }), state, now)).toEqual({ action: 'enqueue' });
        expect(cronTickAction(cron(), state, Date.UTC(2026, 0, 4))).toEqual({ action: 'expire' });
        expect(cronTickAction(cron({ status: 'paused' }), state, now)).toEqual({ action: 'skip-inactive' });
        expect(cronTickAction(cron(), { ...state, processStatus: 'failed' }, now)).toEqual({ action: 'pause', reason: 'auto-paused: process failed' });
        expect(cronTickAction(cron(), { ...state, processStatus: 'running' }, now)).toEqual({ action: 'skip-running' });
        expect(cronTickAction(cron(), { ...state, inflight: true }, now)).toEqual({ action: 'skip-inflight' });
    });

    it('changes crons in place', () => {
        const entry = cron({ workspaceId: 'ws' });
        expect(completeCronTick(entry, true, now)).toBe('reschedule');
        expect(entry).toMatchObject({ tickCount: 1, lastTickAt: '2026-01-02T00:00:00.000Z', workspaceId: 'ws' });
        entry.consecutiveFailures = 2;
        expect(completeCronTick(entry, false, now)).toBe('paused');
        expect(entry).toMatchObject({ status: 'paused', pausedReason: 'auto-paused: 3 consecutive failures', nextTickAt: null });
        expect(pauseCron(entry, 'user-paused', true)).toBe('Cannot pause cron in status: paused');
        expect(resumeCron(entry, now)).toEqual({ outcome: 'resumed' });
        expect(entry).toMatchObject({ status: 'active', pausedReason: null, consecutiveFailures: 0, nextTickAt: '2026-01-02T00:01:00.000Z' });
        expect(resumeCron(entry, now)).toEqual({ outcome: 'refused', error: 'Cannot resume cron in status: active' });
        cancelCron(entry);
        expect(entry).toMatchObject({ status: 'cancelled', nextTickAt: null });
        expect(Object.keys(entry)).toEqual(Object.keys(cron({ workspaceId: 'ws' })));
    });

    it('times wakeups', () => {
        expect(wakeupDelayMs('bad', now)).toBe(0);
        expect(wakeupDelayMs('2026-01-02T00:00:05.000Z', now)).toBe(5000);
        expect(wakeupTimes(now, 1500)).toEqual({ createdAt: '2026-01-02T00:00:00.000Z', firesAt: '2026-01-02T00:00:01.500Z' });
        expect(() => wakeupTimes(now, 9e15)).toThrow('Invalid time value');
    });
});
