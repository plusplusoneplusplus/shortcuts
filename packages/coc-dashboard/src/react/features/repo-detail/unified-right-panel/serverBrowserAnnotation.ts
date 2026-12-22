import type { BrowserPinsReport, BrowserStreamServerMessage } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserAnnotationIdentity, BrowserAnnotationNotification, DesktopBrowserAnnotation } from '../../../shared/file-path/browser-annotation';
import type { ServerBrowserConnection } from './serverBrowser';
import { tr } from '../../../../i18n';

/** Commenting on the pages of a server's browser, with the calls of the desktop's own browser. */
export function serverBrowserAnnotation(connection: ServerBrowserConnection): Required<DesktopBrowserAnnotation> {
    const listeners = new Set<(event: BrowserAnnotationNotification) => void>();
    const modes = new Map<string, { identity: BrowserAnnotationIdentity; started(active: boolean): void }>();
    const drawing = new Map<string, { done(report: BrowserPinsReport): void; failed(error: Error): void }>();
    const notify = (event: BrowserAnnotationNotification) => { for (const listener of [...listeners]) listener(event); };

    const receive = (message: Exclude<BrowserStreamServerMessage, { type: 'tabs' }>) => {
        if (message.type === 'pins') {
            const waiting = drawing.get(message.tab);
            drawing.delete(message.tab);
            if (message.report) waiting?.done(message.report);
            else waiting?.failed(new Error(tr('repoDetail.thePageCouldNotShowIts')));
        } else if (message.type === 'annotation') {
            const mode = modes.get(message.requestId);
            if (!mode) return;
            const { event } = message;
            if (event.type === 'started') { mode.started(event.active); if (!event.active) modes.delete(message.requestId); return; }
            if (event.type === 'ended') modes.delete(message.requestId);
            notify({ ...mode.identity, ...event });
        }
    };
    /** The server ends a viewer's modes with its connection. */
    const follow = () => {
        if (connection.getSnapshot().connected) return;
        const ended = [...modes.values()];
        modes.clear();
        for (const { identity, started } of ended) { started(false); notify({ ...identity, type: 'ended', reason: 'unavailable' }); }
        for (const { failed } of drawing.values()) failed(new Error('Disconnected'));
        drawing.clear();
    };
    let stops: (() => void)[] = [];
    const attach = () => { if (!stops.length) stops = [connection.onMessage(receive), connection.subscribe(follow)]; };

    return {
        supported: true,
        start: identity => {
            attach();
            if (!connection.getSnapshot().connected) return Promise.resolve(false);
            return new Promise(resolve => {
                modes.set(identity.requestId, { identity, started: resolve });
                connection.send({ type: 'annotate', tab: identity.viewId, requestId: identity.requestId, action: 'start' });
            });
        },
        stop: async ({ viewId, requestId }) => {
            modes.get(requestId)?.started(false);
            modes.delete(requestId);
            connection.send({ type: 'annotate', tab: viewId, requestId, action: 'stop' });
        },
        remove: async ({ viewId, requestId }, id) => connection.send({ type: 'annotate', tab: viewId, requestId, action: 'remove', id }),
        // The server applies its own setting.
        setEnabled: async () => {},
        showPins: (viewId, _sessionKey, command) => {
            attach();
            drawing.get(viewId)?.failed(new Error('Replaced'));
            return new Promise((done, failed) => {
                if (!connection.getSnapshot().connected) { failed(new Error('Disconnected')); return; }
                drawing.set(viewId, { done, failed });
                connection.send({ type: 'pins', tab: viewId, command });
            });
        },
        onEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
}
