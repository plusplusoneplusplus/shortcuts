/**
 * Replays `fixtures/trigger-manager-golden.json`: whole ticks of the
 * TypeScript `TriggerManager` before its decisions moved to coc-native
 * (recorded by coc-native's
 * `rust/core/tests/fixtures/trigger_lifecycle/generate-golden.cjs` over the
 * real trigger store). Each scenario seeds the store, runs one scheduled or
 * manual tick with a scripted evaluator, action executor and owner-chat
 * callbacks, and compares every store write, timer, event and callback, in
 * order and as JSON text, so the persisted key order is pinned too.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getLogger, setLogger, type Logger } from '@plusplusoneplusplus/coc-core';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';

import { TriggerStore } from '../../../src/server/triggers/trigger-store';
import { TriggerManager, type TriggerManagerDeps } from '../../../src/server/triggers/trigger-manager';
import type { BackgroundScheduler } from '../../../src/server/schedule/background-scheduler';
import type { Trigger } from '../../../src/server/triggers/trigger-types';

/* eslint-disable @typescript-eslint/no-explicit-any */
const scenarios: any[] = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'trigger-manager-golden.json'), 'utf8'));

const BASE = Date.parse('2026-01-01T00:00:00.000Z');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const maskUuids = (text: string) =>
    text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');

function mutate(store: TriggerStore, id: string, mutation: string | null): void {
    if (!mutation) return;
    const stored = store.getById(id);
    if (!stored) return;
    if (mutation === 'delete') {
        store.delete(id);
        return;
    }
    if (mutation === 'revision') stored.revision += 1;
    if (mutation === 'lastTickAt') stored.lastTickAt = '2025-12-31T23:59:30.000Z';
    if (mutation === 'status') stored.status = 'paused';
    if (mutation === 'inFlight') stored.inFlight = true;
    store.update(stored);
}

async function replay(scenario: any): Promise<{ log: any[]; error: string | null }> {
    const log: any[] = [];
    const db = new NativeDatabase(':memory:');
    const store = new TriggerStore(db);
    const seed: Trigger[] = scenario.seed.map((text: string) => JSON.parse(text));
    for (const t of seed) store.insert(clone(t));
    const record = (op: string, extra: Record<string, unknown>) => log.push({ op, ...extra });
    for (const name of ['update', 'insert'] as const) {
        const original = store[name].bind(store);
        store[name] = (t: Trigger) => { record(name, { trigger: JSON.stringify(t) }); original(t); };
    }
    const originalDelete = store.delete.bind(store);
    store.delete = (id: string) => { record('delete', { id }); return originalDelete(id); };
    const scheduler = {
        now: () => BASE,
        register: (spec: any) => record('arm', { id: spec.id, after: spec.when.after }),
        cancel: (id: string) => record('cancel', { id }),
        cancelPrefix: (prefix: string) => record('cancelPrefix', { prefix }),
        has: () => false,
    } as unknown as BackgroundScheduler;
    const answer = async (kind: string, value: unknown) => {
        if (value === 'throw') throw new Error(`${kind} failed`);
        return value;
    };
    const { outcome, deps: scripted } = scenario;
    const triggerId = seed[0].id;
    const deps: TriggerManagerDeps = {
        store,
        scheduler,
        resolveEvaluator: event => (scripted.noEvaluator ? undefined : {
            evaluate: async (t, options) => {
                record('evaluate', { id: t.id, manualCi: !!options?.manualCi });
                mutate(store, t.id, scenario.mutation);
                if (outcome === 'throw') throw new Error('evaluator boom');
                return clone(outcome ?? { fire: false, event });
            },
        }),
        actionExecutor: {
            execute: async (t, _action, prompt, prAutoFix) => {
                record('execute', { trigger: JSON.stringify(t), prompt, prAutoFix: prAutoFix ?? null });
                if (scripted.execute === 'throw') throw new Error('No permission');
            },
        },
        emit: event => record('emit', { type: event.type, trigger: JSON.stringify(event.trigger) }),
        now: () => BASE,
    };
    if (scripted.notify !== null) {
        deps.notify = async (_t, receipt, text) => { record('notify', { receipt, text }); return answer('notify', scripted.notify) as Promise<boolean>; };
    }
    if (scripted.steer !== null) {
        deps.steer = async (_t, receipt, text) => { record('steer', { receipt, text }); return answer('steer', scripted.steer) as Promise<boolean>; };
    }
    if (scripted.onPrSettled !== null) {
        deps.onPrSettled = async (t, settled) => { record('settled', { id: t.id, settled }); await answer('onPrSettled', scripted.onPrSettled); };
    }
    const manager = new TriggerManager(deps);
    let error: string | null = null;
    try {
        if (scenario.manualCi) await manager.repairNow(triggerId);
        else await (manager as any).onTick(triggerId);
    } catch (err) {
        error = (err as Error).message;
    }
    db.close();
    return { log: JSON.parse(maskUuids(JSON.stringify(log))), error };
}

describe('TriggerManager ticks (golden replay)', () => {
    let saved: Logger;
    beforeAll(() => {
        saved = getLogger();
        setLogger({ debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger);
    });
    afterAll(() => setLogger(saved));

    it('replays every recorded tick', async () => {
        expect(scenarios.length).toBeGreaterThan(500);
        for (const [index, scenario] of scenarios.entries()) {
            const actual = await replay(scenario);
            expect(actual, `scenario ${index}`).toEqual({ log: scenario.log, error: scenario.error });
        }
    });
});
