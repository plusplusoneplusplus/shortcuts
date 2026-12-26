/**
 * The dashboard's `/ws` connections, which `coc-server` owns
 * (`rust/server/src/page_sockets.rs` in coc-native). Here are the relays the
 * rest of this server calls, and the ordered stream that tells coc-server what
 * only this process knows.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { askFront } from '../shared/front-ask';
import { BrowserControlRelay } from './browser-control-relay';
import { DashboardDiscoveryRelay } from './dashboard-discovery-relay';

interface Chat { workspaceId: string; processId: string }

/** One line of `page-updates`. */
type PageUpdate =
    /** The browser settings; the first line, and again after a change. */
    | { policy: object; dataDir: string }
    /** A message for every page, as JSON text. */
    | { all: string }
    /** A chat whose turn has finished. */
    | { finish: Chat }
    /** A deleted chat: the sites allowed for it once are forgotten. */
    | { forget: Chat };

type Channel = Pick<InternalChannelClient, 'call' | 'stream'>;

export class FrontPageSockets {
    readonly browserControl: BrowserControlRelay;
    readonly dashboardDiscovery: DashboardDiscoveryRelay;
    private readonly listeners = new Set<(update: PageUpdate) => void>();

    constructor(readonly dataDir: string, private readonly channel: Channel = internalChannel()) {
        this.browserControl = new BrowserControlRelay(this);
        this.dashboardDiscovery = new DashboardDiscoveryRelay(this);
    }

    /** Lost while coc-server does not listen: it then starts over with every page. */
    tell(update: PageUpdate): void {
        for (const listener of this.listeners) {listener(update);}
    }

    listen(listener: (update: PageUpdate) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    takeovers(chat: Chat): Promise<number> {
        return this.channel.call<number>('page_sockets', 'takeovers', chat);
    }

    /** Has one open window answer a request; stopped with `signal`. */
    ask<T>(op: 'execute' | 'discover', request: object, signal?: AbortSignal): Promise<T> {
        return askFront(this.channel, 'page_sockets', op, request, signal);
    }
}

export function pageSocketsFrontRegistration({ getWsServer }: { getWsServer: () => { readonly frontPages: FrontPageSockets } | undefined }): FrontRegistration {
    return {
        streams: {
            /** The browser settings, then every {@link PageUpdate} in order. */
            'page-updates': (_body, send) => {
                const pages = getWsServer()?.frontPages;
                if (!pages) {return undefined;}
                const stop = pages.listen(send);
                pages.browserControl.syncPolicies();
                return stop;
            },
        },
    };
}
