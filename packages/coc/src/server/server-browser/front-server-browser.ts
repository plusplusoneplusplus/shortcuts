/**
 * The server's own browser when `coc-server` runs it (`COC_STORE_OWNER_SERVER_BROWSER=server`):
 * Chromium, its pages and their viewers are there (`rust/server/src/server_browser/` in coc-native).
 * Here is what the rest of this server calls, and what tells coc-server the settings.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { BrowserCommand, BrowserCommandResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { askFront } from '../shared/front-ask';
import { createFrontSockets } from '../shared/front-sockets';

/** One line of `browser-updates`: whether the browser may run, and whether sign-ins may be shared with it. */
export interface ServerBrowserSettings { enabled: boolean; sharing: boolean }

type Channel = Pick<InternalChannelClient, 'call' | 'stream' | 'upgrade'>;

export class FrontServerBrowser {
    private readonly sockets;
    private readonly listeners = new Set<(settings: ServerBrowserSettings) => void>();
    readonly handleUpgrade;
    readonly closeAll;

    constructor(private readonly settings: () => ServerBrowserSettings, private readonly channel: Channel = internalChannel()) {
        this.sockets = createFrontSockets('browser', channel);
        ({ handleUpgrade: this.handleUpgrade, closeAll: this.closeAll } = this.sockets);
    }

    /** Runs an agent's command on its chat's own tabs; whether it may is decided before. */
    execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal): Promise<BrowserCommandResult> {
        return askFront(this.channel, 'server_browser', 'execute', { workspaceId, processId, command, selectedTab }, signal);
    }

    /** Closes a deleted chat's tabs and forgets everything its pages stored. */
    async closeChat(workspaceId: string, processId: string): Promise<void> {
        await this.channel.call('server_browser', 'close-chat', { workspaceId, processId });
    }

    /** Re-applies the settings; call on runtime config change. Turned off, the browser stops. */
    syncEnabled(): void {
        for (const listener of this.listeners) {listener(this.settings());}
    }

    /** The settings now and after every change. */
    follow(listener: (settings: ServerBrowserSettings) => void): () => void {
        this.listeners.add(listener);
        listener(this.settings());
        return () => { this.listeners.delete(listener); };
    }
}

export function serverBrowserFrontRegistration({ serverBrowser, store }: { serverBrowser: FrontServerBrowser | undefined; store: Pick<ProcessStore, 'getProcess'> }): FrontRegistration {
    return {
        queries: {
            /** Whether a chat is of a workspace, so that its pages may be watched there. */
            'browser-chat': async ({ workspaceId, processId }) => {
                if (typeof workspaceId !== 'string' || typeof processId !== 'string') {return undefined;}
                const process = await store.getProcess(processId, workspaceId).catch(() => undefined);
                return { known: process?.metadata?.workspaceId === workspaceId };
            },
        },
        streams: {
            'browser-updates': (_body, send) => serverBrowser?.follow(send),
        },
    };
}
