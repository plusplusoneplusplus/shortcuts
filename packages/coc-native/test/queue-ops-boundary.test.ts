/**
 * N-API boundary tests for the queue routing rules.
 *
 * `rust/core/tests/queue_ops.rs` pins the Rust core against the TypeScript
 * it replaced. This replays the same golden through the wrapper with real
 * JavaScript values: the checks (thrown `QueueOpInputError`s, `Date.parse`
 * of deadlines in the wrapper), the history merge answering the caller's
 * own rows, and the repo id <-> path registry in both path flavours.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    mergeQueueHistory,
    NativeRepoIdPaths,
    queueOpDurationHours,
    queueOpFailReason,
    queueOpPauseMarker,
    queueOpPauseScope,
    queueOpPauseUntil,
    queueOpPosition,
    queueOpRequiredScope,
    queueOpTaskDelay,
    queueOpTypeFilter,
    QueueOpInputError,
} from '../src/queue-ops';

const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_ops', 'golden.json'), 'utf8'),
);

function dec(v: any): any {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.$ === 'string') {
        switch (v.$) {
            case 'NaN': return NaN;
            case 'Infinity': return Infinity;
            case '-Infinity': return -Infinity;
            case '-0': return -0;
            default: return undefined;
        }
    }
    return v;
}

/** The JavaScript value behind a recorded input. */
function value(input: any): unknown {
    switch (input.kind) {
        case 'undefined': return undefined;
        case 'null': return null;
        case 'number': return dec(input.number);
        case 'string': return input.text;
        case 'boolean': return input.text === 'true';
        default:
            if (input.text === '[object Object]') {return {};}
            return input.text === '' ? [] : input.text.split(',').map(Number);
    }
}

function outcome(fn: () => unknown): any {
    try {
        return { ok: fn() };
    } catch (error) {
        if (!(error instanceof QueueOpInputError)) {throw error;}
        return { error: { status: error.status, message: error.message } };
    }
}

function expectOutcome(got: any, c: any, ok: (v: any) => void): void {
    if (c.error) {
        expect(got.error, JSON.stringify(c)).toEqual(c.error);
    } else {
        expect(got.error, JSON.stringify(c)).toBeUndefined();
        ok(got.ok);
    }
}

const v = golden.validators;

describe('queue op checks', () => {
    it('pause scopes', () => {
        for (const c of v.pauseScope) {
            expectOutcome(outcome(() => queueOpPauseScope(value(c.input))), c, s => expect(s).toBe(dec(c.scope)));
        }
        for (const c of v.requiredScope) {
            expectOutcome(outcome(() => queueOpRequiredScope(value(c.input))), c, s => expect(s).toBe(c.scope));
        }
    });

    it('duration hours and positions', () => {
        for (const c of v.durationHours) {
            expectOutcome(outcome(() => queueOpDurationHours(value(c.input))), c, h => expect(Object.is(h, dec(c.hours))).toBe(true));
        }
        for (const c of v.position) {
            expectOutcome(outcome(() => queueOpPosition(value(c.input))), c, p => expect(Object.is(p, dec(c.position))).toBe(true));
        }
    });

    it('pause deadlines', () => {
        for (const c of v.pauseUntil) {
            const options = c.present ? {
                ...(c.durationHours.kind !== 'undefined' ? { durationHours: value(c.durationHours) } : {}),
                ...(c.until.kind !== 'undefined' ? { until: value(c.until) } : {}),
            } : undefined;
            // The golden was recorded in UTC; a string with no zone ("Jan 1 2099")
            // parses in local time, so expect this machine's parse of it.
            const local = c.until.kind === 'string' && Object.is(dec(c.until_ms), dec(c.untilParsed))
                ? Date.parse(c.until.text) : dec(c.until_ms);
            expectOutcome(outcome(() => queueOpPauseUntil(options, c.now)), c, u => expect(Object.is(u, local)).toBe(true));
        }
    });

    it('task delays and pause markers', () => {
        for (const c of v.taskDelay) {
            expectOutcome(outcome(() => queueOpTaskDelay({ scope: value(c.scope), delayMinutes: value(c.delayMinutes) })), c, r => {
                expect(r.scope).toBe(c.result.scope);
                expect(Object.is(r.delayMinutes, dec(c.result.delayMinutes))).toBe(true);
            });
        }
        for (const c of v.pauseMarker) {
            const request = { afterIndex: value(c.afterIndex), durationHours: value(c.durationHours), scope: value(c.scope) };
            expectOutcome(outcome(() => queueOpPauseMarker(request)), c, r => {
                expect(Object.is(r.afterIndex, dec(c.result.afterIndex))).toBe(true);
                expect(r.durationHours).toBe(dec(c.result.durationHours));
                expect(r.scope).toBe(dec(c.result.scope));
            });
        }
    });

    it('fail reasons and type filters', () => {
        for (const c of v.failReason) {expect(queueOpFailReason(value(c.input))).toBe(c.reason);}
        for (const c of v.typeFilter) {
            expectOutcome(outcome(() => queueOpTypeFilter(value(c.input))), c, t => expect(t).toBe(dec(c.type)));
        }
    });
});

describe('queue history merge', () => {
    it('answers the caller rows in the recorded order', () => {
        for (const c of golden.history.cases) {
            const set = golden.history.sets[c.set];
            const memory = set.memoryRows as Record<string, unknown>[];
            const persisted = (set.hasStore ? set.persistedRows : []) as Record<string, unknown>[];
            const query = { ...c.query, ...('limit' in c.query ? { limit: dec(c.query.limit) } : {}) };
            const rows = mergeQueueHistory(memory, persisted, query);
            const all = [...memory, ...persisted];
            expect(rows.map(r => all.indexOf(r)), `${c.set} ${JSON.stringify(c.query)}`).toEqual(c.expected);
        }
    });
});

describe('repo id <-> path registry', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    afterEach(() => {
        Object.defineProperty(process, 'platform', platform);
        vi.restoreAllMocks();
    });

    for (const flavour of ['posix', 'win32'] as const) {
        it(`replays the ${flavour} scripts`, () => {
            const recorded = golden.repoPaths[flavour];
            Object.defineProperty(process, 'platform', { ...platform, value: flavour === 'win32' ? 'win32' : 'linux' });
            vi.spyOn(process, 'cwd').mockReturnValue(recorded.cwd);
            for (const script of recorded.scripts) {
                const registry = new NativeRepoIdPaths();
                for (const step of script) {
                    const relocations: string[][] = [];
                    const events: string[][] = [];
                    let result: string | undefined;
                    const [a, b] = step.args;
                    if (step.op === 'register') {
                        const moved = registry.register(a, b, m => relocations.push([m.previous, m.next]));
                        if (moved) {events.push([a, moved.next]);}
                    } else if (step.op === 'idFor') {result = registry.idFor(a);}
                    else if (step.op === 'pathFor') {result = registry.pathFor(a);}
                    else if (step.op === 'idAt') {result = registry.idAt(a);}
                    else if (step.op === 'clear') {registry.clear();}
                    expect(result, JSON.stringify(step)).toBe(dec(step.result));
                    expect(relocations).toEqual(step.relocations);
                    expect(events).toEqual(step.events);
                }
            }
        });
    }

    it('changes nothing when the move callback throws', () => {
        const registry = new NativeRepoIdPaths();
        registry.register('ws', path.resolve('/a'));
        expect(() => registry.register('ws', path.resolve('/b'), () => { throw new Error('refused'); })).toThrow('refused');
        expect(registry.pathFor('ws')).toBe(path.resolve('/a'));
        expect(registry.idAt(path.resolve('/a'))).toBe('ws');
        expect(registry.idAt(path.resolve('/b'))).toBeUndefined();
    });
});
