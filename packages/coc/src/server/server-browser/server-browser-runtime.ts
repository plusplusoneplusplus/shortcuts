import { isServerBrowserPageAllowed, serverBrowserPageRefusal } from '@plusplusoneplusplus/coc-native';
import type { AppPreviewArgs, BrowserCommand, BrowserCommandResult, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { runBrowserPageCommand } from '../../browser-control';
import { assertBrowserInputAllowed } from '../streaming/browser-control-relay';
import { FrontServerBrowser } from './front-server-browser';
import type { ServerBrowser } from './server-browser';

export function serverBrowserChatKey(workspaceId: string, processId: string): string {
    return JSON.stringify([workspaceId, processId]);
}

/** The chat's signed-in window of the viewers that hold `secret`. The `browser` tool only ever looks up the chat's own key. */
export function signedInWindowKey(chatKey: string, secret: string): string {
    return JSON.stringify([chatKey, secret]);
}

/**
 * Runs `browser` tool commands in the server's own Chromium while `useServerBrowser` holds, and
 * otherwise hands them to the desktop relay. No desktop window has to be open for the former.
 */
export class ServerBrowserRuntime implements BrowserControlRuntime {
    constructor(private readonly desktop: BrowserControlRuntime, private readonly browser: ServerBrowser | FrontServerBrowser, private readonly useServerBrowser: () => boolean, private readonly appPreview: () => boolean = () => false) {}

    getEnabled(): boolean { return this.desktop.getEnabled(); }
    getGuidance(): string | undefined {
        return this.useServerBrowser() ? 'the browser on this machine. It opens only pages this machine serves, such as http://localhost:3000.' : undefined;
    }
    getHumanTakeoverRevision(workspaceId: string, processId: string): number | Promise<number> {
        return this.desktop.getHumanTakeoverRevision?.(workspaceId, processId) ?? 0;
    }

    getAppPreviewEnabled(): boolean { return this.getEnabled() && this.appPreview(); }
    async runApp(workspaceId: string, processId: string, args: AppPreviewArgs, signal?: AbortSignal): Promise<object> {
        if (!(this.browser instanceof FrontServerBrowser)) throw new Error('App previews need the browser that coc-server runs (COC_STORE_OWNER_SERVER_BROWSER=server)');
        return this.browser.runApp(workspaceId, processId, args, signal);
    }

    async execute(...args: Parameters<BrowserControlRuntime['execute']>): Promise<BrowserCommandResult> {
        if (!this.useServerBrowser()) return this.desktop.execute(...args);
        const [workspaceId, processId, command, selectedTab, signal, , , inputAllowed] = args;
        assertBrowserInputAllowed(command, inputAllowed);
        if (!this.getEnabled()) throw new Error('Browser control is disabled');
        if (command.action === 'request_human' || command.action === 'paste_html') throw new Error(`${command.action} is not available in the server's browser`);
        signal?.throwIfAborted();
        const { browser } = this;
        if (browser instanceof FrontServerBrowser) return browser.execute(workspaceId, processId, command, selectedTab, signal);
        return browser.use(() => this.run(browser, serverBrowserChatKey(workspaceId, processId), command, selectedTab, signal));
    }

    private async run(browser: ServerBrowser, chat: string, command: BrowserCommand, selectedTab: string | undefined, signal: AbortSignal | undefined): Promise<BrowserCommandResult> {
        const tabs = await browser.tabs(chat);
        if (command.action === 'tabs') return { tabs: await Promise.all(tabs.map(async tab => ({ id: tab.id, ...await tab.refresh(), engine: 'chromium' as const }))) };
        const target = command.action === 'select' ? command.tab : selectedTab;
        let tab = tabs.find(tab => tab.id === target);
        if (command.action === 'open') {
            // Checked first so a refused address never starts Chromium.
            if (!isServerBrowserPageAllowed(command.url!)) throw new Error(serverBrowserPageRefusal(command.url!));
            if (command.newTab || !tab) tab = await browser.openTab(chat);
        }
        if (!tab) throw new Error(target ? 'Browser tab not found; use tabs, select or open' : 'No browser tab selected; use tabs, select or open');
        if (tab.commenting) throw new Error('The user is commenting on this page. Go on without it, or try again later');
        const selected = tab;
        return selected.queue.run(async (page, activeSignal) => {
            await page.configureFrames(true);
            await selected.refresh();
            // Something blocked since the last command, such as a page's own delayed redirect, is not this command's failure.
            const lateBlock = selected.takeBlocked();
            if (command.action === 'open') await selected.navigate(command.url!);
            const result = await runBrowserPageCommand(page, selected, selected.id, command, activeSignal);
            return lateBlock ? { ...result, lateBlock } : result;
        }, signal);
    }
}
