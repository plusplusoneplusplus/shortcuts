/**
 * The reload notice end to end in the browser: page build id from the
 * bootstrap config, server build id from ServerService.GetServer, banner actions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

/** `health.get` answers GetServer's `server` (or rejects). */
const health = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('../../../../src/react/api/cocClient', async () => {
    const { rpcFetch } = await import('../../../helpers/rpc-fetch');
    const fetch = rpcFetch({ 'ServerService/GetServer': async () => ({ server: await health.get() }) });
    return { getSpaCocClient: () => ({ options: { baseUrl: '', apiBasePath: '/api', fetch } }) };
});

import { ServerUpdateBanner } from '../../../../src/react/layout/server-update/ServerUpdateBanner';
import { useServerUpdateNotice, VISIBLE_CHECK_MIN_MS } from '../../../../src/react/layout/server-update/useServerUpdateNotice';
import { Dialog } from '../../../../src/react/ui/Dialog';

let notice: ReturnType<typeof useServerUpdateNotice>;

function Harness() {
    notice = useServerUpdateNotice();
    return <ServerUpdateBanner visible={notice.visible} onReload={notice.reload} onDismiss={notice.dismiss} />;
}

const originalLocation = window.location;
const reload = vi.fn();

function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
}

describe('ServerUpdateBanner with useServerUpdateNotice', () => {
    beforeEach(() => {
        (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws', buildId: 'page-build' };
        health.get.mockReset();
        reload.mockReset();
        Object.defineProperty(window, 'location', { value: { ...originalLocation, reload }, configurable: true });
    });

    afterEach(() => {
        Object.defineProperty(window, 'location', { value: originalLocation, configurable: true });
        delete (window as any).__DASHBOARD_CONFIG__;
        vi.useRealTimers();
    });

    it('stays hidden when the restarted server serves the same build', async () => {
        health.get.mockResolvedValue({ dashboardBuild: 'page-build' });
        render(<Harness />);
        await act(() => notice.check());
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
    });

    it('stays hidden when the health read fails', async () => {
        health.get.mockRejectedValue(new Error('HTTP 404'));
        render(<Harness />);
        await act(() => notice.check());
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
    });

    it('offers a reload for a changed build and never reloads on its own', async () => {
        health.get.mockResolvedValue({ dashboardBuild: 'server-build' });
        render(<Harness />);
        await act(() => notice.check());
        expect(screen.getByTestId('server-update-banner').textContent).toContain('CoC was updated');
        expect(reload).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('server-update-reload'));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('keeps the banner above the shared dialog backdrop on mobile and desktop', () => {
        render(
            <>
                <ServerUpdateBanner visible onReload={vi.fn()} onDismiss={vi.fn()} />
                <Dialog open onClose={vi.fn()} title="Search CoC" trapFocus>Search</Dialog>
            </>,
        );
        const banner = screen.getByTestId('server-update-banner');
        const overlay = screen.getByTestId('dialog-overlay');
        const zIndex = (element: HTMLElement) => Number(element.className.match(/(?:^|\s)z-\[(\d+)\]/)?.[1]);
        expect(zIndex(banner)).toBeGreaterThan(zIndex(overlay));
        expect(banner.className).toContain('fixed');
        expect(banner.className).toContain('md:relative');
        expect(banner.className).not.toMatch(/\bmd:z-/);
    });

    it('hides on Later and does not come back for the same build', async () => {
        health.get.mockResolvedValue({ dashboardBuild: 'server-build' });
        render(<Harness />);
        await act(() => notice.check());
        fireEvent.click(screen.getByTestId('server-update-dismiss'));
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
        await act(() => notice.check());
        expect(screen.queryByTestId('server-update-banner')).toBeNull();
        expect(reload).not.toHaveBeenCalled();
    });

    it('rechecks when the tab becomes visible, at most once a minute', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        health.get.mockResolvedValue({ dashboardBuild: 'page-build' });
        render(<Harness />);
        await act(() => notice.check());
        expect(health.get).toHaveBeenCalledTimes(1);

        await act(async () => { setVisibility('visible'); });
        expect(health.get).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + VISIBLE_CHECK_MIN_MS + 1);
        health.get.mockResolvedValue({ dashboardBuild: 'server-build' });
        await act(async () => { setVisibility('hidden'); });
        expect(health.get).toHaveBeenCalledTimes(1);
        await act(async () => { setVisibility('visible'); });
        expect(health.get).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId('server-update-banner')).toBeTruthy();
    });
});
