import type { AppPreviewArgs, BrowserCommandResult, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { assertBrowserInputAllowed } from '../streaming/browser-control-relay';
import type { FrontServerBrowser } from './front-server-browser';

/**
 * Runs `browser` tool commands in the server's own Chromium while `useServerBrowser` holds, and
 * otherwise hands them to the desktop relay. No desktop window has to be open for the former.
 */
export class ServerBrowserRuntime implements BrowserControlRuntime {
    constructor(private readonly desktop: BrowserControlRuntime, private readonly browser: FrontServerBrowser, private readonly useServerBrowser: () => boolean, private readonly appPreview: () => boolean = () => false) {}

    getEnabled(): boolean { return this.desktop.getEnabled(); }
    getGuidance(): string | undefined {
        return this.useServerBrowser() ? 'the browser on this machine. It opens only pages this machine serves, such as http://localhost:3000.' : undefined;
    }
    getHumanTakeoverRevision(workspaceId: string, processId: string): number | Promise<number> {
        return this.desktop.getHumanTakeoverRevision?.(workspaceId, processId) ?? 0;
    }

    getAppPreviewEnabled(): boolean { return this.getEnabled() && this.appPreview(); }
    async runApp(workspaceId: string, processId: string, args: AppPreviewArgs, signal?: AbortSignal): Promise<object> {
        return this.browser.runApp(workspaceId, processId, args, signal);
    }

    async execute(...args: Parameters<BrowserControlRuntime['execute']>): Promise<BrowserCommandResult> {
        if (!this.useServerBrowser()) return this.desktop.execute(...args);
        const [workspaceId, processId, command, selectedTab, signal, , , inputAllowed] = args;
        assertBrowserInputAllowed(command, inputAllowed);
        if (!this.getEnabled()) throw new Error('Browser control is disabled');
        if (command.action === 'request_human' || command.action === 'paste_html') throw new Error(`${command.action} is not available in the server's browser`);
        signal?.throwIfAborted();
        return this.browser.execute(workspaceId, processId, command, selectedTab, signal);
    }
}
