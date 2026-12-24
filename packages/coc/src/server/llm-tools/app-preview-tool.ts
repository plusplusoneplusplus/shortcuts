/** `app_preview`: the agent runs the app its chat works on. The app, its output and its page are kept by coc-server (`rust/server/src/server_browser/apps.rs`). */
import { llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import type { AppPreviewArgs, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { defineTool, servedByCocServer, type Tool } from '../../agents/types';
import { browserToolsRunInCocServer } from './browser-tools';

export interface AppPreviewToolDeps {
    workspaceId: string;
    processId: string;
    runApp: NonNullable<BrowserControlRuntime['runApp']>;
    signal?: AbortSignal;
}

export function createAppPreviewTool({ workspaceId, processId, runApp, signal }: AppPreviewToolDeps): Tool<AppPreviewArgs> {
    const tool = defineTool<AppPreviewArgs>('app_preview', {
        ...llmToolDefinition('app_preview'),
        handler: args => runApp(workspaceId, processId, args, signal),
    });
    return browserToolsRunInCocServer() ? servedByCocServer(tool, { context: () => ({ workspaceId, processId }), host: () => ({}) }) : tool;
}
