import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSentinelNextStepsEnabled } from '../../../../src/server/spa/client/react/hooks/feature-flags/useSentinelNextStepsEnabled';

afterEach(() => { vi.unstubAllGlobals(); });

describe('Sentinel next-step owner gate', () => {
    it('is always on for local chats', () => {
        const { result } = renderHook(() => useSentinelNextStepsEnabled());
        expect(result.current).toBe(true);
    });

    it('keeps remote gates isolated and discards obsolete owner responses', async () => {
        let answerA!: (value: unknown) => void;
        const fetch = vi.fn().mockImplementationOnce(() => new Promise(resolve => { answerA = resolve; }))
            .mockResolvedValueOnce({ ok: true, json: async () => ({ features: { sentinelNextStepsEnabled: true } }) });
        vi.stubGlobal('fetch', fetch);
        const { result, rerender } = renderHook(({ url }) => useSentinelNextStepsEnabled(url), { initialProps: { url: 'https://a.example' } });
        expect(result.current).toBe(false);
        rerender({ url: 'https://b.example' });
        expect(result.current).toBe(false);
        await waitFor(() => expect(result.current).toBe(true));
        await act(async () => answerA({ ok: true, json: async () => ({ features: { sentinelNextStepsEnabled: false } }) }));
        expect(result.current).toBe(true);
        expect(fetch.mock.calls.map(call => call[0])).toEqual(['https://a.example/api/config/runtime', 'https://b.example/api/config/runtime']);
    });

    it.each(['missing', 'unavailable'])('keeps %s remote owners off', async failure => {
        const fetch = vi.fn();
        if (failure === 'missing') fetch.mockResolvedValue({ ok: true, json: async () => ({ features: {} }) });
        else fetch.mockRejectedValue(new Error('offline'));
        vi.stubGlobal('fetch', fetch);
        const { result } = renderHook(() => useSentinelNextStepsEnabled('https://owner.example'));
        await act(async () => { await Promise.resolve(); });
        expect(result.current).toBe(false);
    });
});
