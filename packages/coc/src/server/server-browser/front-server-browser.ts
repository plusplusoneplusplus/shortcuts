/**
 * The server's own browser when `coc-server` runs it (`COC_STORE_OWNER_SERVER_BROWSER=server`):
 * Chromium, its pages and their viewers are there (`rust/server/src/server_browser/` in coc-native).
 * Here is what the rest of this server calls, and what tells coc-server the settings.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { AppPreviewArgs, BrowserCommand, BrowserCommandResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { askFront } from '../shared/front-ask';
import { createFrontSockets } from '../shared/front-sockets';

/** One line of `browser-updates`: whether the browser may run, sign-ins may be shared with it, and chats may run their app. */
export interface ServerBrowserSettings { enabled: boolean; sharing: boolean; apps: boolean }

type Channel = Pick<InternalChannelClient, 'call' | 'stream' | 'upgrade'>;

export class FrontServerBrowser {
    private readonly sockets;
    private readonly listeners = new Set<(settings: ServerBrowserSettings) => void>();
    readonly handleUpgrade;
    readonly closeAll;

    constructor(readonly settings: () => ServerBrowserSettings, private readonly channel: Channel = internalChannel()) {
        this.sockets = createFrontSockets('browser', channel);
        ({ handleUpgrade: this.handleUpgrade, closeAll: this.closeAll } = this.sockets);
    }

    /** Runs an agent's command on its chat's own tabs; whether it may is decided before. */
    execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal): Promise<BrowserCommandResult> {
        return askFront(this.channel, 'server_browser', 'execute', { workspaceId, processId, command, selectedTab }, signal);
    }

    /** Runs `app_preview` on the chat's app. */
    runApp(workspaceId: string, processId: string, args: AppPreviewArgs, signal?: AbortSignal): Promise<object> {
        return askFront(this.channel, 'server_browser', 'app', { workspaceId, processId, args }, signal);
    }

    /** Closes a deleted chat's tabs, stops its app and forgets everything its pages stored. */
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

export function serverBrowserFrontRegistration({ serverBrowser, store, dataDir }: {
    serverBrowser: FrontServerBrowser | undefined; store: Pick<ProcessStore, 'getProcess' | 'getWorkspaces'>; dataDir: string;
}): FrontRegistration {
    return {
        queries: {
            /** Whether a chat is of a workspace, so that its pages may be watched there, the folder its app runs in until it is done, and the browser's settings now. */
            'browser-chat': async ({ workspaceId, processId }) => {
                if (typeof workspaceId !== 'string' || typeof processId !== 'string') {return undefined;}
                const process = await store.getProcess(processId, workspaceId).catch(() => undefined);
                if (process?.metadata?.workspaceId !== workspaceId) {return { known: false, settings: serverBrowser?.settings() };}
                const { threadResolution } = process.metadata as { threadResolution?: { resolved?: boolean } };
                const folder = process.workingDirectory ?? (await store.getWorkspaces()).find(({ id }) => id === workspaceId)?.rootPath;
                return { known: true, done: threadResolution?.resolved === true || process.archived === true, folder, dataDir, settings: serverBrowser?.settings() };
            },
        },
        streams: {
            'browser-updates': (_body, send) => serverBrowser?.follow(send),
        },
    };
}
