/**
 * N-API boundary tests for crons and wakeups.
 *
 * `rust/core/tests/schedules.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing (null versus absent fields, numbers, thrown SQLite errors) is
 * checked as callers see it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import {
    completeCronTick,
    cronTickAction,
    NativeCronStore,
    NativeWakeupStore,
    pauseCron,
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

describe('cron and wakeup stores', () => {
    for (const scenario of golden.stores) {
        if (scenario.steps.some(([kind]: string[]) => kind === 'runs')) continue;
        it(`replays ${scenario.name}`, () => {
            const db = new NativeDatabase(':memory:');
            let cron: any, wakeup: any;
            const store = (kind: string): any => {
                if (kind === 'cron') return (cron ??= new NativeCronStore(db));
                return (wakeup ??= new NativeWakeupStore(db));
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
        expect(Object.keys(entry)).toEqual(Object.keys(cron({ workspaceId: 'ws' })));
    });

    it('times wakeups', () => {
        expect(wakeupDelayMs('bad', now)).toBe(0);
        expect(wakeupDelayMs('2026-01-02T00:00:05.000Z', now)).toBe(5000);
        expect(wakeupTimes(now, 1500)).toEqual({ createdAt: '2026-01-02T00:00:00.000Z', firesAt: '2026-01-02T00:00:01.500Z' });
        expect(() => wakeupTimes(now, 9e15)).toThrow('Invalid time value');
    });
});
