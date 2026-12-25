/**
 * N-API boundary tests for coc's half of the pull request watches.
 *
 * `rust/core/tests/trigger_lifecycle.rs` pins the Rust core against the
 * TypeScript it replaced. This replays its part of the golden through the
 * wrapper on plain JavaScript objects, the way the PR watch operations and
 * trigger creation call it, and compares every persisted
 * trigger as JSON text, so the key order the patches leave is pinned too.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import {
    applyTriggerPatch,
    buildTriggerFromCreateRequest,
    changeTriggerStatus,
    NativePrAutoRepairLedger,
    planTriggerMonitorReuse,
    removeTrigger,
    triggerActionRoute,
    triggerStaleRepairCheck,
    validateCreateTriggerBody,
} from '../src/trigger-lifecycle';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'trigger_lifecycle', 'golden.json'), 'utf8'),
);

/** Back from the golden's `{ __jsNumber }` markers to the JavaScript values. */
function decode(value: any): any {
    if (Array.isArray(value)) return value.map(decode);
    if (value && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0] === '__jsNumber') return Number(value.__jsNumber);
        return Object.fromEntries(keys.map(key => [key, decode(value[key])]));
    }
    return value;
}

/** The trigger as the store hands it back (its column order). */
function stored(text: string): any {
    const t = JSON.parse(text);
    return {
        id: t.id, workspaceId: t.workspaceId, processId: t.processId, status: t.status, event: t.event, action: t.action,
        inFlight: t.inFlight, createdAt: t.createdAt, expiresAt: t.expiresAt ?? null, lastTickAt: t.lastTickAt ?? null,
        nextTickAt: t.nextTickAt ?? null, revision: t.revision,
        ...(t.binding ? { binding: t.binding } : {}), ...(t.outcome ? { outcome: t.outcome } : {}),
        ...(t.outcomeReason ? { outcomeReason: t.outcomeReason } : {}), ...(t.delivery ? { delivery: t.delivery } : {}),
    };
}

/** The recorded log without timer registrations, as [op, detail] pairs. */
function ops(log: any[]): string[][] {
    return log.filter(entry => entry.op !== 'arm').map(entry => {
        if (['update', 'insert', 'execute'].includes(entry.op)) return [entry.op, entry.trigger];
        if (entry.op === 'emit') return [entry.op, `${entry.type} ${entry.trigger}`];
        return [entry.op, entry.id ?? ''];
    });
}

const emitted = (type: string, trigger: unknown) => ['emit', `${type} ${JSON.stringify(trigger)}`];
const updated = (trigger: unknown) => ['update', JSON.stringify(trigger)];

describe('trigger lifecycle boundary (golden replay)', () => {
    it('validates and builds create requests', () => {
        for (const c of golden.validate) {
            const result = validateCreateTriggerBody(decode(c.body));
            expect(result, JSON.stringify(c)).toEqual(c.error === null ? { valid: true } : { valid: false, error: c.error });
        }
        for (const c of golden.build) {
            let actual: string;
            try {
                const built: any = buildTriggerFromCreateRequest('ws', decode(c.body), () => c.now);
                built.id = 'trigger_00000000-0000-4000-8000-000000000001';
                actual = JSON.stringify(built);
            } catch (error: any) {
                actual = `${error.name}: ${error.message}`;
            }
            expect(actual, JSON.stringify(c)).toBe(c.trigger ?? c.error);
        }
    });

    it('checks stale requests', () => {
        for (const c of golden.stale) {
            const t = c.id === 'trigger_1' ? stored(c.trigger) : null;
            let asked = false;
            let check = triggerStaleRepairCheck(t, c.deliveryId, c.read !== null);
            if (check.kind === 'readPr') {
                asked = true;
                check = c.read === 'throw' ? { kind: 'current' } : triggerStaleRepairCheck(t, c.deliveryId, true, c.read);
            }
            expect(check.kind === 'stale' ? check.reason : null, JSON.stringify(c)).toBe(c.reason);
            expect(asked).toBe(c.asked);
        }
    });

    it('changes watch status and deletes watches', () => {
        for (const c of golden.setStatus) {
            const t = stored(c.trigger);
            const change = changeTriggerStatus(t, c.target, c.now);
            const expected = change.arm
                ? [updated(t), ['managerArm', 'trigger_1']]
                : [['managerDisarm', 'trigger_1'], updated(t)];
            expect(ops(c.log), JSON.stringify(c)).toEqual([...expected, emitted(change.emit, t)]);
            expect(change.error ?? null).toBe(c.error);
        }
        for (const c of golden.remove) {
            const t = stored(c.trigger);
            const { keep } = removeTrigger(t);
            expect(ops(c.log), JSON.stringify(c)).toEqual([
                ['managerDisarm', 'trigger_1'], keep ? updated(t) : ['delete', 'trigger_1'], emitted('trigger-disarmed', t),
            ]);
        }
    });

    it('reuses the chat monitor', () => {
        for (const c of golden.reuse) {
            const existing = c.existing.map((text: string) => JSON.parse(text));
            const candidate = JSON.parse(c.candidate);
            const plan = c.reuse ? planTriggerMonitorReuse(candidate, existing, c.now, c.watch) : undefined;
            const log = ops(c.log);
            if (!plan) {
                expect(log[0][0], JSON.stringify(c)).toBe('insert');
                expect(c.returned).toBe(candidate.id);
            } else if (plan.error) {
                expect(plan.error).toBe(c.error);
                expect(log).toEqual([]);
            } else {
                const found = existing[plan.index];
                expect(c.returned).toBe(found.id);
                if (plan.upgrade) found.event = { ...found.event };
                applyTriggerPatch(found, plan.update);
                expect(log, JSON.stringify(c)).toEqual(plan.update
                    ? [updated(found), ['managerArm', found.id], emitted('trigger-updated', found)] : []);
            }
        }
    });

    it('routes actions', () => {
        for (const c of golden.queue) {
            const t = JSON.parse(c.trigger);
            const route = triggerActionRoute(t, c.durable);
            const calls: string[] = [];
            const error = (() => {
                if (route.ownerCheck) {
                    calls.push('resolveWorkspaceId');
                    if (c.owner !== t.workspaceId) return 'PR repair owner workspace is missing or changed';
                    calls.push('validatePrOwner');
                    if (c.validateFails) return 'not the owner';
                }
                if (route.error) return route.error;
                calls.push(...(route.durable ? ['durable'] : ['resolveWorkspaceId', 'enqueue']));
                return null;
            })();
            expect(calls, JSON.stringify(c)).toEqual(c.calls);
            expect(error).toBe(c.error);
        }
    });
});

describe('PR auto-repair ledger', () => {
    let db: NativeDatabase | undefined;
    afterEach(() => db?.close());

    it('records each (origin, PR, task) once', () => {
        db = new NativeDatabase(':memory:');
        const ledger = new NativePrAutoRepairLedger(db);
        expect(ledger.has('o', '1', 't')).toBe(false);
        ledger.record('o', '1', 't');
        ledger.record('o', '1', 't', '2026-02-01T00:00:00.000Z');
        expect(ledger.has('o', '1', 't')).toBe(true);
        expect(ledger.has('o', '1', 'x')).toBe(false);
        expect(new NativePrAutoRepairLedger(db).has('o', '1', 't')).toBe(true);
    });
});
