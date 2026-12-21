import type {
    Attachment, CompactResult, IInvocationResult, McpOAuthEvent, PrewarmOptions,
    TokenUsage, ToolEvent,
} from '../../../coc-agent-sdk/src/generated-agent-contract';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
    (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

type Usage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    cost?: number;
    actualUsdCost?: number;
    estimatedUsdCost?: number;
    displayedUsdCost?: number;
    displayedUsdCostSource?: 'native' | 'estimated' | 'mixed';
    costBreakdown?: { inputUsd: number; cachedInputUsd: number; cacheWriteUsd: number; outputUsd: number };
    pricingSource?: string;
    pricingUnavailable?: boolean;
    duration?: number;
    turnCount: number;
    tokenLimit?: number;
    currentTokens?: number;
    systemTokens?: number;
    toolDefinitionsTokens?: number;
    conversationTokens?: number;
};

type _Usage = Assert<Equal<TokenUsage, Usage>>;
type _Attachment = Assert<Equal<Attachment, {
    type: 'file' | 'directory'; path: string; displayName: string;
}>>;
type _ToolEvent = Assert<Equal<ToolEvent, {
    type: 'tool-start' | 'tool-complete' | 'tool-failed' | 'tool-progress';
    toolCallId: string; toolName?: string; parentToolCallId?: string;
    parameters?: Record<string, unknown>; result?: string; error?: string; progressMessage?: string;
}>>;
type _Compact = Assert<Equal<CompactResult, {
    success: boolean; tokensRemoved: number; messagesRemoved: number;
    summaryContent?: string; contextUsage?: Partial<Usage>;
}>>;
type _Invocation = Assert<Equal<IInvocationResult, {
    success: boolean; response?: string; error?: string; sessionId?: string;
    effectiveModel?: string; tokenUsage?: Usage; userMessageEventId?: string;
}>>;
type _Prewarm = Assert<Equal<PrewarmOptions, {
    warmKey: string; workingDirectory?: string; pinWarm?: boolean;
    environmentVariables?: Record<string, string>;
}>>;
type _McpOAuth = Assert<Equal<McpOAuthEvent, {
    serverName: string; serverUrl: string; authorizationUrl?: string; requestId: string; sessionId: string;
}>>;
