/**
 * Motion for the Threads list when a thread changes state, like the Claude
 * app: the row slides to its new group while its neighbours and the group
 * headers close up or make room (FLIP), the stage dot pings once in its new
 * color, and the row flashes a faint tint of that color.
 *
 * Only a real state change animates. First load, search, regrouping, "Show
 * more" and new threads appear in place. With prefers-reduced-motion nothing
 * moves; the dot just changes color.
 */

import { useCallback, useLayoutEffect, useRef } from 'react';
import { itemStage, type ThreadStage } from './projectsModel';
import type { ThreadItem } from './ThreadList';

/** What the row's dot and group depend on: a change to it is a state change. */
export function rowStateKey(item: Pick<ThreadItem, 'state' | 'resolved' | 'activityAt' | 'resolution' | 'hostState' | 'pullRequests'>): string {
    return `${itemStage(item)}|${item.state === 'failed' ? 'failed' : ''}|${item.hostState ?? ''}|${hasReviewablePr(item) ? 'pr' : ''}`;
}

function hasReviewablePr(item: Pick<ThreadItem, 'pullRequests'>): boolean {
    return (item.pullRequests ?? []).some(pr => pr.state !== 'merged' && pr.state !== 'closed');
}

/** Ids whose state key differs from the last render's; none on first render or for new threads. */
export function changedRowIds(prev: ReadonlyMap<string, string> | null, next: ReadonlyMap<string, string>): string[] {
    if (!prev) return [];
    const changed: string[] = [];
    for (const [id, key] of next) {
        const before = prev.get(id);
        if (before !== undefined && before !== key) changed.push(id);
    }
    return changed;
}

/** The dot's color for a row, as r,g,b, for the ping and the flash. */
export function rowMotionColor(item: Pick<ThreadItem, 'state' | 'resolved' | 'activityAt' | 'resolution' | 'hostState'>): string {
    if (item.state === 'failed') return '220,38,38';
    const stage: ThreadStage = itemStage(item);
    if (stage === 'working' && item.hostState === 'offline') return '241,76,76';
    if (stage === 'working' && item.hostState) return '229,169,43';
    return STAGE_RGB[stage];
}

const STAGE_RGB: Record<ThreadStage, string> = {
    review: '22,163,74',
    failed: '220,38,38',
    waiting: '194,65,12',
    limited: '212,160,23',
    working: '91,75,219',
    residual: '91,75,219',
    idle: '163,163,163',
    stopped: '163,163,163',
    resolved: '163,163,163',
};

export const MOVE_MS = 320;
export const PING_MS = 650;
export const FLASH_MS = 1500;
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

function prefersReducedMotion(): boolean {
    try { return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

type Part = 'row' | 'dot' | 'header';

/**
 * Register rows (`ref={motion.ref('row', id)}`), their dot wrappers
 * (`'dot'`) and group headers (`'header', label`); the hook animates them
 * after a render in which some row's state changed. Rows and headers must
 * share one positioned offsetParent (the list's scroller), so their
 * offsetTop values compare and ignore scrolling and in-flight transforms.
 */
export function useThreadRowMotion(items: readonly ThreadItem[]): { ref: (part: Part, key: string) => (el: HTMLElement | null) => void } {
    const els = useRef(new Map<string, HTMLElement>());
    const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());
    const tops = useRef(new Map<string, number>());
    const keys = useRef<Map<string, string> | null>(null);

    const ref = useCallback((part: Part, key: string) => {
        const k = `${part}:${key}`;
        let cb = refs.current.get(k);
        if (!cb) {
            cb = (el: HTMLElement | null) => { if (el) els.current.set(k, el); else els.current.delete(k); };
            refs.current.set(k, cb);
        }
        return cb;
    }, []);

    useLayoutEffect(() => {
        const next = new Map(items.map(i => [i.id, rowStateKey(i)]));
        const changed = changedRowIds(keys.current, next);
        keys.current = next;
        const now = new Map<string, number>();
        for (const [k, el] of els.current) if (k.startsWith('row:') || k.startsWith('header:')) now.set(k, el.offsetTop);
        const before = tops.current;
        tops.current = now;
        if (changed.length === 0 || prefersReducedMotion()) return;

        for (const [k, top] of now) {
            const old = before.get(k);
            const el = els.current.get(k);
            if (old === undefined || !el || Math.abs(old - top) < 1 || typeof el.animate !== 'function') continue;
            el.animate([{ transform: `translateY(${old - top}px)` }, { transform: 'translateY(0)' }], { duration: MOVE_MS, easing: EASE });
        }
        const byId = new Map(items.map(i => [i.id, i]));
        for (const id of changed) {
            const item = byId.get(id);
            if (!item) continue;
            const rgb = rowMotionColor(item);
            const row = els.current.get(`row:${id}`);
            if (row && typeof row.animate === 'function') {
                row.animate([{ backgroundColor: `rgba(${rgb},0.16)` }, { backgroundColor: `rgba(${rgb},0)` }], { duration: FLASH_MS, easing: 'ease-out' });
            }
            const dot = els.current.get(`dot:${id}`)?.firstElementChild as HTMLElement | null | undefined;
            if (dot && typeof dot.animate === 'function') {
                dot.animate([{ boxShadow: `0 0 0 0 rgba(${rgb},0.55)` }, { boxShadow: `0 0 0 9px rgba(${rgb},0)` }], { duration: PING_MS, easing: 'ease-out' });
            }
        }
    });

    return { ref };
}

