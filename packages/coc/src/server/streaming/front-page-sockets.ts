/**
 * The dashboard's `/ws` connections when `coc-server` owns them
 * (`COC_STORE_OWNER_PAGE_SOCKETS=server`): the sockets and the two relays run
 * there (`rust/server/src/page_sockets.rs` in coc-native). Here are the relays
 * the rest of this server calls, and the ordered stream that tells coc-server
 * what only this process knows.
 */
import * as path from 'path';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { BrowserCommand, BrowserCommandResult, DashboardChatQuery } from '@plusplusoneplusplus/coc-shared/coc';
import { randomUUID } from 'node:crypto';
import type { FrontRegistration } from '../front-events';
import { createFrontSockets } from '../shared/front-sockets';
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

type Channel = Pick<InternalChannelClient, 'call' | 'stream' | 'upgrade'>;

export class FrontPageSockets {
    readonly sockets;
    readonly browserControl: BrowserControlRelay;
    readonly dashboardDiscovery: DashboardDiscoveryRelay;
    private readonly listeners = new Set<(update: PageUpdate) => void>();

    constructor(readonly dataDir: string, private readonly channel: Channel = internalChannel()) {
        this.sockets = createFrontSockets('page', channel);
        this.browserControl = new FrontBrowserControlRelay(this);
        this.dashboardDiscovery = new FrontDashboardDiscoveryRelay(this);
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
    async ask<T>(op: 'execute' | 'discover', request: object, signal?: AbortSignal): Promise<T> {
        signal?.throwIfAborted();
        let outcome: { answer?: string; error?: string } = {};
        try {
            await this.channel.stream('page_sockets', op, { request: JSON.stringify(request) },
                line => { outcome = line as typeof outcome; }, signal);
        } catch (error) {
            signal?.throwIfAborted();
            throw error;
        }
        if (outcome.answer === undefined) {throw new Error(outcome.error ?? 'coc-server stopped the request');}
        return JSON.parse(outcome.answer) as T;
    }
}

class FrontBrowserControlRelay extends BrowserControlRelay {
    private readonly turnIds = new WeakMap<AbortSignal, string>();

    constructor(private readonly front: FrontPageSockets) { super(); }

    override syncPolicies(): void { this.front.tell({ policy: this.policy(), dataDir: path.resolve(this.front.dataDir) }); }
    override syncNavigationApprovalPolicy(): void { this.syncPolicies(); }
    override finishProcess(workspaceId: string, processId: string): void { this.front.tell({ finish: { workspaceId, processId } }); }
    override forgetConversation(workspaceId: string, processId: string): void { this.front.tell({ forget: { workspaceId, processId } }); }
    override getHumanTakeoverRevision(workspaceId: string, processId: string): Promise<number> {
        return this.front.takeovers({ workspaceId, processId });
    }

    override execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal, controllingTurnId?: string, observedTakeoverRevision?: number, inputAllowed = true): Promise<BrowserCommandResult> {
        // Commands under one abort signal belong to one turn.
        const newTurnId = (signal && this.turnIds.get(signal)) ?? randomUUID();
        if (signal && !controllingTurnId) {this.turnIds.set(signal, newTurnId);}
        return this.front.ask('execute', {
            workspaceId, processId, command, selectedTab, controllingTurnId, newTurnId,
            turnId: controllingTurnId, observedTakeoverRevision, inputAllowed,
        }, signal);
    }
}

class FrontDashboardDiscoveryRelay extends DashboardDiscoveryRelay {
    constructor(private readonly front: FrontPageSockets) { super(); }

    protected override question<T>(workspaceId: string, query: DashboardChatQuery | null | undefined, signal?: AbortSignal): Promise<T> {
        return this.front.ask('discover', { workspaceId, query }, signal);
    }
}

export function pageSocketsFrontRegistration({ getWsServer }: { getWsServer: () => { readonly frontPages?: FrontPageSockets } | undefined }): FrontRegistration {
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
