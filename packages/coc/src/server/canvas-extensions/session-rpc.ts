import type { TokenUsage } from '@plusplusoneplusplus/coc-agent-sdk';
import type { CanvasDeclaration } from '@github/copilot-sdk';
import type { ConversationSnapshot } from './session-events';
import type { CanvasMcpServerList } from './mcp-server-list';

/** What a CoC conversation can tell an extension about itself, in Copilot `session.rpc` terms. */
export interface SessionRpcContext {
    sessionId: string;
    workingDirectory: string;
    workspacePath(): string | undefined;
    read(): Promise<ConversationSnapshot | undefined>;
    /** Canvases of the owning conversation's running extension runtimes, and their open instances. */
    listCanvases?(): Promise<{ canvases: RpcCanvas[]; openCanvases: RpcOpenCanvas[] }>;
    listExtensions?(): Promise<RpcExtension[]>;
    listMcpServers?(): Promise<CanvasMcpServerList>;
}

export interface RpcCanvas extends Omit<CanvasDeclaration, 'id' | 'open' | 'actions'> {
    canvasId: string;
    extensionId: string;
    extensionName?: string;
    actions?: { name: string; description: string; inputSchema?: unknown }[];
}

export interface RpcOpenCanvas {
    instanceId: string;
    canvasId: string;
    extensionId: string;
    extensionName?: string;
    title?: string;
    url?: string;
    status?: string;
    input?: unknown;
}

export interface RpcExtension {
    id: string;
    name: string;
    source: 'project' | 'user' | 'plugin' | 'session';
    status: 'running' | 'dormant' | 'disabled' | 'failed' | 'starting';
    pid?: number;
}

type Handler = (context: SessionRpcContext) => Promise<unknown>;

/**
 * Read-only `session.*` methods public extensions call, answered from the CoC conversation.
 * Results follow the SDK's api.schema.json shapes; CoC has no agents, plan file or Copilot
 * skills catalog for extensions, so those answer empty, as a CLI session without them does.
 */
export const SESSION_RPC_METHODS: Record<string, Handler> = {
    'session.model.getCurrent': async context => {
        const model = (await context.read())?.model;
        return model ? { modelId: model } : {};
    },
    'session.model.list': async context => {
        const model = (await context.read())?.model;
        return {
            list: model ? [{ id: model, name: model, capabilities: { supports: {}, limits: {} } }] : [],
            modelPriceCategories: [], quotaSnapshots: {},
        };
    },
    'session.metadata.snapshot': async context => {
        const snapshot = await context.read();
        const workspace = workspaceSummary(context, snapshot);
        return {
            sessionId: context.sessionId,
            startTime: iso(snapshot?.startTime), modifiedTime: iso(snapshot?.modifiedTime ?? snapshot?.startTime),
            isRemote: false, alreadyInUse: false, clientName: 'coc',
            workspacePath: context.workspacePath() ?? null,
            workingDirectory: context.workingDirectory,
            currentMode: sessionMode(snapshot?.mode),
            ...(snapshot?.model ? { selectedModel: snapshot.model } : {}),
            sessionLimits: null,
            workspace,
        };
    },
    'session.metadata.isProcessing': async context => ({ processing: isProcessing((await context.read())?.status) }),
    'session.usage.getMetrics': async context => {
        const snapshot = await context.read();
        const usage = snapshot?.usage;
        const lastTurn = [...snapshot?.turns ?? []].reverse().find(turn => turn.tokenUsage)?.tokenUsage;
        const userTurns = snapshot?.turns.filter(turn => turn.role === 'user').length ?? 0;
        return {
            totalPremiumRequestCost: 0, totalUserRequests: userTurns, totalApiDurationMs: 0,
            sessionStartTime: iso(snapshot?.startTime),
            codeChanges: { linesAdded: 0, linesRemoved: 0, filesModifiedCount: 0, filesModified: [] },
            modelMetrics: usage && snapshot?.model ? { [snapshot.model]: modelMetric(usage, userTurns) } : {},
            ...(snapshot?.model ? { currentModel: snapshot.model } : {}),
            lastCallInputTokens: lastTurn?.inputTokens ?? 0, lastCallOutputTokens: lastTurn?.outputTokens ?? 0,
        };
    },
    'session.canvas.list': async context => ({ canvases: (await context.listCanvases?.())?.canvases ?? [] }),
    'session.canvas.listOpen': async context => ({ openCanvases: (await context.listCanvases?.())?.openCanvases ?? [] }),
    'session.extensions.list': async context => ({ extensions: await context.listExtensions?.() ?? [] }),
    'session.mcp.listConfigured': async context => ({
        servers: ((await context.listMcpServers?.())?.servers ?? []).map(server => ({
            name: server.name, enabled: server.status !== 'disabled', source: server.source,
            live: { status: server.status, ...(server.error ? { error: server.error } : {}) },
        })),
    }),
    'session.skills.list': async () => ({ skills: [] }),
    'session.agent.list': async () => ({ agents: [] }),
    'session.agent.getCurrent': async () => ({ agent: null }),
    'session.mode.get': async context => sessionMode((await context.read())?.mode),
    'session.name.get': async context => ({ name: (await context.read())?.title ?? null }),
    'session.plan.read': async () => ({ exists: false, content: null, path: null }),
    'session.workspaces.getWorkspace': async context => {
        const path = context.workspacePath();
        return { workspace: workspaceSummary(context, await context.read()), ...(path ? { path } : {}) };
    },
};

function workspaceSummary(context: SessionRpcContext, snapshot: ConversationSnapshot | undefined) {
    return {
        id: context.sessionId, cwd: context.workingDirectory,
        ...(snapshot?.title ? { name: snapshot.title, user_named: Boolean(snapshot.userNamed) } : {}),
        created_at: iso(snapshot?.startTime), updated_at: iso(snapshot?.modifiedTime ?? snapshot?.startTime),
    };
}

function modelMetric(usage: TokenUsage, requests: number) {
    return {
        requests: { count: requests, cost: 0 },
        usage: {
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
        },
    };
}

/** CoC chat modes onto the CLI's three agent modes. */
export function sessionMode(mode: string | undefined): 'interactive' | 'plan' | 'autopilot' {
    return mode === 'plan' ? 'plan' : mode === 'autopilot' || mode === 'sentinel' ? 'autopilot' : 'interactive';
}

function isProcessing(status: string | undefined): boolean {
    return status === 'running' || status === 'queued' || status === 'cancelling';
}

function iso(value: Date | string | undefined): string {
    const date = value === undefined ? new Date() : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
