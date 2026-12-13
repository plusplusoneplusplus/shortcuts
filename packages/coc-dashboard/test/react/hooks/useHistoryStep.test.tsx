import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HISTORY_STEP_KEY, historyStepsToLeave, useHistoryStep } from '../../../src/react/hooks/ui/useHistoryStep';

describe('useHistoryStep', () => {
    beforeEach(() => { window.history.replaceState(null, '', '#repos/p/project?thread=t-1'); });

    it('adds one same-URL entry while active; Back calls onBack', async () => {
        const onBack = vi.fn();
        const before = window.history.length;
        renderHook(() => useHistoryStep(true, onBack));
        expect(window.history.length).toBe(before + 1);
        expect(window.history.state?.[HISTORY_STEP_KEY]).toBe(true);
        expect(window.location.hash).toBe('#repos/p/project?thread=t-1');
        expect(historyStepsToLeave()).toBe(-2);

        await act(async () => { window.history.back(); });
        await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
        expect(window.location.hash).toBe('#repos/p/project?thread=t-1');
        expect(historyStepsToLeave()).toBe(-1);
    });

    it('closing in the UI drops the entry without calling onBack', async () => {
        const onBack = vi.fn();
        const { rerender } = renderHook(({ active }) => useHistoryStep(active, onBack), { initialProps: { active: true } });
        expect(window.history.state?.[HISTORY_STEP_KEY]).toBe(true);
        rerender({ active: false });
        await waitFor(() => expect(window.history.state?.[HISTORY_STEP_KEY]).toBeUndefined());
        expect(onBack).not.toHaveBeenCalled();
    });

    it('keeps one entry when the surface closes and reopens in one pass', async () => {
        const onBack = vi.fn();
        const { rerender } = renderHook(({ active }) => useHistoryStep(active, onBack), { initialProps: { active: true } });
        rerender({ active: false });
        rerender({ active: true });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        expect(window.history.state?.[HISTORY_STEP_KEY]).toBe(true);
        expect(onBack).not.toHaveBeenCalled();
        // One Back leaves the step: no second entry was stacked under it.
        await act(async () => { window.history.back(); });
        await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
        expect(window.history.state?.[HISTORY_STEP_KEY]).toBeUndefined();
    });

    it('does nothing while inactive', () => {
        const before = window.history.length;
        renderHook(() => useHistoryStep(false, vi.fn()));
        expect(window.history.length).toBe(before);
        expect(historyStepsToLeave()).toBe(-1);
    });
});
