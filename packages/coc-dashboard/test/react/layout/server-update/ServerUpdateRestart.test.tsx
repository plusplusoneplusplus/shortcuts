import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerUpdateBanner } from '../../../../src/react/layout/server-update/ServerUpdateBanner';
import { useServerUpdateNotice, VISIBLE_CHECK_MIN_MS } from '../../../../src/react/layout/server-update/useServerUpdateNotice';
import { getSpaCocClient, resetSpaCocClientForTests } from '../../../../src/react/api/cocClient';
import { createRpcClient, rpcTargetOf } from '../../../../src/react/api/rpc';
import { ServerService } from '@plusplusoneplusplus/coc-api';

let notice: ReturnType<typeof useServerUpdateNotice>;

function Harness() {
    notice = useServerUpdateNotice();
    return <ServerUpdateBanner visible={notice.visible} onReload={notice.reload} onDismiss={notice.dismiss} />;
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetSpaCocClientForTests();
});

describe('update notice across a server restart', () => {
    it('does not stay blocked behind a stalled pre-restart check', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.stubGlobal('__DASHBOARD_CONFIG__', { apiBasePath: '/api', buildId: 'a274374a0af4a47e' });
        let stalled = true;
        const fetch = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
            if (stalled) return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            });
            return new Response(JSON.stringify({ server: { dashboardBuild: 'ca703f73b1d7f692' } }), { headers: { 'content-type': 'application/json' } });
        });
        vi.stubGlobal('fetch', fetch);
        render(<Harness />);
        void notice.check();
        stalled = false;
        await act(async () => { await vi.advanceTimersByTimeAsync(VISIBLE_CHECK_MIN_MS + 1); });
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
        await act(async () => {
            await createRpcClient(ServerService, rpcTargetOf(getSpaCocClient())).getServer({ readMask: { paths: ['version', 'commit'] } });
            document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(screen.getByTestId('server-update-banner')).toBeTruthy();
    });

    it('shows the changed build after a failed restart check and a successful visibility check', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.stubGlobal('__DASHBOARD_CONFIG__', { apiBasePath: '/api', buildId: 'a274374a0af4a47e' });
        const json = (build: string) => new Response(JSON.stringify({ server: { dashboardBuild: build } }), { headers: { 'content-type': 'application/json' } });
        let response = json('a274374a0af4a47e');
        const fetch = vi.fn(async () => response.clone());
        vi.stubGlobal('fetch', fetch);
        render(<Harness />);
        await act(() => notice.check());
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
        response = new Response('Bad Gateway', { status: 502 });
        vi.setSystemTime(Date.now() + VISIBLE_CHECK_MIN_MS + 1);
        await act(() => notice.check());
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
        response = json('ca703f73b1d7f692');
        vi.setSystemTime(Date.now() + VISIBLE_CHECK_MIN_MS + 1);
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
        expect(fetch).toHaveBeenCalledTimes(3);
        await waitFor(() => expect(screen.getByTestId('server-update-banner')).toBeTruthy());
    });
});
