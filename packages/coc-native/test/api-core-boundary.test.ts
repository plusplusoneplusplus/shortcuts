/**
 * N-API boundary tests for the Verus-proved API core (rust/api-core).
 *
 * Verus proves the moves themselves; what is only testable here is the
 * crossing (id strings to keys and back, negative and huge places) and that
 * the results match the TypeScript the server used before, kept below as the
 * reference (coc-api's project-order.ts, which the browser still uses).
 */

import { describe, expect, it } from 'vitest';

import {
    changedFeedTopics, createChangeScopes, moveProjectToFront, moveProjectToPlace, nativeApiCoreStatus, nextPendingToDrain, routeFollowUp,
    watchStep, type FollowUpFacts,
} from '../src/api-core';

function referencePlace(current: readonly string[], id: string, place: number): string[] {
    if (!current.includes(id)) {return [...current];}
    const rest = current.filter(x => x !== id);
    const at = Math.max(0, Math.min(place, rest.length));
    return [...rest.slice(0, at), id, ...rest.slice(at)];
}

function referenceFront(current: readonly string[], id: string): string[] {
    return [id, ...current.filter(x => x !== id)];
}

/** Small deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

describe('API core capability', () => {
    it('reports the capability as loaded', () => {
        expect(nativeApiCoreStatus().loaded).toBe(true);
    });

    it('moves a project to a place', () => {
        expect(moveProjectToPlace(['a', 'b', 'c', 'd'], 'd', 1)).toEqual(['a', 'd', 'b', 'c']);
        expect(moveProjectToPlace(['a', 'b'], 'a', 99)).toEqual(['b', 'a']);
        expect(moveProjectToPlace(['a', 'b'], 'b', -4)).toEqual(['b', 'a']);
        expect(moveProjectToPlace(['a', 'b'], 'z', 0)).toEqual(['a', 'b']);
        expect(moveProjectToPlace([], 'z', 0)).toEqual([]);
    });

    it('moves a project to the front, adding it when absent', () => {
        expect(moveProjectToFront(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
        expect(moveProjectToFront(['a'], 'z')).toEqual(['z', 'a']);
    });

    it('matches the TypeScript reference on random orders with duplicates', () => {
        const next = rng(7);
        const pool = ['group-a', 'group-b', 'group-c', 'group-d', 'group-é', ''];
        for (let n = 0; n < 2000; n++) {
            const len = Math.floor(next() * 7);
            const current = Array.from({ length: len }, () => pool[Math.floor(next() * pool.length)]);
            const id = pool[Math.floor(next() * pool.length)];
            const place = Math.floor(next() * 10) - 2;
            expect(moveProjectToPlace(current, id, place)).toEqual(referencePlace(current, id, place));
            expect(moveProjectToFront(current, id)).toEqual(referenceFront(current, id));
        }
    });

    it('routes follow-ups across the boundary', () => {
        const idle: FollowUpFacts = {
            hasQueue: true, compactionPending: false, taskExists: false, taskRunning: false, taskQueued: false,
            processLive: false, changesMode: false, browserDemo: false, canSteer: true, immediate: false,
            plainWhileIdle: false, review: false, waitingInput: false,
        };
        expect(routeFollowUp(idle)).toBe('enqueue');
        expect(routeFollowUp({ ...idle, hasQueue: false })).toBe('direct');
        expect(routeFollowUp({ ...idle, taskExists: true, taskRunning: true })).toBe('buffer');
        expect(routeFollowUp({ ...idle, taskExists: true, taskRunning: true, immediate: true })).toBe('steer');
        expect(routeFollowUp({ ...idle, compactionPending: true })).toBe('buffer');
    });

    it('picks the first buffered message that is not obsolete', () => {
        expect(nextPendingToDrain([true, false, false], false)).toBe(1);
        expect(nextPendingToDrain([true], false)).toBeUndefined();
        expect(nextPendingToDrain([false], true)).toBeUndefined();
    });

    it('keeps every signalled workspace and item once, widening to any', () => {
        const next = rng(11);
        const pool = ['w1', 'w2', 'chat-é', 'x'];
        for (let n = 0; n < 300; n++) {
            const scopes = createChangeScopes(3);
            const ref = Array.from({ length: 3 }, () => ({ ws: new Set<string>() as Set<string> | null, ids: new Set<string>() as Set<string> | null }));
            for (let step = 0; step < 12; step++) {
                const topic = Math.floor(next() * 3);
                if (next() < 0.25) {
                    const r = ref[topic];
                    ref[topic] = { ws: new Set(), ids: new Set() };
                    expect(scopes.take(topic)).toEqual({ workspaceIds: r.ws ? [...r.ws] : [], ids: r.ids ? [...r.ids] : [] });
                    continue;
                }
                const ws = next() < 0.2 ? undefined : pool[Math.floor(next() * pool.length)];
                const ids = next() < 0.3 ? undefined : Array.from({ length: Math.floor(next() * 3) }, () => pool[Math.floor(next() * pool.length)]);
                scopes.record(topic, ws, ids);
                const r = ref[topic];
                r.ws = ws === undefined || r.ws === null ? null : r.ws.add(ws);
                r.ids = ids === undefined || ids.length === 0 || r.ids === null ? null : new Set([...r.ids, ...ids]);
            }
        }
    });

    it('lists the topics whose version moved', () => {
        expect(changedFeedTopics([1, 2, 3], [1, 4, 5])).toEqual([1, 2]);
        expect(changedFeedTopics([], [])).toEqual([]);
    });

    it('paces watch reads', () => {
        const base = { now: 1_000, readAt: 900, minIntervalMs: 500, resyncMs: 60_000, idleMs: 15_000, hasFeed: true, moved: true };
        expect(watchStep(base)).toEqual({ kind: 'delay', ms: 400 });
        expect(watchStep({ ...base, now: 1_400 })).toEqual({ kind: 'read' });
        expect(watchStep({ ...base, now: 1_400, moved: false })).toEqual({ kind: 'wait', ms: 15_000 });
        expect(watchStep({ ...base, now: 60_000, moved: false })).toEqual({ kind: 'wait', ms: 900 });
        expect(watchStep({ ...base, now: 60_900, moved: false })).toEqual({ kind: 'read' });
        expect(watchStep({ ...base, now: 1_400, moved: false, hasFeed: false })).toEqual({ kind: 'read' });
    });
});
