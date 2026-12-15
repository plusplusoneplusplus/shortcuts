/**
 * Mirrors the `QueueGlobalState` / `QueueRouteContext` pattern used by queue routes.
 * Each `registerXxxRoutes(routes, ctx)` function receives this context object
 * so that shared dependencies (store, bridge, WS server) are injected rather than imported.
 */

import type { McpOAuthTokenStore } from '@plusplusoneplusplus/coc-mcp-oauth';
import type { ChatStyle } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { GitOpsStore } from '@plusplusoneplusplus/forge';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { ConversationToolInventoryStore } from '../storage/conversation-tool-inventory-store';
import type { Route } from '../types';
import type { CreateMcpProbeClient } from './mcp-tools-discovery';
import type { QueueExecutorBridge } from '../core/api-handler';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import type { ActiveWorkspaceTracker } from '../dashboard/active-workspace-tracker';

export interface ApiRouteContext {
    routes: Route[];
    /** Private table for the handlers ChatService runs in process (send message, note retarget). */
    chatMessageRoutes?: Route[];
    store: ProcessStore;
    bridge?: QueueExecutorBridge;
    dataDir?: string;
    getWsServer?: () => ProcessWebSocketServer | undefined;
    activeWorkspaceTracker?: ActiveWorkspaceTracker;
    gitOpsStore: GitOpsStore;
    db?: NativeDatabase;
    toolInventoryStore?: Pick<ConversationToolInventoryStore, 'getForProcess'>;
    createCopilotMcpClient?: CreateMcpProbeClient;
    /**
     * MCP OAuth token store of the installation's default provider when it is
     * Claude Code or Codex; the MCP panel reads sign-in status from it.
     */
    mcpTokenStore?: McpOAuthTokenStore;
    /**
     * Whether the cron/recurring follow-up subsystem is enabled.
     * Remains startup-captured because cron infrastructure (executor, timers)
     * is wired once at startup — classified as `restartRequired`.
     */
    cronEnabled?: boolean;
    /**
     * Live getter for runtime config feature flags.
     * Reads from RuntimeConfigService so per-request handlers see admin
     * config changes without a server restart. Falls back to startup
     * values when runtimeConfigService is not available.
     */
    /**
     * Run before a follow-up turn: makes the chat's workspace usable again
     * (a parked sandbox is restored). Errors refuse the message.
     */
    prepareChatWorkspace?: (workspaceId: string | undefined) => Promise<void>;
    getLiveFeatureFlags?: () => { excalidrawEnabled: boolean; canvasEnabled: boolean; canvasExtensionsEnabled?: boolean; kustoEnabled: boolean; browserControlEnabled?: boolean; llmToolSystemOneEnabled?: boolean; toolScriptingEnabled?: boolean; queryPullRequestToolEnabled?: boolean; chatStyleSelectorEnabled: boolean; chatProviderSwitchingEnabled: boolean; botManagedConversationsEnabled?: boolean; chatPadEnabled?: boolean; defaultChatStyle: ChatStyle };
}

/** Maximum git output buffer size (50 MB) — matches forge DEFAULT_MAX_BUFFER. */
export const GIT_MAX_BUFFER = 50 * 1024 * 1024;

/** Maximum number of diff lines returned before truncation kicks in. */
export const DIFF_LINE_LIMIT = 100_000;
