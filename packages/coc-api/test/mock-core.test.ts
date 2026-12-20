import { describe, expect, it } from 'vitest';
import { nativeMockCore } from '../src/mock/server';
import { mockPage, typescriptMockCore, type MockFollowUpFacts } from '../src/mock/mock-core';

function rng(seed: number): () => number {
    let s = seed;
    return () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
}

describe('mock API core', () => {
    it('runs on coc-native in Node, matching the TypeScript reference', async () => {
        const core = await nativeMockCore();
        expect(core).not.toBe(typescriptMockCore);
        const next = rng(5);
        const keys = ['a', 'b', 'c', 'd'];
        const names: (keyof MockFollowUpFacts)[] = [
            'hasQueue', 'compactionPending', 'taskExists', 'taskRunning', 'taskQueued', 'processLive', 'changesMode',
            'browserDemo', 'canSteer', 'immediate', 'plainWhileIdle', 'review', 'waitingInput',
        ];
        for (let n = 0; n < 500; n++) {
            const order = keys.filter(() => next() < 0.7);
            const id = keys[Math.floor(next() * keys.length)];
            expect(core.moveProjectToFront(order, id)).toEqual(typescriptMockCore.moveProjectToFront(order, id));
            const place = Math.floor(next() * 6);
            expect(core.moveProjectToPlace(order, id, place)).toEqual(typescriptMockCore.moveProjectToPlace(order, id, place));
            const facts = Object.fromEntries(names.map(k => [k, next() < 0.5])) as unknown as MockFollowUpFacts;
            expect(core.routeFollowUp(facts)).toBe(typescriptMockCore.routeFollowUp(facts));
            const active = Array.from({ length: Math.floor(next() * 4) }, () => keys.filter(() => next() < 0.5));
            const requested = keys.filter(() => next() < 0.5);
            const limits = requested.map(() => Math.floor(next() * 3));
            const max = Math.floor(next() * 5);
            expect(core.sandboxAdmission(active, max, requested, limits)).toEqual(typescriptMockCore.sandboxAdmission(active, max, requested, limits));
            const total = Math.floor(next() * 12);
            const offset = Math.floor(next() * 15);
            const size = Math.floor(next() * 5);
            expect(core.pageWindow(total, offset, size)).toEqual(typescriptMockCore.pageWindow(total, offset, size));
        }
        for (const token of ['', '0', '42', '999999999999999', '1000000000000000', '-1', '1x', ' 1', '1.5', '+2', '1e3']) {
            expect(core.pageOffset(token) ?? undefined).toBe(typescriptMockCore.pageOffset(token));
        }
    });

    it('pages through a list exactly once and refuses bad tokens', async () => {
        const core = await nativeMockCore();
        const items = Array.from({ length: 11 }, (_, i) => i);
        const seen: number[] = [];
        let token = '';
        do {
            const page = mockPage(core, items, token, 4);
            seen.push(...page.items);
            token = page.next;
        } while (token);
        expect(seen).toEqual(items);
        expect(() => mockPage(core, items, '-3', 4)).toThrow(/bad page_token/);
    });
});
