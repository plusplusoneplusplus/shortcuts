/**
 * The decisions the mock server shares with the real one: project order
 * moves, where a chat follow-up goes, the changes subscription's bookkeeping
 * sandbox admission and offset paging. In Node the mock takes them from coc-native, whose
 * `coc-api-core` crate Verus proves (see `nativeMockCore` in `server.ts`); the
 * TypeScript reference below is for callers that pass it explicitly.
 */

import { Code, ConnectError } from '@connectrpc/connect';

import { typescriptChangeCursor, type ChangeCursor } from '../change-feed';
import { moveProjectToFront, moveProjectToPlace } from '../project-order';

/** What the mock knows when a message is sent to a chat. */
export interface MockFollowUpFacts {
    hasQueue: boolean;
    compactionPending: boolean;
    taskExists: boolean;
    taskRunning: boolean;
    taskQueued: boolean;
    processLive: boolean;
    changesMode: boolean;
    browserDemo: boolean;
    canSteer: boolean;
    immediate: boolean;
    plainWhileIdle: boolean;
    review: boolean;
    waitingInput: boolean;
}

export type MockFollowUpRoute = 'direct' | 'buffer' | 'steer' | 'enqueue';

export type MockSandboxAdmission = { kind: 'admit' } | { kind: 'server-full' } | { kind: 'repo-full'; index: number };

/** One page of an offset-paged list: `[start, end)` and the next page's token ('' on the last). */
export interface MockPageWindow {
    start: number;
    end: number;
    nextPageToken: string;
}

export interface MockApiCore {
    moveProjectToFront(current: readonly string[], id: string): string[];
    moveProjectToPlace(current: readonly string[], id: string, place: number): string[];
    routeFollowUp(facts: MockFollowUpFacts): MockFollowUpRoute;
    changeCursor: ChangeCursor;
    sandboxAdmission(active: readonly (readonly string[])[], maxTotal: number, requested: readonly string[], limits: readonly number[]): MockSandboxAdmission;
    /** The offset a page token names: 0 when empty, the number for 1 to 15 digits, undefined otherwise. */
    pageOffset(token: string): number | undefined;
    /** The window of a `total`-item list from `offset` with at most `size` (at least 1) items. */
    pageWindow(total: number, offset: number, size: number): MockPageWindow;
}

/** The TypeScript reference of the same rules. */
export const typescriptMockCore: MockApiCore = {
    moveProjectToFront: (current, id) => moveProjectToFront([...current], id),
    moveProjectToPlace: (current, id, place) => moveProjectToPlace([...current], id, place),
    routeFollowUp(f) {
        if (!f.hasQueue) {return 'direct';}
        if (f.compactionPending) {return 'buffer';}
        const running = f.taskRunning;
        const exists = f.taskExists || f.taskRunning || f.taskQueued;
        if (running && !f.changesMode && !f.browserDemo && f.canSteer && (f.immediate || f.plainWhileIdle)) {return 'steer';}
        if ((exists && (running || f.taskQueued)) || (f.review && f.waitingInput) || (!exists && f.processLive)) {return 'buffer';}
        return 'enqueue';
    },
    changeCursor: typescriptChangeCursor,
    sandboxAdmission(active, maxTotal, requested, limits) {
        if (active.length >= maxTotal) {return { kind: 'server-full' };}
        const index = requested.findIndex((key, i) => active.filter(keys => keys.includes(key)).length >= (limits[i] ?? 0));
        return index >= 0 ? { kind: 'repo-full', index } : { kind: 'admit' };
    },
    pageOffset: token => (/^\d{0,15}$/.test(token) ? Number(token || '0') : undefined),
    pageWindow(total, offset, size) {
        const whole = (n: number) => (Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0);
        const start = Math.min(whole(offset), whole(total));
        const end = Math.min(start + Math.max(1, whole(size)), whole(total));
        return { start, end, nextPageToken: end < whole(total) ? String(end) : '' };
    },
};

/** The page of `items` that `token` names (at most `size` items); a bad token is InvalidArgument, as on the real server. */
export function mockPage<T>(core: MockApiCore, items: readonly T[], token: string, size: number): { items: T[]; next: string } {
    const offset = core.pageOffset(token);
    if (offset === undefined) {throw new ConnectError('bad page_token', Code.InvalidArgument);}
    const w = core.pageWindow(items.length, offset, size);
    return { items: items.slice(w.start, w.end), next: w.nextPageToken };
}
