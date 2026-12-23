/**
 * N-API boundary tests for forge's queue edits.
 *
 * Parity with the TypeScript they replaced is pinned by
 * `rust/core/tests/queue_edits.rs` over `golden.json`; forge's
 * `task-queue-edits-parity.test.ts` replays the scenarios end to end. Here
 * every recorded edit, admission check, freeze and cooldown setting crosses
 * the wrappers: keys back, `undefined` for no answer, the old manager's
 * `Error` and `RangeError` messages.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { forgeQueueCheckTaskDelay, forgeQueueFreezeUntil } from '../src/forge-queue';
import { NativeTaskQueueState } from '../src/queue-state';

interface Item { id: string; marker: boolean }
interface Edit { op: string; args: unknown[]; before: Item[]; result: unknown; after: Item[] }

const fixtureDir = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_edits');
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const NUMBERS: Record<string, number> = { NaN, Infinity, '-Infinity': -Infinity, '-0': -0 };

/** A recorded value: numbers JSON cannot spell are `{ $num }`. */
function decode(value: unknown): unknown {
    const spelled = (value as { $num?: unknown } | null)?.$num;
    return typeof spelled === 'string' ? NUMBERS[spelled] : value;
}

function load(items: Item[]): { state: NativeTaskQueueState; keys: number[] } {
    const state = new NativeTaskQueueState();
    for (const { id, marker } of items) state.pushQueued(marker ? { marker: true, id } : { id }, undefined);
    return { state, keys: state.queuedKeys() };
}

const order = (state: NativeTaskQueueState): Item[] =>
    state.queuedItems().map(({ entry }) => ({ id: entry.id, marker: !!entry.marker }));

function apply(state: NativeTaskQueueState, keys: number[], edit: Edit): unknown {
    const [id, target] = edit.args.map(decode) as [string, number];
    switch (edit.op) {
        case 'moveUp': return state.moveQueuedUp(id) !== undefined;
        case 'moveDown': return state.moveQueuedDown(id) !== undefined;
        case 'moveToTop': {
            const moved = state.moveQueuedToTop(id);
            if (moved) {
                const index = keys.indexOf(moved.key);
                expect(moved.headKey).toBe(index > 0 ? keys[0] : undefined);
            }
            return moved !== undefined;
        }
        case 'moveToPosition': return state.moveQueuedToPosition(id, target) !== undefined;
        case 'getPosition': return state.queuedPosition(id);
        case 'insertPauseMarker': {
            // The manager passes `afterIndex + 1`.
            const at = (decode(edit.args[0]) as number) + 1;
            const key = state.insertQueuedClamped(at, { marker: true, id: 'new' }, undefined);
            return state.queuedKeys().indexOf(key);
        }
        default: throw new Error(`unknown edit ${edit.op}`);
    }
}

/** Edits whose index is a number; the manager reads any other value as `Math.min` does. */
const numeric = (golden.edits as Edit[]).filter(edit => {
    const index = edit.op === 'moveToPosition' ? edit.args[1] : edit.op === 'insertPauseMarker' ? edit.args[0] : 0;
    return typeof decode(index) === 'number';
});

describe('queue edits', () => {
    it.each(numeric.map((edit: Edit) => [`${edit.op}(${JSON.stringify(edit.args)}) over ${edit.before.length}`, edit]))(
        '%s',
        (_name, edit: Edit) => {
            const { state, keys } = load(edit.before);
            const result = apply(state, keys, edit);
            expect(result).toEqual(edit.result);
            const after = order(state);
            if (edit.op === 'insertPauseMarker') after[result as number].id = edit.after[result as number].id;
            expect(after).toEqual(edit.after);
        },
    );

    it('checks admissions as the old manager did', () => {
        for (const admission of golden.admissions) {
            const state = new NativeTaskQueueState();
            for (let i = 0; i < admission.taskCount; i++) state.pushQueued({ id: `t${i}` }, 'queued');
            state.pushQueued({ marker: true, id: 'm' }, undefined);
            if (admission.draining) state.enterDrainMode();
            const check = () => state.checkAdmission(decode(admission.maxQueueSize) as number);
            if (admission.error === null) expect(check).not.toThrow();
            else expect(check).toThrow(new Error(admission.error));
        }
    });

    it('limits freezes and computes their deadline as the old manager did', () => {
        for (const freeze of golden.freezes) {
            const hours = freeze.hours?.$undefined ? undefined : decode(freeze.hours);
            const run = () => forgeQueueFreezeUntil(hours, freeze.now);
            if (freeze.error !== null) {
                expect(run).toThrow(RangeError);
                expect(run).toThrow(freeze.error);
            } else if (freeze.found) {
                expect(run()).toEqual(freeze.until ?? undefined);
            } else {
                expect(run).not.toThrow();
            }
        }
    });

    it('limits cooldowns as the old manager did', () => {
        for (const delay of golden.delays) {
            const run = () => forgeQueueCheckTaskDelay(decode(delay.minutes));
            if (delay.error === null) {
                expect(run).not.toThrow();
            } else {
                expect(run).toThrow(RangeError);
                expect(run).toThrow(delay.error);
            }
        }
        expect(() => forgeQueueCheckTaskDelay(undefined)).toThrow(RangeError);
    });
});
