/**
 * `PageCommentStore` asks the store-owner guard before it is usable, so a
 * `comments` store owned by coc-server is never opened in Node. The guard is
 * stubbed here; `store-owner-boundary.test.ts` drives the real one.
 */

import { describe, expect, it, vi } from 'vitest';

const guard = vi.hoisted(() => ({ refuse: false, calls: [] as string[] }));

vi.mock('../src/store-owner', () => ({
    assertNodeMayOpenStore: (id: string) => {
        guard.calls.push(id);
        if (guard.refuse) {throw new Error(`store \`${id}\` is owned by coc-server`);}
    },
}));

import { PageCommentStore } from '../src/comments';

describe('PageCommentStore and the store owner', () => {
    it('opens when Node owns the comments store', () => {
        guard.refuse = false;
        expect(() => new PageCommentStore('/data')).not.toThrow();
        expect(guard.calls).toEqual(['comments']);
    });

    it('refuses to open when coc-server owns it', () => {
        guard.refuse = true;
        expect(() => new PageCommentStore('/data')).toThrow('store `comments` is owned by coc-server');
    });
});
