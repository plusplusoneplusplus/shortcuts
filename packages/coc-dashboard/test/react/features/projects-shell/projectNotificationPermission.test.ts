import { afterEach, describe, expect, it, vi } from 'vitest';
const { watch, desktop } = vi.hoisted(() => ({ watch: vi.fn(), desktop: { current: false } }));
vi.mock('../../../../src/react/api/pageWatch', () => ({ watchPageEvents: watch }));
vi.mock('../../../../src/react/hooks/ui/useDesktopShell', () => ({ isDesktopShell: () => desktop.current }));
import { startProjectNotifications } from '../../../../src/react/features/projects-shell/projectNotifications';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); watch.mockReset(); desktop.current = false; });

describe('notification permission lifecycle', () => {
    it('does not watch without permission, starts on grant, and stops on revoke', async () => {
        let permission = 'default';
        vi.stubGlobal('Notification', { get permission() { return permission; } });
        const signals: AbortSignal[] = [];
        watch.mockImplementation((_target, _subscription, signal) => (async function* () {
            signals.push(signal);
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        })());
        const stop = startProjectNotifications();
        try {
            expect(watch).not.toHaveBeenCalled();
            permission = 'granted';
            window.dispatchEvent(new Event('coc-notification-permission'));
            await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
            permission = 'denied';
            window.dispatchEvent(new Event('focus'));
            expect(signals[0].aborted).toBe(true);
        } finally { stop(); }
    });

    it('never watches in the desktop app even when permission is granted', () => {
        vi.stubGlobal('Notification', { permission: 'granted' });
        desktop.current = true;
        const stop = startProjectNotifications();
        expect(watch).not.toHaveBeenCalled();
        stop();
    });

    it('uses the same browser notification tag for a handoff duplicate', async () => {
        const shown = vi.fn();
        vi.stubGlobal('Notification', class {
            static permission = 'granted';
            constructor(title: string, options: NotificationOptions) { shown(title, options); }
        });
        const value = { projectId: 'p', chatId: 'c', kind: 'finished', title: 'Done', body: 'Done',
            at: { seconds: 123n, nanos: 0 } };
        const stop = startProjectNotifications({
            isAway: () => true,
            watch: () => (async function* () {
                yield { event: { case: 'notification', value } };
                yield { event: { case: 'notification', value } };
                await new Promise(() => {});
            })(),
        });
        try {
            await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(2));
            expect(shown.mock.calls[0][1].tag).toBe(shown.mock.calls[1][1].tag);
        } finally { stop(); }
    });
});
