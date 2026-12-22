/**
 * N-API boundary tests for coc's trigger lifecycle decisions.
 *
 * `rust/core/tests/trigger_lifecycle.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper
 * on plain JavaScript objects, the way the trigger manager, the PR watch
 * operations and trigger creation call it, and compares every persisted
 * trigger as JSON text, so the key order the patches leave is pinned too.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import {
    admitTriggerDelivery,
    applyTriggerPatch,
    beginTriggerDelivery,
    buildTriggerFromCreateRequest,
    changeTriggerStatus,
    claimTriggerWriter,
    completeTriggerAction,
    failTriggerDelivery,
    isTriggerExpired,
    NativePrAutoRepairLedger,
    planTriggerMonitorReuse,
    releaseStaleTriggerRepair,
    removeTrigger,
    terminateTrigger,
    triggerActionRoute,
    triggerReceiptId,
    triggerSettledRechecks,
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
    it('expiry', () => {
        for (const c of golden.expired) expect(isTriggerExpired({ expiresAt: c.expiresAt }, c.now), JSON.stringify(c)).toBe(c.expired);
    });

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

    it('completes actions and releases stale requests', () => {
        for (const c of golden.complete) {
            const t = stored(c.trigger);
            const expected = c.id === 'trigger_1' && completeTriggerAction(t, c.success, c.deliveryId ?? undefined)
                ? [updated(t), emitted('trigger-updated', t)] : [];
            expect(ops(c.log), JSON.stringify(c)).toEqual(expected);
        }
        for (const c of golden.release) {
            const t = stored(c.trigger);
            const expected = releaseStaleTriggerRepair(t, c.deliveryId, c.reason) ? [updated(t), emitted('trigger-updated', t)] : [];
            expect(ops(c.log), JSON.stringify(c)).toEqual(expected);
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

    it('delivers repair receipts', () => {
        for (const c of golden.deliver) {
            const t = JSON.parse(c.trigger);
            const expected: string[][] = [];
            let error: string | null = null;
            const kind = beginTriggerDelivery(t, c.now);
            if (kind === 'exhausted') expected.push(updated(t), emitted('trigger-updated', t));
            if (kind === 'attempt') {
                expected.push(updated(t), ['execute', JSON.stringify(t)]);
                const current = JSON.parse(JSON.stringify(t));
                const receipt = current.event.repairDelivery;
                if (c.execute === 'throw') {
                    if (failTriggerDelivery(current, receipt.id, receipt.attempts, c.now)) {
                        expected.push(updated(current), emitted('trigger-updated', current));
                    }
                    if (c.manual) error = 'No permission';
                } else {
                    const admitted = admitTriggerDelivery(current, receipt.id);
                    if (admitted) {
                        if (admitted.disarm) expected.push(['cancel', 'trigger:trigger_1']);
                        expected.push(updated(current));
                    }
                }
            }
            expect(ops(c.log), JSON.stringify(c)).toEqual(expected);
            expect(c.error).toBe(error);
        }
    });

    it('stops triggers and re-checks siblings after a merge', () => {
        for (const c of golden.terminate) {
            const t = JSON.parse(c.trigger);
            const emit = terminateTrigger(t, c.status, c.reason, c.outcome ?? undefined);
            expect(ops(c.log), JSON.stringify(c)).toEqual([['cancel', 'trigger:trigger_1'], updated(t), emitted(emit, t)]);
        }
        for (const c of golden.settled) {
            const all = c.all.map((text: string) => JSON.parse(text));
            const rechecks = triggerSettledRechecks(JSON.parse(c.trigger), c.settled.status === 'merged', all, c.now);
            const expected = rechecks.map(({ id, nextTickAt }) => {
                const sibling = all.find((t: any) => t.id === id);
                sibling.nextTickAt = nextTickAt;
                return updated(sibling);
            });
            expect(ops(c.log).filter(([op]) => op === 'update'), JSON.stringify(c)).toEqual(expected);
        }
    });

    it('receipt ids', () => {
        for (const c of golden.receipts) {
            expect(triggerReceiptId('pr-repair-notice', c.triggerId, c.key)).toBe(c.notice);
            expect(triggerReceiptId('pr-conflict-steer', c.triggerId, c.key)).toBe(c.steer);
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

    it('admits one PR writer', () => {
        for (const c of golden.claims) {
            const blocker = claimTriggerWriter({
                id: c.id,
                latest: c.latest ? JSON.parse(c.latest) : null,
                expected: { status: c.expected.status ?? '', revision: c.expected.revision ?? 0, lastTickAt: c.expected.lastTickAt },
                event: JSON.parse(c.outcomeEvent),
                repairKind: c.repairKind ?? undefined,
                all: c.all.map((text: string) => JSON.parse(text)),
            });
            expect(blocker ?? null, JSON.stringify(c)).toBe(c.claimed ? null : c.blocker);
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
