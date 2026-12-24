/**
 * `browser`, native in coc-native's `llm_tools/browser.rs`, which also keeps
 * each conversation's selected tab, last snapshots and command order. This
 * file runs the commands on the control runtime and stores screenshots, unless
 * `coc-server` has the agents' tools and both browsers: then it runs the tool
 * (`rust/server/src/agent_tools/browser.rs`).
 */

import { storeOwner } from '@plusplusoneplusplus/coc-native';
import { servedByCocServer, type Tool } from '../../agents/types';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getRepoDataPath } from '../paths';
import { getServerLogger } from '../logging/server-logger';
import type { BrowserCommand, BrowserCommandResult, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { callNativeToolSync, callServedOperation, nativeTool } from './native-tool';

export const browserToolsRunInCocServer = (): boolean => (['agent_tools', 'page_sockets', 'server_browser'] as const).every(store => storeOwner(store) === 'server');

/** The browser data of every conversation, shared across turns, never provider sessions. */
export class BrowserToolStateStore {
    private readonly id = randomUUID();
    private screenshotSequence = 0;

    constructor(private readonly dataDir: string) {}

    /** What the native side knows a conversation by. */
    key(workspaceId: string, processId: string): string {
        return JSON.stringify([this.id, workspaceId, processId]);
    }

    screenshotDir(workspaceId: string, processId: string): string {
        if (!processId || processId === '.' || processId === '..' || /[/\\]/.test(processId)) {
            throw new Error('Invalid browser screenshot process ID');
        }
        return path.resolve(getRepoDataPath(this.dataDir, workspaceId, 'browser-screenshots'), processId);
    }

    saveScreenshot(workspaceId: string, processId: string, image: NonNullable<BrowserCommandResult['image']>): string {
        const dir = this.screenshotDir(workspaceId, processId);
        const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
        const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
        let file: string;
        do {
            file = path.join(dir, `${timestamp}-${++this.screenshotSequence}.${extension}`);
        } while (fs.existsSync(file));
        const temp = `${file}.${randomUUID()}.tmp`;
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(temp, Buffer.from(image.data, 'base64'), { flag: 'wx' });
            fs.renameSync(temp, file);
        } catch (error) {
            throw new Error(`Failed to save browser screenshot: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            try {
                fs.rmSync(temp, { force: true });
            } catch (error) {
                getServerLogger().warn({ err: error }, 'Failed to remove browser screenshot temporary file');
            }
        }
        return file;
    }

    delete(workspaceId: string, processId: string): void {
        const context = () => ({ browserKey: this.key(workspaceId, processId) });
        if (browserToolsRunInCocServer()) {
            callServedOperation('browser.forget', {}, { context })
                .catch((error: unknown) => getServerLogger().warn({ err: error, workspaceId, processId }, 'coc-server did not forget a deleted chat\'s browser'));
        } else {
            callNativeToolSync('browser.forget', {}, { context });
        }
        try {
            fs.rmSync(this.screenshotDir(workspaceId, processId), { recursive: true, force: true });
        } catch (error) {
            getServerLogger().warn({ err: error, workspaceId, processId }, 'Failed to remove browser screenshots');
        }
    }
}

export interface BrowserToolDeps {
    workspaceId: string;
    processId: string;
    runtime: BrowserControlRuntime;
    stateStore: BrowserToolStateStore;
    signal?: AbortSignal;
    /** Turn-scoped restriction; never supplied by model tool arguments. */
    inputAllowed?: boolean;
}

export function createBrowserTool({ workspaceId, processId, runtime, stateStore, signal: turnSignal, inputAllowed }: BrowserToolDeps): Tool<BrowserCommand> {
    const turnId = randomUUID();
    const browserKey = stateStore.key(workspaceId, processId);
    const tool = nativeTool<BrowserCommand>('browser', {
        context: () => ({ browserKey, ticket: callNativeToolSync<number>('browser.enqueue', {}, { context: () => ({ browserKey }) }) }),
        invocationHost: invocation => {
            const signals = [turnSignal, invocation?.signal].filter((signal): signal is AbortSignal => !!signal);
            const signal = signals.length ? AbortSignal.any(signals) : undefined;
            // As the model saw the page when it made the call, however long the call waits its turn.
            const takeoverRevision = Promise.resolve(runtime.getHumanTakeoverRevision?.(workspaceId, processId));
            // A failure is this call's only if it asks for the count below.
            takeoverRevision.catch(() => {});
            return {
                'browser.start': () => {
                    signal?.throwIfAborted();
                    if (!runtime.getEnabled()) throw new Error('Browser control is disabled');
                },
                'browser.execute': async (command: BrowserCommand, selectedTab: string | null | undefined, queued: boolean) => {
                    signal?.throwIfAborted();
                    const revision = queued ? await takeoverRevision : undefined;
                    const restriction: [number?, false?] = inputAllowed === false ? [revision, false] : revision === undefined ? [] : [revision];
                    const result = await runtime.execute(workspaceId, processId, command, selectedTab ?? undefined, signal, turnId, ...restriction);
                    signal?.throwIfAborted();
                    return result;
                },
                'browser.saveScreenshot': (image: NonNullable<BrowserCommandResult['image']>) => stateStore.saveScreenshot(workspaceId, processId, image),
            };
        },
    });
    return browserToolsRunInCocServer() ? servedByCocServer(tool, {
        context: () => ({ workspaceId, processId, browserKey, turnId, ...(inputAllowed === false ? { inputAllowed } : {}) }),
        host: () => ({}),
    }) : tool;
}
