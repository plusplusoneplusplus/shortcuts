/**
 * Agent contract types that forge's AI and queue types share with the agent
 * providers in the coc package. The provider-neutral tool contract stays
 * structurally interchangeable with the Copilot SDK's `Tool`; the coc package
 * keeps the compile-time drift guard.
 */

/** Agent providers CoC can run a chat on. */
export type SupportedProvider = 'copilot' | 'codex' | 'claude' | 'freehand';

/**
 * Result classification for a structured tool invocation.
 * Matches the Copilot SDK's `ToolResultType` union.
 */
export type ToolResultType = 'success' | 'failure' | 'rejected' | 'denied' | 'timeout';

/** JSON value accepted by Copilot tool telemetry. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Binary payload attached to a structured tool result. */
export interface ToolBinaryResult {
    data: string;
    mimeType: string;
    type: 'image' | 'resource';
    description?: string;
}

/**
 * Per-tool telemetry payload attached to a structured tool result.
 * Matches the Copilot SDK's `ToolTelemetry`.
 */
export type ToolTelemetry = Record<string, Record<string, JsonValue> | undefined>;

/**
 * Structured tool-handler result. Structurally identical to the Copilot SDK's
 * `ToolResultObject`.
 */
export interface ToolResultObject {
    textResultForLlm: string;
    binaryResultsForLlm?: ToolBinaryResult[];
    resultType: ToolResultType;
    error?: string;
    sessionLog?: string;
    toolTelemetry?: ToolTelemetry;
    toolReferences?: string[];
}

/**
 * Per-invocation envelope passed to a tool handler. Structurally identical to
 * the Copilot SDK's `ToolInvocation`.
 */
export interface ToolInvocation {
    sessionId: string;
    toolCallId: string;
    toolName: string;
    arguments: unknown;
    /** W3C Trace Context traceparent from the CLI's execute_tool span. */
    traceparent?: string;
    /** W3C Trace Context tracestate from the CLI's execute_tool span. */
    tracestate?: string;
    /** Aborted when the runtime completes this request or disconnects the session. */
    signal?: AbortSignal;
}

/** Tool handler signature: receives parsed args plus the invocation envelope. */
export type ToolHandler<TArgs = unknown> = (args: TArgs, invocation: ToolInvocation) => Promise<unknown> | unknown;

/**
 * Zod-like schema interface for type inference. Any object exposing a
 * `toJSONSchema()` method is treated as a schema.
 */
export interface ZodSchema<T = unknown> {
    _output: T;
    toJSONSchema(): Record<string, unknown>;
}

/**
 * Tool definition. `parameters` may be a Zod-like schema (enabling handler-arg
 * inference), a raw JSON Schema object, or omitted.
 *
 * `handler` is optional to stay structurally interchangeable with the Copilot
 * SDK's `Tool` (which supports declaration-only tools resolved via external
 * tool-request events). Every CoC-authored tool supplies a handler; the CoC
 * tool runtime fails the call with an error result when one is absent.
 */
export interface Tool<TArgs = unknown> {
    name: string;
    description?: string;
    parameters?: ZodSchema<TArgs> | Record<string, unknown>;
    handler?: ToolHandler<TArgs>;
    /**
     * When true, explicitly indicates this tool is intended to override a
     * built-in tool of the same name. If unset and the name clashes with a
     * built-in tool, the runtime returns an error.
     */
    overridesBuiltInTool?: boolean;
    /** When true, the tool can execute without a permission prompt. */
    skipPermission?: boolean;
}

/** Snapshot of active background tasks (agents and shells) spawned by the SDK. */
export interface BackgroundTasksInfo {
    backgroundAgents: Array<{ id: string; type?: string; description?: string }>;
    /** `pid` is set when the provider reports the shell's process id. */
    backgroundShells: Array<{ id: string; type?: string; description?: string; pid?: number }>;
    backgroundTotalActive: number;
    /** True when the session has deferred settlement because of active tasks. */
    backgroundWaitingForDrain: boolean;
    /**
     * True when the agent finished its reply and only these tasks keep the
     * turn open: the agent is idle, so a new message is delivered at once
     * (steered) instead of waiting for the tasks to end.
     */
    agentIdle?: boolean;
    /**
     * Sent once as the turn ends, by providers that can tell: the shells that
     * keep running outside the finished turn (each with a `pid`), so the host
     * can track them until their process exits. Copilot reports these (see
     * `listRunningCopilotShells`). Claude holds the turn open while its
     * background shells run and stops them with it, so it never sends this.
     * Codex and ACP agents report no background shells at all.
     */
    afterTurn?: boolean;
}
