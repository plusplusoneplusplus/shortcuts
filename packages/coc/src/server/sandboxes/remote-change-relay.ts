/**
 * Relays remote servers' chat changes into this server's change feed as the
 * `sandboxes` topic, so dashboards re-read project sandbox threads (which
 * live on those remotes) when something changed there instead of polling.
 *
 * One EventService.Watch `changes` stream per registered remote with a URL.
 * A background job (`remote-changes:relay`, every {@link RELAY_RECONCILE_MS})
 * follows the remote server list and signals once per run for each remote too
 * old for the `changes` target; a dropped stream reconnects with backoff.
 */

import { createCocClient, createCocTransport, EventService, type ChangeFeed } from '@plusplusoneplusplus/coc-api';
import type { BackgroundScheduler } from '../schedule/background-scheduler';

/**
 * How often the relay re-reads the remote server list (which also keeps the
 * remotes' background health probes running, so status changes reach
 * dashboards as `servers` signals), and signals for remotes without change signals.
 */
export const RELAY_RECONCILE_MS = 15_000;
/** First reconnect delay; doubles up to a minute. */
export const RELAY_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

/** Codes a remote without the `changes` target ends the subscription with. */
const UNSUPPORTED = new Set(['unimplemented', 'invalid_argument']);

export interface RemoteChangeRelayOptions {
    /** Registered remotes; those without an effective URL are skipped. */
    servers: () => ReadonlyArray<{ id: string; effectiveUrl?: string }>;
    feed: Pick<ChangeFeed, 'notify'>;
    /** Runs the reconcile job; see `schedule/background-scheduler.ts`. */
    scheduler: Pick<BackgroundScheduler, 'register' | 'cancel'>;
    fetch?: typeof fetch;
    reconcileMs?: number;
    retryMs?: number;
}

interface Link {
    url: string;
    /** The remote has no `changes` target: the reconcile job signals for it. */
    unsupported: boolean;
    stop: () => void;
}

const JOB_ID = 'remote-changes:relay';

export class RemoteChangeRelay {
    private readonly links = new Map<string, Link>();
    private started = false;

    constructor(private readonly options: RemoteChangeRelayOptions) {}

    start(): void {
        if (this.started) return;
        this.started = true;
        this.reconcile();
        this.options.scheduler.register({ id: JOB_ID, when: { every: this.options.reconcileMs ?? RELAY_RECONCILE_MS }, run: () => this.reconcile() });
    }

    stop(): void {
        this.started = false;
        this.options.scheduler.cancel(JOB_ID);
        for (const link of this.links.values()) link.stop();
        this.links.clear();
    }

    /** Remote ids with a relay running (tests). */
    relayed(): string[] {
        return [...this.links.keys()];
    }

    /** Follow the current remote list; signal for remotes without change signals. */
    reconcile(): void {
        if (!this.started) return;
        if ([...this.links.values()].some(link => link.unsupported)) this.options.feed.notify('sandboxes');
        let servers: ReadonlyArray<{ id: string; effectiveUrl?: string }>;
        try {
            servers = this.options.servers();
        } catch {
            return;
        }
        const wanted = new Map(servers.filter(s => s.effectiveUrl).map(s => [s.id, s.effectiveUrl!] as const));
        for (const [id, link] of this.links) {
            if (wanted.get(id) === link.url) continue;
            link.stop();
            this.links.delete(id);
        }
        for (const [id, url] of wanted) {
            if (!this.links.has(id)) this.links.set(id, this.follow(url));
        }
    }

    private follow(url: string): Link {
        const { feed } = this.options;
        const events = createCocClient(EventService, createCocTransport({ baseUrl: url, fetch: this.options.fetch }));
        let stopped = false;
        let abort: AbortController | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        let retryMs = this.options.retryMs ?? RELAY_RETRY_MS;
        const connect = () => {
            if (stopped) return;
            abort = new AbortController();
            const signal = abort.signal;
            void (async () => {
                let unsupported = false;
                try {
                    const stream = events.watch({ subscriptions: [{ id: 'changes', target: { case: 'changes', value: { topics: ['chats'] } } }] }, { signal });
                    for await (const res of stream) {
                        if (stopped) return;
                        const event = res.event;
                        if (event.case === 'synced') {
                            retryMs = this.options.retryMs ?? RELAY_RETRY_MS;
                            // Changes made while disconnected were missed: re-read once.
                            feed.notify('sandboxes');
                        } else if (event.case === 'changed') {
                            feed.notify('sandboxes');
                        } else if (event.case === 'ended') {
                            unsupported = UNSUPPORTED.has(event.value.code);
                            break;
                        }
                    }
                } catch {
                    if (stopped) return;
                }
                if (stopped) return;
                if (unsupported) {
                    link.unsupported = true;
                    return;
                }
                retry = setTimeout(connect, retryMs);
                retry.unref?.();
                retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
            })();
        };
        const link: Link = {
            url,
            unsupported: false,
            stop: () => {
                stopped = true;
                abort?.abort();
                clearTimeout(retry);
            },
        };
        connect();
        return link;
    }
}
