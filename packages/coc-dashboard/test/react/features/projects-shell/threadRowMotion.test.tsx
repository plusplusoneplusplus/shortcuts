/**
 * Tests for the Threads list's state-change motion: which rows count as
 * changed, the colors they flash, and that ThreadList animates only a real
 * state change (not first load or search) and nothing under reduced motion.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { ThreadList, type ThreadItem } from '../../../../src/react/features/projects-shell/ThreadList';
import { changedRowIds, rowMotionColor, rowStateKey } from '../../../../src/react/features/projects-shell/threadRowMotion';

const base: ThreadItem[] = [
    { id: 'a', title: 'Fix export', subtitle: '', state: 'working', activityAt: '2026-12-15T05:00:00Z' },
    { id: 'b', title: 'Speed up', subtitle: '', state: 'needs-you', activityAt: '2026-12-15T04:00:00Z' },
];

describe('changedRowIds', () => {
    it('reports rows whose state key changed, never on first render or for new rows', () => {
        const prev = new Map([['a', 'working'], ['b', 'waiting']]);
        expect(changedRowIds(null, prev)).toEqual([]);
        expect(changedRowIds(prev, new Map([['a', 'review'], ['b', 'waiting'], ['c', 'working']]))).toEqual(['a']);
    });

    it('keys on stage, failure, host state and open PRs, not on subtitle or time', () => {
        const row = base[0];
        expect(rowStateKey({ ...row, activityAt: '2026-12-15T05:01:00Z' })).toBe(rowStateKey(row));
        expect(rowStateKey({ ...row, state: 'needs-you' })).not.toBe(rowStateKey(row));
        expect(rowStateKey({ ...row, hostState: 'offline' })).not.toBe(rowStateKey(row));
        const done: ThreadItem = { ...row, state: 'done', pullRequests: [{ name: 'r', url: 'https://github.com/o/r/pull/1', state: 'open' }] };
        expect(rowStateKey({ ...done, pullRequests: [{ name: 'r', url: 'https://github.com/o/r/pull/1', state: 'merged' }] })).not.toBe(rowStateKey(done));
    });

    it('colors match the stage dot', () => {
        expect(rowMotionColor({ state: 'needs-you' })).toBe('194,65,12');
        expect(rowMotionColor({ state: 'working' })).toBe('91,75,219');
        expect(rowMotionColor({ state: 'failed' })).toBe('220,38,38');
        expect(rowMotionColor({ state: 'limited' })).toBe('212,160,23');
        expect(rowMotionColor({ state: 'working', hostState: 'offline' })).toBe('241,76,76');
    });
});

describe('ThreadList state-change motion', () => {
    let animate: ReturnType<typeof vi.fn>;
    let reduced = false;
    const original = (Element.prototype as { animate?: unknown }).animate;
    const originalMatch = window.matchMedia;

    beforeEach(() => {
        animate = vi.fn();
        (Element.prototype as { animate?: unknown }).animate = animate;
        reduced = false;
        window.matchMedia = ((q: string) => ({ matches: reduced && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    });
    afterEach(() => {
        (Element.prototype as { animate?: unknown }).animate = original;
        window.matchMedia = originalMatch;
    });

    const keyframes = () => animate.mock.calls.map(c => JSON.stringify(c[0]));

    it('does nothing on first load or when searching', () => {
        render(<ThreadList items={base} taskId={null} actions={{ onOpen: vi.fn() }} />);
        fireEvent.change(screen.getByTestId('projects-panel-search'), { target: { value: 'fix' } });
        expect(animate).not.toHaveBeenCalled();
    });

    it('flashes the row and pings the dot in the new stage color when a thread changes state', () => {
        const { rerender } = render(<ThreadList items={base} taskId={null} actions={{ onOpen: vi.fn() }} />);
        rerender(<ThreadList items={[{ ...base[0], state: 'needs-you' }, base[1]]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(keyframes().some(k => k.includes('backgroundColor') && k.includes('194,65,12'))).toBe(true);
        expect(keyframes().some(k => k.includes('boxShadow') && k.includes('194,65,12'))).toBe(true);
    });

    it('does not animate a subtitle-only update', () => {
        const { rerender } = render(<ThreadList items={base} taskId={null} actions={{ onOpen: vi.fn() }} />);
        rerender(<ThreadList items={[{ ...base[0], subtitle: 'Reading files' }, base[1]]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(animate).not.toHaveBeenCalled();
    });

    it('does not animate under prefers-reduced-motion', () => {
        reduced = true;
        const { rerender } = render(<ThreadList items={base} taskId={null} actions={{ onOpen: vi.fn() }} />);
        rerender(<ThreadList items={[{ ...base[0], state: 'done' }, base[1]]} taskId={null} actions={{ onOpen: vi.fn() }} />);
        expect(animate).not.toHaveBeenCalled();
    });
});
